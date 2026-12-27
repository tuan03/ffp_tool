import unittest

from engine.etsy_presets import apply_etsy_profile, can_use_etsy_listing_evidence
from engine.customization_converter import prepare_cover_form


class CoverProfileTests(unittest.TestCase):
    def test_etsy_cover_preserves_custom_inputs_without_a_handbag_matrix(self):
        raw = {"listingId": "123456789", "title": "Personalized Bible Cover", "images": ["main"],
               "variants": [{"id": "one"}], "sourceVariants": [{"id": "one"}],
               "variantMatrix": {"catalogListingVerified": True}, "personalization": {"label": "Name"},
               "sourceMeta": {"state": "active", "listingType": "physical", "availableUnits": 1}}
        self.assertTrue(can_use_etsy_listing_evidence(raw, "preaurem", use_profiles=True))
        result = apply_etsy_profile(raw, "preaurem", use_profiles=True)
        self.assertEqual(result["productProfileResolution"], "pending_ai")
        self.assertFalse(result.get("preset"))
        self.assertEqual(result["variants"], [])
        self.assertTrue(result["sourceVariants"])
        self.assertEqual(result["personalization"], raw["personalization"])
        self.assertFalse(can_use_etsy_listing_evidence({**raw, "title": "Wallet only"}, "preaurem", use_profiles=True))

    def test_only_store_choices_are_removed_from_cover_form(self):
        form = {"optionGroups": [{"id": "s", "label": "Size"}, {"id": "c", "label": "Font Size"},
                                {"id": "strap", "label": "Add Leather Strap?"}],
                "pricing": {"paidOptionGroups": [{"id": "n", "label": "Add a matching Leather Notebook?"}]},
                "textInputs": [{"id": "name", "label": "Your name"}]}
        clean, blocker = prepare_cover_form(form)
        self.assertFalse(blocker)
        self.assertEqual([g["id"] for g in clean["optionGroups"]], ["c"])
        self.assertEqual(clean["textInputs"], form["textInputs"])
        self.assertNotIn("paidOptionGroups", clean.get("pricing", {}))
        self.assertEqual(len(form["optionGroups"]), 3)
        _, blocker = prepare_cover_form({**form, "componentParent": {"name": "n"}})
        self.assertTrue(blocker)

    def test_review_uses_only_the_approved_profile_matrix_for_cover(self):
        from engine.distributed.draft_audit import store_variant_presets, find_store_variant_preset
        key = "preaureum_bible_cover_v1"
        rows = [{"options": {"Size": size, "Strap": strap, "Notebook": notebook},
                 "metadata": {"profileKey": key}, "price": {"amount": 38.94 + index, "currency": "USD"}}
                for index, size in enumerate(("M", "L", "XL", "2XL"))
                for strap in ("No", "Yes") for notebook in ("NO", "YES")]
        product = {"profileKey": key, "optionOrder": ["Strap", "Size", "Notebook"], "variants": rows}
        presets = store_variant_presets("preaureum_real", product)
        self.assertEqual([p["id"] for p in presets["presets"]], [key])
        approved = find_store_variant_preset("preaureum_real", key, presets)
        self.assertEqual(approved["variantCount"], 16)
        self.assertEqual(approved["productOptions"][0]["name"], "Strap")
        self.assertIsNone(find_store_variant_preset("preaureum_real", "preaureum_handbag_v1", presets))
        self.assertIsNone(find_store_variant_preset("preaureum", key))
        self.assertEqual(store_variant_presets("preaureum", {"productType": "Bible Cover"})["presets"], [])
        self.assertEqual(store_variant_presets("preaureum", {**product, "variants": rows[:-1]})["presets"], [])

    def test_niv_review_uses_only_the_synchronized_engraving_variants(self):
        from engine.distributed.draft_audit import store_variant_presets, find_store_variant_preset
        key = "preaureum_niv_engraved_bible_v1"
        axis = "Where do you want to custom?"
        rows = [{"options": {axis: side}, "metadata": {"profileKey": key}, "price": {"amount": price, "currency": "USD"}}
                for side, price in (("Just The Front", 82.99), ("Front & Back", 102.99))]
        product = {"profileKey": key, "productType": "NIV Engraved Bible", "optionOrder": [axis], "variants": rows}
        context = store_variant_presets("preaureum_real", product)
        self.assertEqual(context["family"], "niv_engraved_bible")
        self.assertEqual(find_store_variant_preset("preaureum_real", key, context)["variantCount"], 2)
        self.assertIsNone(find_store_variant_preset("preaureum_real", "preaureum_handbag_v1", context))
        for variants in (rows[:-1], rows[::-1], rows + rows):
            self.assertEqual(store_variant_presets("preaureum", {**product, "variants": variants})["presets"], [])
        self.assertEqual(store_variant_presets("preaureum", {}, {"type": "NIV Engraved Bible"})["presets"], [])

    def test_notebook_review_locks_the_synced_matrix_and_never_offers_handbags(self):
        from engine.distributed.draft_audit import store_variant_presets, find_store_variant_preset
        for key, count in (("preaureum_notebook_v1", 2), ("preaureum_notebook_set_v1", 4)):
            rows = [{"options": {"Select Print Side": side, **({"Select Book Set Option": mode} if count == 4 else {})},
                     "metadata": {"profileKey": key}, "price": {"amount": price + extra, "currency": "USD"}}
                    for mode, extra in (("Only", 0), ("Set", 16))[:count // 2]
                    for side, price in (("One", 25.99), ("Double", 29.94))]
            product = {"profileKey": key, "productType": "Notebook", "optionOrder": list(rows[0]["options"]), "variants": rows}
            context = store_variant_presets("preaureum_real", product)
            self.assertEqual(context["family"], "notebook")
            self.assertEqual(find_store_variant_preset("preaureum_real", key, context)["variantCount"], count)
            self.assertIsNone(find_store_variant_preset("preaureum_real", "preaureum_handbag_v1", context))
            self.assertEqual(store_variant_presets("preaureum", {**product, "variants": rows[:-1]})["presets"], [])
        self.assertEqual(store_variant_presets("preaureum", {}, {"type": "Notebook"})["presets"], [])

    def test_legacy_gallery_never_submits_untested_prices_or_rebuilds_a_missing_source(self):
        from engine.distributed.coordinator_store import _prepare_preaureum_gallery
        raw = {"media": [{"url": "https://example.test/image.jpg"}], "variants": [{"price": 68.90}],
               "preset": "preaureum_handbag_wallet_v1", "customization": {"textInputs": [{"id": "name"}]}}
        self.assertTrue(_prepare_preaureum_gallery(raw)["syncBlockers"])
        verified = _prepare_preaureum_gallery({**raw, "customizationAuditSource": raw["customization"]})
        self.assertTrue(verified["handbagWalletOption"])
        self.assertEqual(verified["variants"], [])
        self.assertEqual(_prepare_preaureum_gallery(verified), verified)
        self.assertIsNotNone(raw["preset"])
