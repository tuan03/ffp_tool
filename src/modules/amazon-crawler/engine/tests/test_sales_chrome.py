import tempfile
import unittest
from pathlib import Path

from engine.distributed.sales_chrome import (
    batch_ids, evaluate_sample, read_metrics, parse_amount, read_exports, report_files,
)


class ChromeSalesTests(unittest.TestCase):
    def test_pilot_limits_and_identity(self):
        ids = ["B000000011", "B000000012"]
        self.assertEqual(batch_ids(ids + ids), ids)
        for samples in [[], ["https://example.org"], ["B00000001;"], [f"B{n:09}" for n in range(11)]]:
            with self.assertRaises(ValueError):
                batch_ids(samples)
        self.assertEqual(evaluate_sample(ids[0], {"asin": ids[1]})["status"], "OTHER_ASIN")
        self.assertEqual(evaluate_sample(ids[0], {"asin": ids[0], "rows": [
            {"asin": ids[1], "ASIN Sales": "42"}]})["status"], "NO_CHILD_SALES")

    def test_localized_numbers_and_missing_data(self):
        self.assertEqual(parse_amount("1.234", integer=True), 1234)
        self.assertEqual(parse_amount("1,234", integer=True), 1234)
        self.assertEqual(parse_amount("$1.234,50"), 1234.50)
        self.assertEqual(parse_amount("$1,234.50"), 1234.50)
        self.assertEqual(parse_amount("0", integer=True), 0)
        for value in ["", "N/A", "2+", "23%", "50k", "-1", "£45", "3.5", "1,00,12"]:
            self.assertIsNone(parse_amount(value, integer=True))

    def test_product_summary_never_gives_child_sales_to_siblings(self):
        ids = ["B000000011", "B000000012"]
        sample = {"asin": ids[0], "summary": 'Product Summary for "B000000011"\n30-Day Revenue\n$366\nUnit Sales:\n5\n'}
        metrics = read_metrics(sample, ids)
        self.assertEqual(metrics[ids[0]]["summaryUnits"], 5)
        self.assertEqual(metrics[ids[0]]["summaryRevenue"], 366)
        self.assertNotIn("units", metrics[ids[0]])
        self.assertNotIn(ids[1], metrics)
        self.assertEqual(read_metrics({**sample, "asin": "B000000013"}, ids), {})
        self.assertEqual(read_metrics({**sample, "summary": sample["summary"].replace(ids[0], ids[1])}, ids), {})

    def test_xray_fractional_estimates_are_not_thousands(self):
        asin = "B000000011"
        for text, units in [("0.123", 0.123), ("0.5338", 0.5338), ("2.524", 2.524), ("1,239.25", 1239.25)]:
            sample = {"asin": asin, "rows": [{"asin": asin, "ASIN Sales": text}]}
            self.assertEqual(evaluate_sample(asin, sample)["metrics"]["units"], units)
        self.assertIsNone(parse_amount("0.123", integer=True))

    def test_xray_explicit_units_only_ignore_unrelated_asins_and_conflicts(self):
        ids = ["B000000011", "B000000012"]
        table = {"asin": ids[0], "rows": [
            {"asin": ids[0], "ASIN Sales": "0", "ASIN Revenue": "$0,00", "Parent Level Sales": "73"},
            {"asin": ids[1], "ASIN Sales": "13", "ASIN Revenue": "$999,90"},
            {"asin": "B000000088", "ASIN Sales": "500"},
        ]}
        metrics = read_metrics(table, ids)
        self.assertEqual(set(metrics), set(ids))
        self.assertEqual(metrics[ids[0]]["units"], 0)
        self.assertEqual(metrics[ids[1]]["revenue"], 999.9)
        self.assertEqual(metrics[ids[0]]["parentUnits"], 73)
        table["rows"].append({"asin": ids[0], "ASIN Sales": "33"})
        self.assertNotIn(ids[0], read_metrics(table, ids))
        table["rows"] = [{"asin": ids[0], "Sales": "77", "Parent Level Sales": "30"}]
        self.assertNotIn("units", read_metrics(table, ids)[ids[0]])

    def test_only_fresh_matching_exports_from_dedicated_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw = "ASIN,ASIN Sales\nB000000011,2\nB000000012,1"
            (root / "old.csv").write_text(raw)
            seen = report_files(root)
            self.assertFalse(read_exports(root, seen, ["B000000011"]))
            (root / "export.csv").write_text(raw)
            rows = read_exports(root, seen, ["B000000011"])
            self.assertEqual(list(rows), ["B000000011"])
            self.assertEqual(rows["B000000011"]["units"], 2)

    def test_ambiguous_or_incomplete_values_never_become_sales(self):
        asin = "B000000011"
        for label in ["Monthly Sales", "Recent Purchases", "Parent Level Sales", "ASIN Sales (90 days)"]:
            data = evaluate_sample(asin, {"asin": asin, "rows": [{"asin": asin, label: "222"}]})
            self.assertNotIn("units", data["metrics"])
        self.assertNotIn("units", evaluate_sample(asin, {"asin": asin, "summary":
            'Product Summary for "B000000011"\n30-Day Revenue\n$0\nUnit Sales:\nN/A'})["metrics"])
