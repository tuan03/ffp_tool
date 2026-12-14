import asyncio
import threading
import unittest
from unittest.mock import AsyncMock, Mock

from engine.etsy_crawler import build_ffp_etsy_crawled_product, fetch_etsy_api_baseline, merge_etsy_browser_verification
from engine.etsy_presets import apply_etsy_profile
from engine.tests.test_etsy_integration import _sample_etsy_listing_api


def baseline(owner=None):
    listing = _sample_etsy_listing_api()
    listing.update(title="Custom Leather Handbag", user_id=owner, inventory=None, has_variations=True)
    auth = Mock()
    auth.get_status.return_value = {"etsyUserId": "5678", "tokenExpired": False}

    def request(path, *, oauth):
        if path.endswith("/inventory"):
            raise AssertionError("Inventory requires the owner")
        return (listing if "?" in path else {"results": []}), {}

    auth.request_json.side_effect = request
    return fetch_etsy_api_baseline("1876543210", auth)


def options(complete=True):
    return {"etsyVariationCount": 2, "etsyInventoryComplete": complete, "etsyVariants": [
        {"optionValues": {"Size": size, "Color": color}, "priceText": ""}
        for size, color in [("S", "Blue"), ("Large", "Red"), ("Wallet only", "Blue"), ("XL (sold out)", "Pink")]
    ]}


