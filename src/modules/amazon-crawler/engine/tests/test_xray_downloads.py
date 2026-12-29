import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from engine.distributed import chrome_xray, xray_agent, xray_downloads
from engine.distributed.chrome_uia import DriverError


class XrayDownloadsTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict("os.environ", LOCALAPPDATA=str(self.root)))
        self.enterContext(patch.object(xray_agent, "_settings", return_value=self.root / "settings.json"))
        self.windows = self.root / "Redirected"
        self.windows.mkdir()
        self.enterContext(patch.object(xray_downloads, "windows_downloads", return_value=self.windows))
        self.profile = "Profile 7"
        self.prefs = self.root / "Google/Chrome/User Data" / self.profile / "Preferences"
        self.prefs.parent.mkdir(parents=True)
        self.custom = self.root / "Thư mục tải"
        self.custom.mkdir()

    def test_old_settings_and_live_chrome_changes_follow_selected_profile(self):
        (self.root / "settings.json").write_text('{"profile":"Profile 7"}')
        self.assertEqual(xray_agent.export_folder("server", self.profile), self.windows)
        self.prefs.write_text(json.dumps({"download": {"default_directory": str(self.custom)}}))
        self.assertEqual(xray_agent.export_folder("server", self.profile), self.custom)
        self.assertEqual(xray_agent.export_folder("server", "Default"), self.windows)
        for bad in ("{", "null", '{"download":{"default_directory":"relative"}}'):
            self.prefs.write_text(bad)
            self.assertEqual(xray_agent.export_folder("server", self.profile), self.windows)

    def test_manual_folder_stays_local_to_profile_and_can_revert_to_auto(self):
        xray_agent.save_profile("server", self.profile, str(self.custom))
        self.assertEqual(xray_agent.export_folder("server", self.profile), self.custom)
        xray_agent.save_profile("server", "Default")
        self.assertEqual(xray_agent.export_folder("server", "Default"), self.windows)
        self.assertEqual(xray_agent.export_folder("server", self.profile), self.custom)
        xray_agent.save_profile("server", self.profile, "")
        self.assertEqual(xray_agent.export_folder("server", self.profile), self.windows)

    def test_missing_configured_directory_does_not_scan_unrelated_location(self):
        missing = self.custom / "missing"
        self.prefs.write_text(json.dumps({"download": {"default_directory": str(missing)}}))
        self.assertEqual(xray_agent.export_folder("server", self.profile), missing)

    def test_ignores_old_partial_and_wrong_asin_then_selects_only_matching_csv(self):
        old = self.custom / "Helium_10_Xray_old.csv"
        old.write_bytes(self.csv())
        other = self.custom / "Helium_10_Xray_other.csv"
        other.write_bytes(self.csv("B000000002"))
        (self.custom / "Helium_10_Xray_test.csv.crdownload").write_bytes(self.csv())
        target = self.custom / "Helium_10_Xray_2026-02-01 (1).csv"
        def on_poll():
            if self.clock.sleep.call_count == 3:
                target.write_bytes(self.csv())
        self.assertEqual(self.download({old}, on_poll), target.name)
        self.assertTrue(old.exists())
        self.assertTrue(other.exists())

    def test_two_matching_reports_pause_instead_of_guessing(self):
        for name in ("first", "second"):
            (self.custom / f"Helium_10_Xray_{name}.csv").write_bytes(self.csv())
        with self.assertRaisesRegex(DriverError, "XRAY_AMBIGUOUS"):
            self.download(set())

    def test_waits_for_a_second_report_to_settle_before_choosing(self):
        (self.custom / "Helium_10_Xray_first.csv").write_bytes(self.csv())
        def on_poll():
            if self.clock.sleep.call_count == 2:
                (self.custom / "Helium_10_Xray_next.csv").write_bytes(self.csv())
        with self.assertRaisesRegex(DriverError, "XRAY_AMBIGUOUS"):
            self.download(set(), on_poll)

    def test_partial_download_never_counts_as_export(self):
        (self.custom / "Helium_10_Xray_new.csv.crdownload").write_bytes(self.csv())
        with self.assertRaisesRegex(DriverError, "XRAY_DOWNLOAD_PENDING"):
            self.download(set())

    def test_wrong_asin_never_returned(self):
        (self.custom / "Helium_10_Xray_wrong.csv").write_bytes(self.csv("B000000002"))
        with self.assertRaisesRegex(DriverError, "XRAY_INVALID_REPORT"):
            self.download(set())

    def test_save_as_with_browser_suffix_accepts_only_new_matching_report(self):
        old = self.custom / "Helium_10_Xray_2026-01-01.csv"
        old.write_bytes(self.csv())
        fresh = self.custom / "Helium_10_Xray_2026-01-01 (3).csv"
        fresh.write_bytes(self.csv())
        self.assertEqual(self.download({old}, saved=True), fresh.name)

    def test_prior_download_finishing_does_not_become_a_new_candidate(self):
        partial = self.custom / "Helium_10_Xray_prior.csv.crdownload"
        partial.write_bytes(self.csv())
        def finish():
            if self.clock.sleep.call_count == 1:
                partial.rename(partial.with_suffix(""))
        with self.assertRaisesRegex(DriverError, "NO_NEW_EXPORT"):
            self.download({partial}, finish)

    def test_save_as_without_file_and_two_matches_across_folders(self):
        with self.assertRaisesRegex(DriverError, "XRAY_SAVE_INCOMPLETE"):
            self.download(set(), saved=True)
        for folder in (self.windows, self.custom):
            (folder / "Helium_10_Xray_test.csv").write_bytes(self.csv())
        with self.assertRaisesRegex(DriverError, "XRAY_AMBIGUOUS"):
            self.download(set(), saved=True, secondary=self.windows)

    def test_primary_has_priority_when_delayed(self):
        (self.custom / "Helium_10_Xray_alternative.csv").write_bytes(self.csv())
        def later():
            if self.clock.sleep.call_count == 3:
                (self.custom / "Helium_10_Xray_owned.csv").write_bytes(self.csv())
        self.assertEqual(self.download(set(), later, saved=True), "Helium_10_Xray_owned.csv")

    def test_secondary_directory_and_replaced_report(self):
        report = self.windows / "Helium_10_Xray_2026-01-01.csv"
        report.write_bytes(b"prior export")
        before = xray_downloads.report_snapshot((self.custom, self.windows))
        report.write_bytes(self.csv())
        self.assertEqual(self.download(before, saved=True, secondary=self.windows), str(report))

    def test_pending_export_can_complete_after_25_seconds(self):
        partial = self.custom / "Helium_10_Xray_new.csv.crdownload"
        partial.write_bytes(self.csv())
        def finish():
            if self.clock.sleep.call_count == 28:
                partial.rename(partial.with_suffix(""))
        self.assertEqual(self.download(set(), finish), "Helium_10_Xray_new.csv")

    def test_chrome_failure_after_save_does_not_hide_valid_csv(self):
        report = self.custom / "Helium_10_Xray_download.csv"
        report.write_bytes(self.csv())
        self.assertEqual(self.download(set(), saved=OSError("closed dialog")), report.name)

    def test_save_as_uses_only_agent_filename(self):
        (self.custom / "Helium_10_Xray_other.csv").write_bytes(self.csv())
        (self.custom / "Helium_10_Xray_owned.csv").write_bytes(self.csv())
        self.assertEqual(self.download(set(), saved=True), "Helium_10_Xray_owned.csv")

    @staticmethod
    def csv(asin="B000000001"):
        return f"Display Order,ASIN,ASIN Sales\n1.,{asin},5\n".encode()

    def download(self, before, on_poll=None, saved=False, secondary=None):
        self.clock = Mock()
        self.clock.monotonic.side_effect = range(100)
        if on_poll:
            self.clock.sleep.side_effect = lambda _: on_poll()
        with patch.object(chrome_xray, "time", self.clock), patch.object(chrome_xray, "_check_permission"), \
                patch.object(chrome_xray, "_save_dialog", return_value=saved,
                             side_effect=saved if isinstance(saved, Exception) else None):
            if isinstance(before, set):
                before = {path: xray_downloads.file_stamp(path) for path in before}
            return chrome_xray._download(Mock(), self.custom / "Helium_10_Xray_owned.csv", before,
                                         "B000000001", secondary=secondary)
