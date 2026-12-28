"""Offline pilot checks. No Chrome session or real Downloads folder required."""

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/amazon-sales-pilot.py"
spec = importlib.util.spec_from_file_location("sales_pilot", SCRIPT)
pilot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pilot)
JOB = "00000000-0000-4000-8000-000000000001"
ASIN = "B000000001"
EXPORT = ("Display Order,ASIN,ASIN Sales,Sponsored\n"
          "1.,B000000001,0.122,\n1.1.,B000000002,0.543,\n2.,B000000003,7,Sponsored\n")


class WindowsExportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.batch = self.folder / (JOB + ".json")
        self.original = json.dumps({"status": "done", "rows": [
            {"asin": ASIN, "metrics": {"summaryUnits": 5}}]})
        self.batch.write_text(self.original)
        self.old = self.folder / "Helium_10_Xray_2026-01-01.csv"
        self.old.write_text(EXPORT)
        self.enterContext(patch.object(pilot, "FOLDER", self.folder))
        self.driver = self.enterContext(patch.object(pilot, "export_with_windows"))

    def collect(self, asin=ASIN):
        return pilot.collect_xray(JOB, asin, "Test profile", self.folder)

    def test_audits_only_the_new_export_and_keeps_original(self):
        self.driver.side_effect = lambda *args: (self.folder / "Helium_10_Xray_2026-01-01 (1).csv").write_text(EXPORT)
        observed = self.collect()
        self.assertEqual(observed["withUnits"], 2)
        self.assertEqual(observed["excludedAds"], 1)
        self.assertEqual(observed["rows"][0]["units"], 0.122)
        self.assertEqual(observed["rows"][0]["summaryUnits"], 5)
        self.assertEqual(self.batch.read_text(), self.original)
        self.assertEqual(self.old.read_text(), EXPORT)
        self.driver.assert_called_once()

    def test_unknown_asin_cannot_launch_a_browser_action(self):
        for asin in ("B000000009", "B000000001/path", ""):
            with self.assertRaises(ValueError):
                self.collect(asin)
        self.driver.assert_not_called()

    def test_never_uses_an_old_unrelated_or_unfinished_report(self):
        def unrelated(*args):
            (self.folder / "other.csv").write_text(EXPORT)
            (self.folder / "Helium_10_Xray_new.csv.crdownload").write_text(EXPORT)
        self.driver.side_effect = unrelated
        with self.assertRaisesRegex(ValueError, "NO_NEW_EXPORT"):
            self.collect()

    def test_wrong_group_or_multiple_simultaneous_exports_fail_closed(self):
        def write(*args):
            (self.folder / "Helium_10_Xray_2026-01-02.csv").write_text(EXPORT.replace(ASIN, "B000000009"))
        self.driver.side_effect = write
        with self.assertRaises(ValueError):
            self.collect()
        def simultaneous(*args):
            for n in [3, 4]:
                (self.folder / f"Helium_10_Xray_2026-01-0{n}.csv").write_text(EXPORT)
        self.driver.side_effect = simultaneous
        with self.assertRaisesRegex(ValueError, "AMBIGUOUS_EXPORT"):
            self.collect()

    def test_permission_prompt_is_terminal_and_not_retried(self):
        self.driver.side_effect = ValueError("DOWNLOAD_PERMISSION")
        with self.assertRaisesRegex(ValueError, "DOWNLOAD_PERMISSION"):
            self.collect()
        self.driver.assert_called_once()

    def test_only_one_desktop_export_at_a_time(self):
        def during_export(*args):
            self.driver.side_effect = AssertionError("second desktop export")
            with self.assertRaisesRegex(ValueError, "XRAY_BUSY"):
                self.collect()
            (self.folder / "Helium_10_Xray_2026-01-02.csv").write_text(EXPORT)
        self.driver.side_effect = during_export
        self.assertEqual(self.collect()["matched"], 2)
        self.driver.assert_called_once()

    def test_only_a_completed_local_batch_can_export(self):
        self.batch.write_text('{"status":"running","rows":[]}')
        with self.assertRaises(ValueError):
            self.collect()
        self.driver.assert_not_called()
