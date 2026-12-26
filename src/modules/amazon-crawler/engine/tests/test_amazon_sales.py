import base64
import io
import unittest
from zipfile import ZipFile
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from engine.distributed.amazon_sales import install_amazon_sales
from engine.distributed.coordinator_models import Base, CrawlJob, CrawlProductItem, CrawlTask
from engine.distributed.draft_audit import Draft
from engine.distributed.helium_report import parse_report


def upload(content, name="sales.csv"):
    raw = content.encode() if isinstance(content, str) else content
    return {"name": name, "content": base64.b64encode(raw).decode()}


class ReportTests(unittest.TestCase):
    def test_sales_change_in_percentage_formatted_excel_and_rating(self):
        book = Workbook()
        sheet = book.active
        sheet.append(["ASIN", "ASIN Sales", "ASIN Sales Change (%)", "Rating"])
        sheet.append(["B000000001", 300, 0.14, 4.8])
        sheet["C2"].number_format = "0.00%"
        stream = io.BytesIO()
        book.save(stream)
        entry = parse_report(stream.getvalue(), "xlsx")["B000000001"]
        self.assertAlmostEqual(entry["trend"], 14)
        self.assertEqual(entry["rating"], 4.8)

    def test_us_thousands_in_semicolon_file_with_a_preamble(self):
        rows = parse_report(b"Xray,,,\nASIN;ASIN Sales (30D);ASIN Revenue (USD)\nB000000001;1,234;$1,020,300", "csv")
        self.assertEqual(rows["B000000001"]["units"], 1234)
        self.assertEqual(rows["B000000001"]["revenue"], 1020300)

    def test_csv_decimal_thousands_and_blank(self):
        rows = parse_report(b'\xef\xbb\xbfASIN,ASIN Sales,ASIN Revenue,Parent Level Sales\n'
                            b'b000000001,"1,239.25","$3,040.99",9000\nB000000002,N/A,-,9000', "csv")
        self.assertEqual(rows["B000000001"]["units"], 1239.25)
        self.assertEqual(rows["B000000001"]["revenue"], 3040.99)
        self.assertIsNone(rows["B000000002"]["units"])
        self.assertEqual(rows["B000000002"]["parentUnits"], 9000)

    def test_xlsx_and_non_units(self):
        book = Workbook()
        sheet = book.active
        sheet.append(["Xray results"])
        sheet.append(["ASIN", "Parent Level Sales", "Recent Purchases", "Variation Sales Strength"])
        sheet.append(["B000000001", 600, 100, 0.3])
        buf = io.BytesIO()
        book.save(buf)
        rows = parse_report(buf.getvalue(), "xlsx")
        self.assertIsNone(rows["B000000001"]["units"])
        self.assertEqual(rows["B000000001"]["parentUnits"], 600)

    def test_no_guessing_scope_period_or_market(self):
        for raw in ("ASIN,Reviews\nB000000001,500",
                    "ASIN,Monthly Sales\nB000000001,500",
                    "ASIN,ASIN Sales,Marketplace\nB000000001,5,CA",
                    "ASIN,ASIN Sales,Currency\nB000000001,5,EUR",
                    "ASIN,ASIN Sales\nB000000001,50+",
                    "ASIN,ASIN Sales\nB000000001,-50",
                    "ASIN,ASIN Sales\nB000000001,5\nB000000001,6",
                    "ASIN,ASIN Sales (90 days)\nB000000001,5"):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                parse_report(raw.encode(), "csv")
        rows = parse_report(b'ASIN;Monthly Sales\nB000000001;0', "csv", allow_generic=True)
        self.assertEqual(rows["B000000001"]["units"], 0)

    def test_xray_recent_customers_are_reference_only(self):
        rows = parse_report(b'ASIN,Recent Purchases,Variation Sales Strength\nB000000001,50+,90%', "csv")
        self.assertIsNone(rows["B000000001"]["units"])
        self.assertEqual(rows["B000000001"]["customers"], "50+")


class SalesWorkflowTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.sessions = sessionmaker(engine)
        self.gateway = Mock()
        self.gateway.request.side_effect = lambda path, auth, body: {
            "products": [{"id": gid, "status": "ACTIVE" if gid.endswith("/6") else "DRAFT"} for gid in body["ids"]]
        }
        self.gids = [f"gid://shopify/Product/{i}" for i in range(1, 7)]
        with self.sessions.begin() as db:
            db.add(CrawlJob(id="crawl", settings={"storeId": "sample"}))
            db.add(CrawlTask(id="t", job_id="crawl", ordinal=1, source="x", canonical_url="x"))
            for i, gid in enumerate(self.gids, 1):
                key = f"amazon:B000000099:color:{i}" if i != 5 else "etsy:123"
                asins = [f"B{i:08}1", f"B{i:08}2"] if i <= 2 else [f"B{i:08}1"]
                db.add(CrawlProductItem(id=str(i), job_id="crawl", task_id="t", source_key=key,
                                        product_id=str(i), client_id="a", lease_id="b", checksum="c",
                                        raw_payload={"parentAsin": "B000000099", "asin": asins[0],
                                                     "splitContext": {"sourceAsins": asins + asins[:1]},
                                                     "variants": [{"sku": "not-an-asin"}]}))
                db.add(Draft(store="sample", gid=gid, source=key, item=str(i), title=f"Bag {i}",
                             synced="2026-01-01", status="attention" if i == 1 else "waiting"))
        app = FastAPI()
        router = APIRouter()
        def operator():
            return "tester"
        install_amazon_sales(router, SimpleNamespace(sessions=self.sessions, gateway=self.gateway), operator)
        app.include_router(router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        auth = patch.dict("os.environ", {"GATEWAY_AUTH_TOKEN": "test"})
        auth.start()
        self.addCleanup(auth.stop)
        self.path = "/sample/drafts/amazon-sales"

    def start(self):
        created = self.client.post(self.path, json={"gids": self.gids + self.gids[:1]})
        self.assertEqual(created.status_code, 200, created.text)
        self.assertEqual(len(created.json()["rows"]), 4)
        return self.path + "/" + created.json()["id"]

    def report(self, path, *parts, day="2026-01-01"):
        return self.client.post(path + "/reports", json={
            "source": "black_box", "asOf": day, "marketplace": "US", "days": 30,
            "files": [upload("ASIN,ASIN Sales,ASIN Revenue,Parent Level Sales\n" + part) for part in parts],
        })

    def test_frozen_drafts_multi_file_missing_history_and_isolation(self):
        path = self.start()
        part = "B000000011,100,130,800\nB000000012,10,20,800\nB000000021,300,550,800"
        response = self.report(path, part, "B000000031,0,0,800\nB000000041,110,100,800\nB000000011,100,130,800")
        self.assertEqual(response.status_code, 200, response.text)
        rows = response.json()["rows"]
        self.assertEqual(rows[0]["jobId"], "crawl")
        self.assertEqual(rows[0]["parentAsin"], "B000000099")
        self.assertEqual([r["gid"] for r in rows], [self.gids[i] for i in (0, 3, 2, 1)])
        self.assertEqual([r["rank"] for r in rows], [1, 2, 3, None])
        self.assertEqual([r["units"] for r in rows], [110, 110, 0, None])
        self.assertEqual(rows[3]["reason"], "partial")
        self.assertEqual(self.report(path, part).json()["rows"], rows)
        self.assertEqual(self.report(path, "B000000022,1,20,800", day="2026-01-02").status_code, 409)
        self.assertEqual(self.report(path, "B000000022,10,10,800", "B000000011,1,1,800").status_code, 409)
        self.assertEqual(self.client.get(path).json()["rows"], rows)
        self.assertEqual(self.report(path, "B000000022,1,20,800").json()["rows"][0]["units"], 301)
        self.assertEqual(self.client.get(path.replace("sample", "another")).status_code, 404)
        self.assertEqual(len(self.client.get(self.path).json()["runs"]), 1)
        with self.sessions.begin() as db:
            self.assertEqual(db.get(Draft, ("sample", self.gids[0])).status, "attention")
            db.get(Draft, ("sample", self.gids[1])).status = "excluded"
        self.assertEqual(self.client.get(path).json()["rows"][0]["gid"], self.gids[1])
        self.assertTrue(all(set(call.args[2]) == {"store", "ids"} for call in self.gateway.request.call_args_list))

    def test_unrelated_files_unknown_sources_and_duplicates_never_inflate_sales(self):
        with self.sessions.begin() as db:
            db.get(Draft, ("sample", self.gids[1])).item = "missing"
            db.get(CrawlProductItem, "3").raw_payload = {"splitContext": {"sourceAsins": ["B000000041"]}}
        path = self.start()
        self.assertEqual(self.report(path, "B000000099,800,2000,800").status_code, 422)
        result = self.report(path, "B000000011,,,800\nB000000041,12,13,800").json()
        self.assertEqual([r["rank"] for r in result["rows"]], [None] * 4)
        self.assertCountEqual([r["reason"] for r in result["rows"]], ["parent", "unlinked", "ambiguous", "ambiguous"])

    def test_export_of_missing_asins_matches_source_sizes_even_after_zero_sales(self):
        path = self.start()
        self.report(path, "B000000011,0,0,100\nB000000012,1,90,100")
        response = self.client.get(path + "/export?missing=true")
        self.assertEqual(response.status_code, 200)
        book = load_workbook(io.BytesIO(response.content), read_only=True)
        self.addCleanup(book.close)
        self.assertEqual(list(book.active.values), [("ASIN",), ("B000000021",), ("B000000022",),
                                                   ("B000000031",), ("B000000041",)])
        self.assertEqual(self.client.get(path.replace("sample", "another") + "/export").status_code, 404)

    def test_black_box_zip_keeps_each_group_at_or_below_500_unique_asins(self):
        with self.sessions.begin() as db:
            for index in range(4):
                db.get(CrawlProductItem, str(index + 1)).raw_payload = {
                    "splitContext": {"sourceAsins": [f"B{index * 130 + i:09}" for i in range(130)]}}
        path = self.start()
        response = self.client.get(path + "/export")
        self.assertEqual(response.headers["content-type"], "application/zip")
        counts = []
        with ZipFile(io.BytesIO(response.content)) as archive:
            for name in archive.namelist():
                book = load_workbook(io.BytesIO(archive.read(name)), read_only=True)
                counts.append(len(list(book.active.values)) - 1)
                book.close()
        self.assertEqual(counts, [500, 20])

    def test_legacy_variants_and_incomplete_matrices_are_distinguished(self):
        with self.sessions.begin() as db:
            db.get(CrawlProductItem, "1").raw_payload = {
                "product": {"sourceVariants": [{"asin": "B000000011"}, {"asin": "B000000012"}]}}
            db.get(CrawlProductItem, "2").raw_payload = {
                "variantMatrix": {"complete": False}, "splitContext": {"sourceAsins": ["B000000021"]}}
        path = self.start()
        result = self.report(path, "B000000011,1,120,800\nB000000012,2,30,800\nB000000021,5,60,800")
        rows = result.json()["rows"]
        self.assertEqual(rows[0]["units"], 3)
        self.assertEqual(rows[1]["reason"], "incomplete")
        self.assertIsNone(rows[1]["rank"])

    def test_export_rankings_marks_top_and_never_writes_formulas(self):
        with self.sessions.begin() as db:
            db.get(Draft, ("sample", self.gids[2])).title = "=A1"
        path = self.start()
        self.report(path, "B000000031,70,200,800\nB000000041,5,20,800")
        response = self.client.get(path + "/ranking.xlsx?percent=25")
        self.assertEqual(response.status_code, 200)
        book = load_workbook(io.BytesIO(response.content), read_only=True)
        self.addCleanup(book.close)
        rows = list(book.active.values)
        self.assertEqual(rows[1][:4], (1, "Top", self.gids[2], "=A1"))
        self.assertEqual(book.active["D2"].data_type, "s")
        self.assertEqual(rows[2][0], 2)
        self.assertNotEqual(rows[2][1], "Top")
        self.assertEqual(len(rows), 5)

    def test_reuse_only_explicit_recent_same_store_reports_preserves_original_measurement_time(self):
        path = self.start()
        with patch("engine.distributed.amazon_sales._now", return_value="2026-01-01T20:00:00+00:00"):
            self.report(path, "B000000031,70,200,800")
        payload = {"gids": [self.gids[2]], "reuse": path.split("/")[-1]}
        with patch("engine.distributed.amazon_sales._now", return_value="2026-01-02T10:00:00+00:00"):
            response = self.client.post(self.path, json=payload)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["covered"], 1)
            self.assertEqual(response.json()["rows"][0]["units"], 70)
            self.assertEqual(response.json()["imported"], "2026-01-01T20:00:00+00:00")
            self.assertEqual(self.client.post(self.path, json={**payload, "reuse": "absent"}).status_code, 404)
        with patch("engine.distributed.amazon_sales._now", return_value="2026-01-02T20:00:01+00:00"):
            self.assertEqual(self.client.post(self.path, json=payload).status_code, 409)
