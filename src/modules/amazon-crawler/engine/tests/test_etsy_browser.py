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
    def test_profile_listing_ignores_external_design_and_price_even_without_selectors(self):
        from engine.etsy_presets import can_use_etsy_listing_evidence
        for slug, title in [("jeminise", "Christian Blanket Quilt Throw"), ("chillgen", "Area Rug"),
                            ("preaurem", "Custom notebook")]:
            base = baseline()
            base["apiProduct"]["title"] = title
            base["apiProduct"]["personalization"] = {"questions": [
                {"id": "name", "label": "Name", "type": "text_input", "required": True},
                {"id": "font", "label": "Font (+$3)", "type": "dropdown", "addOnPrice": {"amount": 3},
                 "options": [{"label": "Script (+$3)"}, {"label": "Serif"}]}]}
            self.assertTrue(can_use_etsy_listing_evidence(base["apiProduct"], slug, use_profiles=True))
            raw = build_ffp_etsy_crawled_product(merge_etsy_browser_verification(base, None, profile_catalog=True))
            if slug == "chillgen":
                selected = apply_etsy_profile(raw, slug, "Coir Doormat", use_profiles=True)
                self.assertEqual(selected["chillgenMatChoice"], "chillgen_coir_doormat_v1")
                self.assertEqual(selected["variants"], [])
            out = apply_etsy_profile(raw, slug, use_profiles=True)
            self.assertEqual(out["productProfileResolution"], "pending_ai")
            self.assertEqual((out["variants"], out["sourceVariants"], out["preset"], out["syncBlockers"]), ([], [], None, []))
            group, = out["customization"]["optionGroups"]
            self.assertEqual(group["label"], "Font")
            self.assertEqual([o["label"] for o in group["options"]], ["Script", "Serif"])
            self.assertEqual(out["customization"]["textInputs"][0]["label"], "Name")
            self.assertTrue(out["evidenceComplete"])
            self.assertFalse(out["variantMatrix"]["optionsVerified"])
            self.assertEqual(apply_etsy_profile(out, slug, use_profiles=True), out)
            for change in [{"requiresManualIntervention": True}, {"media": []},
                           {"etsyContext": {**raw["etsyContext"], "availableUnits": 0}},
                           {"productDetails": {"State": "sold_out"}}]:
                self.assertNotEqual(apply_etsy_profile({**raw, **change}, slug, use_profiles=True).get("productProfileResolution"), "pending_ai")

    def test_profile_ignores_old_failed_walk_but_preserves_unrelated_blockers(self):
        for browser in [options(False), None]:
            merged = merge_etsy_browser_verification(baseline(), browser, browser_error=None if browser else "missing selectors")
            raw = build_ffp_etsy_crawled_product(merged)
            self.assertTrue(raw["syncBlockers"])
            out = apply_etsy_profile(raw, "jeminise", use_profiles=True)
            self.assertEqual(out["syncBlockers"], [])
            self.assertIsNone(out["customization"])
            self.assertEqual(out["variantMatrix"]["dimensions"], {})
            self.assertTrue(apply_etsy_profile(raw, "default", use_profiles=True)["syncBlockers"])
            raw["syncBlockers"].append("Blocked")
            self.assertIn("Blocked", apply_etsy_profile(raw, "jeminise", use_profiles=True)["syncBlockers"])

    def test_catalog_missing_form_never_silently_becomes_static(self):
        from engine.etsy_browser import listing_personalization
        base = baseline()
        base["apiProduct"]["sourceMeta"]["personalizable"] = True
        base["apiProduct"]["personalization"] = {"source": "etsy_api_missing_questions", "questions": []}
        missing = build_ffp_etsy_crawled_product(merge_etsy_browser_verification(base, None, profile_catalog=True))
        self.assertTrue(missing["customizationBlockers"])
        html = '<h1>Throw</h1><select id="variation-1"></select><label for="personalization">Name</label><textarea id="personalization" maxlength="40" required></textarea>'
        form = listing_personalization(html)
        self.assertIsNone(listing_personalization('<h1>Throw</h1><textarea id="comment"></textarea>'))
        merged = merge_etsy_browser_verification(base, {"etsyPersonalization": form}, profile_catalog=True)
        raw = build_ffp_etsy_crawled_product(merged)
        self.assertEqual(raw["customization"]["textInputs"][0]["maxLength"], 40)
        self.assertTrue(raw["customization"]["textInputs"][0]["required"])
        self.assertFalse(raw["syncBlockers"])

    def test_profile_only_requests_public_listing_and_media_and_form(self):
        auth = Mock()
        listing = _sample_etsy_listing_api(buyer_price_loaded=False)
        listing.update(inventory=None, shop_id=1234)
        auth.request_json.side_effect = lambda path, **kwargs: (listing if "?" in path else {"results": []}, {})
        base = fetch_etsy_api_baseline("1876543210", auth, profile_catalog=True)
        self.assertFalse(base["needsPriceVerification"] or base["needsBrowserVariants"])
        for call in auth.request_json.call_args_list:
            self.assertNotRegex(call.args[0], "BuyerPrice|batch|variation-images|inventory")

    def test_profile_legacy_and_design_instructions(self):
        base = baseline()
        base["apiProduct"]["sourceMeta"]["personalizable"] = True
        for instructions, blocked in [("Enter name", False), ("Select a design from the dropdown above", True)]:
            base["apiProduct"]["personalization"] = {"is_personalizable": True, "personalization_instructions": instructions,
                                                     "personalization_is_required": True}
            raw = build_ffp_etsy_crawled_product(merge_etsy_browser_verification(base, None, profile_catalog=True))
            self.assertEqual(bool(raw["customizationBlockers"]), blocked)
            self.assertEqual(raw["customization"]["textInputs"][0]["instructions"], instructions)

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
