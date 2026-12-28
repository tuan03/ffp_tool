from io import BytesIO
import unittest

from openpyxl import Workbook

from engine.distributed.sales_export_audit import audit_export


class SalesExportAuditTests(unittest.TestCase):
    samples = ["B000000001", "B000000002", "B000000003"]

    def test_match_exact_children_and_keep_summary_separate(self):
        raw = (b"ASIN,Child ASIN,ASIN Sales,Parent Level Sales,ASIN Revenue\n"
               b"B000000099,B000000002,0,5,$0\n"
               b"B000000099,B000000001,3,5,$100\n"
               b"B000000099,B000000004,2,5,$80\n")
        report = audit_export(raw, "csv", self.samples, {"B000000002": 5})
        self.assertEqual(report["withUnits"], 2)
        self.assertEqual([row["status"] for row in report["rows"]], ["EXPLICIT", "EXPLICIT", "ABSENT"])
        self.assertEqual(report["rows"][1]["units"], 0)
        self.assertEqual(report["rows"][1]["summaryUnits"], 5)
        self.assertNotIn("B000000004", str(report))

    def test_population_and_relative_strength_do_not_imply_unit_sales(self):
        raw = (b"ASIN;Parent Level Sales;Sales;Recent Purchases;Variation Sales Strength\n"
               b"B000000001;90;12;50+;High\nB000000002;90;44;N/A;Low\n")
        report = audit_export(raw, "csv", self.samples)
        self.assertEqual(report["withUnits"], 0)
        self.assertEqual(report["rows"][0]["status"], "NO_CHILD_COLUMN")
        self.assertEqual(report["rows"][0]["parentUnits"], 90)
        self.assertIn("customers", report["columns"])
        self.assertIn("strength", report["columns"])

    def test_flag_a_repeated_parent_total_within_one_family(self):
        book = Workbook()
        book.active.append(["ASIN", "Parent ASIN", "ASIN Sales", "Parent Level Sales"])
        for asin in self.samples:
            book.active.append([asin, "B000000099", 5, 5])
        stream = BytesIO()
        book.save(stream)
        report = audit_export(stream.getvalue(), "xlsx", self.samples)
        self.assertEqual(report["withUnits"], 0)
        self.assertEqual({row["status"] for row in report["rows"]}, {"REPEATED_PARENT"})

    def test_reject_ineligible_data_per_asin(self):
        raw = (b"ASIN,ASIN Sales,Country,Period Days\n"
               b"B000000001,12,US,90\nB000000002,9,CA,30\nB000000003,12.5%,US,30\n")
        report = audit_export(raw, "csv", self.samples)
        self.assertEqual(report["withUnits"], 0)
        self.assertEqual([r["status"] for r in report["rows"]], ["WRONG_PERIOD", "WRONG_MARKET", "INVALID"])

    def test_us_xray_preserves_fractional_estimates_and_ignores_sponsored_placements(self):
        raw = (b"Display Order,ASIN,Parent Level Sales,ASIN Sales,ASIN Revenue,Sponsored\n"
               b"1.,B000000001,2,0.1234,9.50,\n1.1.,B000000002,2,1.876,144.01,\n"
               b"2.,B000000003,10,10,100,Sponsored Display\n"
               b"3.,B000000002,42,42,919,Sponsored\n")
        report = audit_export(raw, "csv", self.samples)
        self.assertEqual(report["withUnits"], 2)
        self.assertEqual(report["excludedAds"], 2)
        self.assertEqual(report["rows"][0]["units"], 0.1234)
        self.assertEqual(report["rows"][1]["units"], 1.876)
        self.assertEqual(report["rows"][1]["revenue"], 144.01)
        self.assertEqual(report["rows"][2]["status"], "ABSENT")

    def test_dont_merge_disagreeing_rows_or_guess_missing_units(self):
        raw = b"ASIN,ASIN Sales\nB000000001,10\nB000000001,9\nB000000002,N/A\nB000000003,0\n"
        report = audit_export(raw, "csv", self.samples)
        self.assertEqual([r["status"] for r in report["rows"]], ["CONFLICT", "MISSING", "EXPLICIT"])
        self.assertEqual(report["withUnits"], 1)

    def test_reject_unrelated_files_and_ambiguous_columns(self):
        for raw in (b"Name,Other\n", b"ASIN,ASIN Sales,Child ASIN Sales\nB000000001,3,5\n"):
            with self.assertRaises(ValueError):
                audit_export(raw, "csv", self.samples)

    def test_expand_one_verified_display_group_without_fetching_every_child(self):
        raw = (b"Display Order,ASIN,ASIN Sales,Sponsored\n"
               b"1.,B000000001,0.123,\n1.1.,B000000002,0.233,\n1.10.,B000000003,1.27,\n"
               b"10.,B000000004,70,\n2.,B000000005,42,Sponsored Display\n")
        report = audit_export(raw, "csv", self.samples[1:2], expand=True)
        self.assertEqual([row["asin"] for row in report["rows"]], self.samples)
        self.assertEqual(report["withUnits"], 3)
        with self.assertRaises(ValueError):
            audit_export(raw, "csv", ["B000000005"], expand=True)
        with self.assertRaises(ValueError):
            audit_export(raw + b"4.,B000000002,1,\n", "csv", self.samples[1:2], expand=True)
        with self.assertRaises(ValueError):
            audit_export(b"ASIN,ASIN Sales\nB000000001,2", "csv", self.samples[:1], expand=True)
