import asyncio
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from engine.distributed import chrome_sales as driver
from engine.distributed.chrome_heyetsy import read_etsy, read_strip
from engine.distributed.chrome_uia import Chrome, DriverError
from engine.distributed.chrome_xray import HELIUM_ORIGIN, _product, amazon_target, export_xray, helium_status


class BrowserTests(unittest.TestCase):
    def test_only_exact_amazon_product_and_host(self):
        self.assertTrue(amazon_target("https://www.amazon.com/Test/dp/B000000001?th=1", "B000000001"))
        for url in ("https://www.amazon.com/dp/B000000002", "https://www.amazon.com.evil/dp/B000000001",
                    "https://www.amazon.com/dp/B0000000012", "https://www.amazon.com/s?q=/dp/B000000001"):
            self.assertFalse(amazon_target(url, "B000000001"))

    def test_sidebar_ignores_metrics_past_listing_boundary(self):
        self.assertEqual(read_strip(["Total Views", "277", "Views 24H", "7", "Sold 24H", "-",
            "Total Sold", "2", "Revenue", "79.98 USD", "Favorites", "3", "HeyEtsy.com",
            "Sold 24H", "25", "Total Sold", "400", "Favorites", "99"]),
            {"sold": "-", "total": "2", "views": "277", "views24h": "7", "revenue": "79.98 USD", "favorites": "3"})

    def test_etsy_requires_main_strip_boundary_and_unique_metrics(self):
        self.assertEqual(read_strip(["Sold 24H", "0", "Total Sold", "17", "Avg/day", "1.5", "HeyEtsy.com"]),
                         {"sold": "0", "total": "17", "daily": "1.5"})
        for row in (["Sold 24H", "3", "Total Sold", "12"],
                    ["Sold 24H", "1", "Sold 24H", "3", "Total Sold", "12", "HeyEtsy.com"],
                    ["Sold 24H", "Loading...", "Total Sold", "12", "HeyEtsy.com"]):
            self.assertIsNone(read_strip(row))

    def test_helium_check_does_not_click_or_spend_searches(self):
        chrome = Mock()
        action = Mock(CurrentName="Helium 10 disabled", CurrentIsEnabled=False, CurrentIsOffscreen=False)
        chrome.by_class.return_value = [action]
        self.assertEqual(helium_status(chrome), "INACTIVE_TAB")
        action.CurrentName = "Helium 10\nSite access"
        action.CurrentIsEnabled = True
        self.assertEqual(helium_status(chrome), "PINNED")
        chrome.click.assert_not_called()
        chrome.by_class.return_value = []
        with self.assertRaisesRegex(DriverError, "PIN_HELIUM"):
            helium_status(chrome)

    def test_never_close_user_tab_or_redirect(self):
        chrome = Chrome.__new__(Chrome)
        chrome.owned = (1,)
        chrome.active_tab = Mock(return_value=Mock(GetRuntimeId=lambda: (2,)))
        chrome.address = Mock(return_value=Mock(CurrentValue="https://www.etsy.com/listing/123456"))
        chrome.invoke = Mock()
        chrome.close_owned(lambda url: True)
        chrome.active_tab.return_value.GetRuntimeId = lambda: (1,)
        chrome.close_owned(lambda url: False)
        chrome.invoke.assert_not_called()

    def test_transient_selection_gap_does_not_authorize_another_tab(self):
        chrome = Chrome.__new__(Chrome)
        chrome.owned = (11,)
        original = Mock(GetRuntimeId=lambda: (11,))
        other = Mock(GetRuntimeId=lambda: (12,))
        chrome.by_class = Mock(side_effect=[[], [original], [other]])
        chrome.pattern = Mock(return_value=Mock(CurrentIsSelected=True))
        with patch("engine.distributed.chrome_uia.time.sleep"):
            chrome.ensure_owned()
            with self.assertRaisesRegex(DriverError, "WINDOW_NOT_ACTIVE"):
                chrome.ensure_owned()
        self.assertEqual(chrome.by_class.call_count, 3)

    @patch("engine.distributed.chrome_xray.time.sleep")
    def test_waits_for_manual_amazon_check_without_clicking(self, _sleep):
        chrome = Mock()
        chrome.document.return_value.CurrentName = "Amazon"
        chrome.value.return_value = "https://www.amazon.com/dp/B000000001"
        chrome.visible.side_effect = [[], [Mock()], [], [Mock()], [], []]
        events = []
        _product(chrome, "B000000001", events.append)
        self.assertEqual(events, [True, False])
        chrome.click.assert_not_called()
        chrome.invoke.assert_not_called()

    @patch("engine.distributed.chrome_heyetsy.time.sleep")
    @patch("engine.distributed.chrome_heyetsy.listing_stats", return_value={"sold": "3", "total": "7"})
    def test_etsy_resumes_original_tab_after_switch_during_load(self, stats, _sleep):
        chrome = Mock()
        chrome.value.return_value = "https://www.etsy.com/listing/123456"
        chrome.controls.return_value = []
        chrome.ensure_owned.side_effect = [DriverError("WINDOW_NOT_ACTIVE"), None, None]
        result = read_etsy(chrome, "123456", Mock(), Mock())
        self.assertEqual(result["sold"], "3")
        chrome.open_tab.assert_called_once()
        stats.assert_called_once()
        self.assertEqual(chrome.document.call_count, 2)
        chrome.activate.assert_not_called()

    @patch("engine.distributed.chrome_heyetsy.time.sleep")
    @patch("engine.distributed.chrome_heyetsy.time.monotonic", side_effect=range(200))
    def test_etsy_does_not_read_another_tab_when_original_stays_inactive(self, clock, _sleep):
        chrome = Mock()
        chrome.ensure_owned.side_effect = DriverError("WINDOW_NOT_ACTIVE")
        with self.assertRaisesRegex(DriverError, "WINDOW_NOT_ACTIVE"):
            read_etsy(chrome, "123456", Mock(), Mock())
        chrome.document.assert_not_called()
        self.assertGreater(clock.call_count, 10)
        self.assertLess(clock.call_count, 100)

    @patch("engine.distributed.chrome_heyetsy.time.sleep")
    def test_etsy_redirect_never_credits_a_different_listing(self, _sleep):
        chrome = Mock()
        chrome.value.return_value = "https://www.etsy.com/listing/234567"
        chrome.controls.return_value = []
        with self.assertRaisesRegex(DriverError, "NO_DATA"):
            read_etsy(chrome, "123456", Mock(), Mock())
        self.assertFalse(chrome.finish.call_args.args[0](chrome.value.return_value))

    @patch("engine.distributed.chrome_xray.time.sleep")
    def test_no_export_for_unrelated_product(self, _sleep):
        chrome = Mock()
        chrome.document.return_value.CurrentName = "Product"
        chrome.visible.return_value = []
        chrome.value.return_value = "https://www.amazon.com/dp/B000000002"
        with self.assertRaisesRegex(DriverError, "OTHER_ASIN"):
            export_xray(chrome, "B000000001", False, Mock(), Mock())
        chrome.invoke.assert_not_called()
        chrome.click.assert_not_called()

    @patch("engine.distributed.chrome_xray._save_dialog", return_value=False)
    @patch("engine.distributed.chrome_xray.time.sleep")
    def test_export_invokes_one_verified_extension_action_and_one_csv_download(self, _sleep, _save):
        chrome = Mock()
        asin = "B000000001"
        doc, popup = Mock(CurrentName="Product"), Mock()
        action = Mock(CurrentName="Helium 10", CurrentIsOffscreen=False, CurrentIsEnabled=True)
        chrome.document.return_value = doc
        chrome.controls.return_value = [doc, popup]
        chrome.by_class.return_value = [action]
        chrome.value.side_effect = lambda el: HELIUM_ORIGIN + "popup" if el is popup else f"https://www.amazon.com/dp/{asin}"
        entry, panel, export, option = Mock(), Mock(), Mock(), Mock()
        chrome.parent.return_value = panel

        def visible(root, kind, pattern):
            if root is popup and "Product Research" in pattern:
                return [entry]
            if not chrome.invoke.called:
                return []
            if pattern in ("^Xray$", f"^{asin}$", "^Variations$"):
                return [Mock()]
            if pattern == "^Export$":
                return [export]
            if "CSV file" in pattern:
                return [option]
            return []

        chrome.visible.side_effect = visible
        with tempfile.TemporaryDirectory() as folder:
            destination = Path(folder) / "Helium_10_Xray_sample.csv"
            csv = f"Display Order,ASIN,ASIN Sales\n1.,{asin},5\n".encode()
            chrome.invoke.side_effect = lambda el: destination.write_bytes(csv) if el is panel else None
            step = Mock()
            self.assertEqual(export_xray(chrome, asin, True, destination, Mock(), step=step), destination.name)
            self.assertEqual([call.args[0] for call in step.call_args_list], ["PRODUCT", "CSV_REQUESTED"])
        chrome.click.assert_called_once_with(action)
        self.assertEqual([args.args[0] for args in chrome.invoke.call_args_list], [entry, export, panel])
        chrome.finish.assert_called_once()


class ProcessTests(unittest.IsolatedAsyncioTestCase):
    async def test_child_timeout_and_cancel_stop_the_browser_action(self):
        for cancel in (True, False):
            with patch.object(driver, "spawn_driver") as spawn:
                process, channel = Mock(), Mock()
                spawn.return_value = process, channel
                channel.poll.return_value = False
                task = asyncio.create_task(driver.run_sales("xray", "Sang", timeout=0.05))
                await asyncio.sleep(0)
                if cancel:
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task
                else:
                    self.assertEqual((await task).code, "TIMEOUT")
                process.terminate.assert_called_once()
                channel.close.assert_called_once()

    async def test_challenge_and_diagnostics_are_forwarded(self):
        with patch.object(driver, "spawn_driver") as spawn:
            process, channel = Mock(), Mock()
            spawn.return_value = process, channel
            channel.recv.side_effect = [("step", "PROFILE"), ("captcha", True), ("captcha", False),
                                        ("result", driver.DriverResult("READY"))]
            events = []
            result = await driver.run_sales("heyetsy", "Test", on_captcha=events.append)
            self.assertEqual(events, [True, False])
            self.assertEqual(result.steps, ["PROFILE"])
            self.assertEqual(result.code, "READY")