class EtsyBrowserTests(unittest.TestCase):
    def test_public_crawl_never_requests_private_inventory(self):
        for owner in (None, 1234, 5678):
            self.assertTrue(baseline(owner)["needsBrowserVariants"])

    def test_foreign_listing_keeps_source_prices_missing_but_allows_verified_catalog(self):
        base = baseline()
        self.assertTrue(base["needsBrowserVariants"])
        raw = build_ffp_etsy_crawled_product(merge_etsy_browser_verification(base, options()))
        self.assertTrue(raw["syncBlockers"])
        self.assertFalse(raw["variantMatrix"]["complete"])
        self.assertEqual(raw, apply_etsy_profile(raw, "default"))
        out = apply_etsy_profile(raw, "preaurem")
        self.assertEqual([], out["syncBlockers"])
        self.assertTrue(out["variantMatrix"]["complete"])
        self.assertTrue(out["evidenceComplete"])
        self.assertEqual({"Size"}, set(out["variantMatrix"]["dimensions"]))
        self.assertEqual({48.9, 68.9, 99.9}, {v["price"]["amount"] for v in out["variants"]})
        self.assertEqual(6, len(out["etsyWalletCatalog"]["variants"]))
        self.assertTrue(all(v["price"] is None for v in out["sourceVariants"]))
        self.assertEqual(out, apply_etsy_profile(out, "preaurem"))

    def test_catalog_ignores_all_source_axes_and_preserves_localized_evidence(self):
        sizes = ["Small", "Medium [Recommend]", "Large", "Wallet - One Size",
                 "Wallet & Handbag S", "Wallet & Handbag M", "Wallet & Handbag L"]
        for axis, values in [("Select Product and Size", sizes), ("Size", sizes[:4])]:
            rows = [{"optionValues": {
                axis: f"{size} (1,156,749\u20ab - 1,272,452\u20ab)",
                "Material": f"{material} ({i + 1},156,749\u20ab)",
            }} for i, size in enumerate(values) for material in ["PU (Matte)", "Twill Faux-Recommend"]]
            browser = {"etsyVariationCount": 2, "etsyInventoryComplete": True, "etsyVariants": rows}
            raw = build_ffp_etsy_crawled_product(merge_etsy_browser_verification(baseline(), browser))
            out = apply_etsy_profile(raw, "preaurem")
            self.assertEqual([], out["syncBlockers"])
            self.assertEqual(3, len(out["variants"]))
            self.assertTrue(all(list(v["options"]) == ["Size"] for v in out["variants"]))
            self.assertEqual(len(rows), len(out["sourceVariants"]))
            self.assertEqual(3, len({v["id"] for v in out["variants"]}))

    def test_catalog_shortcut_needs_active_physical_listing_gallery_and_available_units(self):
        from engine.etsy_presets import can_use_etsy_listing_evidence
        product = baseline()["apiProduct"]
        self.assertTrue(can_use_etsy_listing_evidence(product, "preaurem"))
        self.assertFalse(can_use_etsy_listing_evidence(product, "default"))
        for changes in [{"images": []}, {"title": "Only Wallet"}, {"title": "Wallet for Handbag"},
                        {"sourceMeta": {**product["sourceMeta"], "state": "sold_out"}},
                        {"sourceMeta": {**product["sourceMeta"], "availableUnits": 0}},
                        {"sourceMeta": {**product["sourceMeta"], "personalizable": True},
                         "personalization": {"source": "etsy_api_missing_questions", "questions": []}},
                        {"sourceMeta": {**product["sourceMeta"], "requiresManualIntervention": True}}]:
            self.assertFalse(can_use_etsy_listing_evidence({**product, **changes}, "preaurem"))
        merged = merge_etsy_browser_verification(baseline(), None, catalog_only=True)
        raw = build_ffp_etsy_crawled_product(merged)
        self.assertFalse(raw["variantMatrix"]["optionsVerified"])
        self.assertFalse(raw["variantMatrix"]["complete"])
        out = apply_etsy_profile(raw, "preaurem")
        self.assertEqual(3, len(out["variants"]))
        self.assertEqual([], out["syncBlockers"])
        self.assertTrue(out["etsyCatalogOnly"])
        self.assertTrue(out["variantMatrix"]["complete"])
        self.assertFalse(out["variantMatrix"]["optionsVerified"])

    def test_store_catalog_does_not_multiply_design_axes_or_sell_a_wallet_only(self):
        raw = build_ffp_etsy_crawled_product(merge_etsy_browser_verification(baseline(), options()))
        for profile, kind in [("jeminise", "Blanket"), ("chillgen", "Doormat")]:
            out = apply_etsy_profile(raw, profile, kind)
            self.assertTrue(out["etsyCatalogOnly"])
            self.assertNotIn("Color", out["variantMatrix"]["dimensions"])
            self.assertEqual([], out["syncBlockers"])
        raw["variants"] = [{"options": {"Style": "Wallet Only"}}]
        self.assertTrue(apply_etsy_profile(raw, "preaurem")["syncBlockers"])

    def test_prevent_catalog_overriding_incomplete_inventory_or_personalization(self):
        base = baseline()
        for partial in (None, options(False), {"etsyVariationCount": 0, "etsyVariants": [{"optionValues": {}}]}):
            raw = build_ffp_etsy_crawled_product(merge_etsy_browser_verification(base, partial))
            out = apply_etsy_profile(raw, "preaurem")
            self.assertTrue(out["syncBlockers"])
            self.assertFalse(out["variantMatrix"]["complete"])
        raw = build_ffp_etsy_crawled_product(merge_etsy_browser_verification(base, options()))
        raw["syncBlockers"].append("Unverified personalization")
        self.assertEqual(["Unverified personalization"], apply_etsy_profile(raw, "preaurem")["syncBlockers"])

    def test_navigation_retry_is_limited_and_does_not_mask_other_errors(self):
        from engine.playwright_pool import _read_etsy_snapshot

        async def check():
            page = AsyncMock()
            error = RuntimeError("Unable to retrieve content because the page is navigating and changing the content.")
            page.content.side_effect = [error, RuntimeError("Execution context was destroyed"), "listing"]
            self.assertEqual("listing", await _read_etsy_snapshot(page, None))
            self.assertEqual(3, page.content.await_count)
            page.content.reset_mock()
            page.content.side_effect = error
            with self.assertRaisesRegex(RuntimeError, "chuyển trang"):
                await _read_etsy_snapshot(page, None)
            self.assertEqual(4, page.content.await_count)
            page.content.side_effect = RuntimeError("permission denied")
            with self.assertRaisesRegex(RuntimeError, "permission denied"):
                await _read_etsy_snapshot(page, None)
            stop = threading.Event()
            stop.set()
            with self.assertRaises(InterruptedError):
                await _read_etsy_snapshot(page, stop)
        asyncio.run(check())

    def test_single_visible_selector_only_for_eligible_catalog(self):
        from engine.etsy_browser import single_etsy_axis
        html = """<h1>Leather Handbag</h1><form><label for="variation-1">Size</label>
          <select id="variation-1"><option value="">Select an option</option>
          <option value="1">Small ($45.90)</option><option value="2" disabled>Green</option>
          <option value="3">Wallet only</option></select></form>"""
        fast = single_etsy_axis(html)
        self.assertEqual([{"Size": "Small"}, {"Size": "Wallet only"}],
                         [r["optionValues"] for r in fast["etsyVariants"]])
        self.assertIsNone(single_etsy_axis(html + '<select id="variation-2"></select>'))
        self.assertIsNone(single_etsy_axis(html.replace("<select ", "<select disabled ")))
        self.assertIsNone(single_etsy_axis(html.replace("<form>", "<form hidden>")))
        self.assertIsNone(single_etsy_axis("<h1>Listing</h1>"))
