from copy import deepcopy
from decimal import Decimal
from unittest import TestCase

from engine.customization_converter import expand_paid_variants, money
from engine.customizer_repair import repair_handbag_customizer


def handbag_review_fixture():
    def option(choice_id, label, amount):
        return {"id": choice_id, "label": label, "price": money(amount), "isAvailable": True}

    groups = [
        {"id": "wrong", "label": "Choose Product Option", "defaultOptionId": "blank", "required": True, "options": [
            option("blank", "Blank Socks - No Design", 0), option("design", "Socks with Custom Design", 22.95),
        ]},
        {"id": "size", "label": "Leather Bag Size", "defaultOptionId": "medium", "required": True, "options": [
            option("medium", "Medium", 0), option("large", "Large", 19),
        ]},
        {"id": "wallet", "label": "Add a matching Leather Wallet?", "defaultOptionId": "no", "required": True, "options": [
            option("no", "No", 0), option("yes", "Yes", 25),
        ]},
    ]
    graph = {
        "schemaVersion": 1, "source": {"asin": "B0EXAMPLE1"}, "product": {},
        "textInputs": [{"id": "name", "type": "TextInputComponent", "label": "Enter Name", "required": False,
                        "ancestors": ["panel", "name-wrap"]}],
        "optionGroups": [], "fontGroups": [], "colorGroups": [], "imageInputs": [],
        "surfaces": [], "placements": [], "assets": [], "regexChoices": {},
        "pricing": {"mode": "product_variants", "currencyCode": "USD", "paidOptionGroups": groups},
        "componentTypes": {
            **{group["id"]: "OptionChooserComponent" for group in groups},
            "name": "TextInputComponent", "panel": "FlatContainerComponent",
            "name-wrap": "FlatRatePriceDeltaContainerComponent",
        },
        "componentParent": {"wrong": "panel", "size": "panel", "wallet": "panel", "name-wrap": "panel",
                            "name": "name-wrap"},
        "controlOrder": [{"id": "name", "type": "text"}],
        "conditionalRules": [
            {"ownerComponentId": "panel", "dependentId": dependent, "matcher": {
                "matcherType": "ChoiceMatcher", "componentIdentifier": "wrong", "choiceIds": ["design"],
            }} for dependent in ("name-wrap", "size", "wallet")
        ],
    }
    base = {"id": "bag", "sku": "B0EXAMPLE1", "sourceAsin": "B0EXAMPLE1",
            "options": {}, "price": money(24.95), "metadata": {"priceInference": {"isInferred": False}}}
    product = {"sourceKey": "amazon:B0EXAMPLE1:base", "customization": None, "customizerAuditStatus": "error",
               "title": "Saved SEO title", "descriptionHtml": "<p>Saved copy.</p>",
               "variants": expand_paid_variants([base], graph)}
    seo_job = {
        "status": "REVIEW_READY",
        "input": {"images": [{"id": "main"}]},
        "execution": {"source": "amazon", "originalSnapshot": {
            "sourceKey": product["sourceKey"], "customization": graph, "customizationAuditSource": deepcopy(graph),
            "sourceVariants": [{"asin": "B0EXAMPLE1", "price": money(24.95), "priceInference": {"isInferred": False}}],
        }},
        "checkpoints": {
            "analysis": {"physicalProductIdentity": "Leather handbag"},
            "submission": {"customizerAudit": {"action": "mark_error", "hasVisibleCustomizationEvidence": True,
                                               "imageEvidence": [{"imageId": "main"}]}},
        },
    }
    return product, seo_job


class HandbagCustomizerRepairTests(TestCase):
    def test_restores_name_with_the_design_surcharge_and_retained_size_and_wallet_prices(self):
        product, job = handbag_review_fixture()
        original = deepcopy(product)
        repaired, blocker = repair_handbag_customizer(product, job)
        self.assertIsNone(blocker)
        self.assertEqual(product, original)
        self.assertEqual(repaired["title"], original["title"])
        self.assertEqual(repaired["descriptionHtml"], original["descriptionHtml"])
        self.assertEqual(repaired["customizerAuditStatus"], "verified_custom")
        graph = repaired["customization"]
        self.assertEqual(graph["textInputs"][0]["label"], "Enter Name")
        self.assertNotIn("wrong", graph["componentTypes"])
        self.assertEqual(graph["conditionalRules"], [])
        self.assertEqual([group["id"] for group in graph["pricing"]["paidOptionGroups"]], ["size", "wallet"])
        self.assertEqual([variant["price"]["amount"] for variant in repaired["variants"]], [47.90, 72.90, 66.90, 91.90])
        first_variant = repaired["variants"][0]
        self.assertEqual(first_variant["surcharge"]["amount"], 22.95)
        self.assertEqual(Decimal(str(first_variant["price"]["amount"])) + Decimal("6.95"), Decimal("54.85"))
        self.assertTrue(all("Choose Product Option" not in variant["options"] for variant in repaired["variants"]))

    def test_keeps_review_blocked_if_the_design_branch_price_is_unverified_or_missing(self):
        product, job = handbag_review_fixture()
        product["variants"][-1]["price"] = money(25)
        self.assertEqual(repair_handbag_customizer(product, job), (None, "VARIANT_PRICE_UNVERIFIED"))
        product, job = handbag_review_fixture()
        product["variants"].pop()
        self.assertEqual(repair_handbag_customizer(product, job), (None, "VARIANT_PRICE_UNVERIFIED"))

    def test_keeps_review_blocked_if_the_design_does_not_unlock_all_controls(self):
        product, job = handbag_review_fixture()
        snapshot = job["execution"]["originalSnapshot"]
        for key in ("customization", "customizationAuditSource"):
            snapshot[key]["conditionalRules"][0]["matcher"]["choiceIds"] = ["blank"]
        self.assertEqual(repair_handbag_customizer(product, job), (None, "SOURCE_CONTROLS_UNVERIFIED"))

    def test_secondary_image_and_unrelated_product_do_not_authorize_repair(self):
        product, job = handbag_review_fixture()
        job["checkpoints"]["submission"]["customizerAudit"]["imageEvidence"][0]["imageId"] = "other"
        self.assertEqual(repair_handbag_customizer(product, job), (None, "MAIN_IMAGE_UNVERIFIED"))
        job["checkpoints"]["analysis"]["physicalProductIdentity"] = "Socks"
        self.assertEqual(repair_handbag_customizer(product, job), (None, None))
