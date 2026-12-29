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
        with self.assertRaisesRegex(DriverError, "CHECK_SAVE_DIALOG"):
            self.download(set())

    def test_waits_for_a_second_report_to_settle_before_choosing(self):
        (self.custom / "Helium_10_Xray_first.csv").write_bytes(self.csv())
        def on_poll():
            if self.clock.sleep.call_count == 2:
                (self.custom / "Helium_10_Xray_next.csv").write_bytes(self.csv())
        with self.assertRaisesRegex(DriverError, "CHECK_SAVE_DIALOG"):
            self.download(set(), on_poll)

    def test_partial_download_never_counts_as_export(self):
        (self.custom / "Helium_10_Xray_new.csv.crdownload").write_bytes(self.csv())
        with self.assertRaisesRegex(DriverError, "NO_NEW_EXPORT"):
            self.download(set())

    def test_wrong_asin_never_returned(self):
        (self.custom / "Helium_10_Xray_wrong.csv").write_bytes(self.csv("B000000002"))
        with self.assertRaisesRegex(DriverError, "CHECK_SAVE_DIALOG"):
            self.download(set())

    def test_save_as_uses_only_agent_filename(self):
        (self.custom / "Helium_10_Xray_other.csv").write_bytes(self.csv())
        (self.custom / "Helium_10_Xray_owned.csv").write_bytes(self.csv())
        self.assertEqual(self.download(set(), saved=True), "Helium_10_Xray_owned.csv")

    @staticmethod
    def csv(asin="B000000001"):
        return f"Display Order,ASIN,ASIN Sales\n1.,{asin},5\n".encode()

    def download(self, before, on_poll=None, saved=False):
        self.clock = Mock()
        self.clock.monotonic.side_effect = [0, 1, 2, 3, 4, 5, 26]
        if on_poll:
            self.clock.sleep.side_effect = lambda _: on_poll()
        with patch.object(chrome_xray, "time", self.clock), patch.object(chrome_xray, "_check_permission"), \
                patch.object(chrome_xray, "_save_dialog", return_value=saved):
            return chrome_xray._download(Mock(), self.custom / "Helium_10_Xray_owned.csv", before, "B000000001")
