from copy import deepcopy
import unittest
from unittest.mock import patch

from engine.crawler_core import AmazonCrawler, CrawlSettings


def variant(asin, size, design="Art", colors=("Red", "Blue")):
    def choice(label, amount=0):
        return {"id": asin + label, "label": label, "price": {"amount": amount}, "isAvailable": True}

    def group(label, options):
        return {"id": asin + label, "label": label, "options": options, "defaultOptionId": options[0]["id"]}

    form = {
        "source": {"asin": asin}, "fingerprint": asin,
        "imageInputs": [{"id": asin+"photo", "label": "Photo 1", "required": True, "placementId": asin+"box"}],
        "textInputs": [{"id": asin+"name", "label": "Name", "required": True, "maxLength": 12, "ancestors": [asin+"panel"]}],
        "placements": [{"id": asin+"box", "surfaceId": asin+"surface", "position": {"x": 10, "y": 25},
                        "dimension": {"height": 80, "width": 90}}],
        "surfaces": [{"id": asin+"surface", "previewSize": 400, "baseImage": {"url": "https://example.invalid/"+asin}}],
        "optionGroups": [group("Color", [choice(c) for c in colors]), group("Style", [choice("Name"), choice("None")])],
        "pricing": {"paidOptionGroups": [group("Image Beautification Options", [choice("Raw Image"), choice("Advanced", 4)])]},
        "componentTypes": {asin + k: "ContainerComponent" for k in ("photo", "name", "panel", "root", "Style", "Color", "Image Beautification Options")},
        "componentParent": {asin+"name": asin+"panel", asin+"panel": asin+"root"},
        "conditionalRules": [{"ownerComponentId": asin+"root", "dependentId": asin+"panel",
                              "matcher": {"matcherType": "ChoiceMatcher", "componentIdentifier": asin+"Style",
                                          "choiceIds": [asin+"Name"]}}],
    }
    return {"asin": asin, "options": {"Color": design, "Size": size}, "price": {"amount": 20},
            "customizationRaw": form, "customizationComplete": True, "warnings": []}


class ProfileFormTest(unittest.TestCase):
    def setUp(self):
        self.first = variant("B000000001", "S", colors=("Blue", "Red"))
        self.second = variant("B000000002", "M", colors=("Yellow", "Red", "Blue"))
        self.form = self.second["customizationRaw"]
        self.crawler = object.__new__(AmazonCrawler)
        self.crawler.settings = CrawlSettings.from_api({"profileSlug": "jeminise", "applyJeminisePreset": True,
                                                       "useProductProfiles": True})

    def products(self, *variants, requested=None):
        family = {"parentAsin": "B000000000", "sourceTitle": "Photo Blanket", "sourceVariants": list(variants),
                  "variantMatrix": {"complete": True}, "diagnostics": {}}
        with patch("engine.crawler_core.normalize_customization", side_effect=lambda raw: (deepcopy(raw), [])):
            return self.crawler._products_from_family(family, split_attribute_override="Color", requested_asin=requested)

    def test_one_consistent_form_uses_requested_asin_and_shared_colors(self):
        self.form["placements"][0]["position"]["x"] += 4
        product, = self.products(self.first, self.second, requested=self.second["asin"])
        self.assertEqual([], self.crawler._product_publish_blockers(product))
        form = product["customization"]
        self.assertEqual(product["asin"], self.second["asin"])
        self.assertEqual(form["source"], self.form["source"])
        self.assertEqual(form["conditionalRules"], self.form["conditionalRules"])
        self.assertEqual(form["placements"], self.form["placements"])
        self.assertEqual(form, product["customizationAuditSource"])
        colors, style = form["optionGroups"]
        self.assertEqual(["Red", "Blue"], [option["label"] for option in colors["options"]])
        self.assertEqual(colors["defaultOptionId"], colors["options"][0]["id"])
        self.assertEqual(style, self.form["optionGroups"][1])
        self.assertNotIn("Beautification", str(form))
        self.assertEqual(3, len(self.form["optionGroups"][0]["options"]))
        self.assertEqual("pending_ai", product["productProfileResolution"])

    def test_drops_only_unused_color_assets_and_keeps_shared_preview(self):
        yellow, red, blue = self.form["optionGroups"][0]["options"]
        discarded = {"url": "https://example.invalid/yellow"}
        shared = {"url": "https://example.invalid/preview"}
        yellow.update(overlayImage=discarded, thumbnailImage=shared)
        red.update(overlayImage=shared)
        blue.update(isAvailable=False)
        self.form["assets"] = [discarded, shared]
        product, = self.products(self.first, self.second, requested=self.second["asin"])
        form = product["customization"]
        self.assertEqual([red], form["optionGroups"][0]["options"])
        self.assertEqual([shared], form["assets"])

    def test_incomplete_form_or_non_size_axis_is_not_collapsed(self):
        for fields in ({"customizationComplete": False}, {"customizationNeedsReview": True},
                       {"customizationRaw": None}, {"options": {"Color": "Art", "Size": "S"}},
                       {"options": {"Color": "Art", "Size": "M", "Type": "Premium"}}):
            with self.subTest(fields=fields):
                product, = self.products(self.first, {**self.second, **fields})
                self.assertIn("customization_incomplete", self.crawler._product_publish_blockers(product))

    def test_fallback_is_stable_and_removes_only_free_raw_service(self):
        for pair in [(self.first, self.second), (self.second, self.first), (self.first,)]:
            product, = self.products(*pair)
            self.assertEqual(self.first["asin"], product["asin"])
            self.assertNotIn("Beautification", str(product["customization"]))

    def test_preset_owns_size_and_material_but_keeps_personalization(self):
        self.crawler.settings = CrawlSettings.from_api({"profileSlug": "jeminise", "applyJeminisePreset": True,
                                                       "productType": "Blanket", "useProductProfiles": False})
        for name in ("Size", "Material"):
            self.form["optionGroups"].append({"id": name, "label": name, "options": [{"id": "a", "label": "A"}]})
            self.form["componentTypes"][name] = "OptionChooserComponent"
        product, = self.products(self.second)
        self.assertEqual([], self.crawler._product_publish_blockers(product))
        self.assertEqual(8, len(product["variants"]))
        self.assertEqual(["Color", "Style"], [g["label"] for g in product["customization"]["optionGroups"]])
        self.assertEqual(product["customizationAuditSource"], product["customization"])

    def test_paid_blanket_axes_and_raw_confirmation_keep_custom_text_and_gallery(self):
        paid = self.form["pricing"]["paidOptionGroups"]
        paid[0]["options"][0]["label"] = "Raw Image-I confirm the image is clear"
        for label in ("Size", "Please Select Blanket Material"):
            paid.append({"id": label, "label": label, "options": [
                {"id": label+"a", "label": "Basic", "price": {"amount": 0}},
                {"id": label+"b", "label": "Other", "price": {"amount": 4}},
            ]})
            self.form["componentTypes"][label] = "OptionChooserComponent"
        self.form["optionGroups"][1]["options"][0]["label"] = "Custom Text"
        self.form["controlOrder"] = [{"id": g["id"], "type": "option"} for g in paid + self.form["optionGroups"]]
        product, = self.products(self.second)
        self.assertEqual([], self.crawler._product_publish_blockers(product))
        self.assertEqual("pending_ai", product["productProfileResolution"])
        self.assertEqual([], product["variants"])
        projected = product["customization"]
        self.assertEqual([], projected["pricing"]["paidOptionGroups"])
        self.assertEqual(self.form["controlOrder"][-2:], projected["controlOrder"])
        for key in ("optionGroups", "imageInputs", "textInputs", "conditionalRules", "surfaces", "placements"):
            self.assertEqual(self.form[key], projected[key])
        self.assertEqual(product["customizationAuditSource"], projected)

    def test_unavailable_paid_or_ambiguous_raw_options_stay_blocked(self):
        for change in ({"isAvailable": False}, {"price": {"amount": 5}}, {"label": "Raw Image + Gift Box"}):
            with self.subTest(change=change):
                variant_copy = deepcopy(self.second)
                raw = variant_copy["customizationRaw"]["pricing"]["paidOptionGroups"][0]["options"][0]
                raw["label"] = "Raw Image – I confirm the image is clear."
                raw.update(change)
                product, = self.products(variant_copy)
                self.assertIn("customization_incomplete", self.crawler._product_publish_blockers(product))

    def test_paid_axis_cannot_control_a_personalization_field(self):
        self.form["pricing"]["paidOptionGroups"].append({
            "id": "size", "label": "Select Blanket Size",
            "options": [{"id": "XL", "label": "XL", "price": {"amount": 3}}],
        })
        self.form["componentTypes"]["size"] = "OptionChooserComponent"
        self.form["conditionalRules"][0]["matcher"].update(componentIdentifier="size", choiceIds=["XL"])
        product, = self.products(self.second)
        self.assertIn("customization_incomplete", self.crawler._product_publish_blockers(product))

    def test_general_profile_still_uses_individual_size_forms(self):
        self.crawler.settings = CrawlSettings()
        product, = self.products(self.first, self.second)
        self.assertEqual(set(product["customizationByAsin"]), {self.first["asin"], self.second["asin"]})

    def test_unrelated_single_photo_form_is_unchanged(self):
        self.form["pricing"]["paidOptionGroups"][0]["label"] = "Gift wrap"
        product, = self.products(self.second)
        self.assertEqual([], self.crawler._product_publish_blockers(product))
        self.assertEqual(product["customization"], self.form)

    def test_unsafe_group_does_not_block_sibling(self):
        other = variant("B000000003", "M", "Flowers")
        for change in [
            lambda f: f.update(imageInputs=[]),
            lambda f: f["source"].update(asin="B000000009"),
            lambda f: f["textInputs"][0].update(maxLength=70),
            lambda f: f["placements"][0]["position"].update(x=175),
            lambda f: f["conditionalRules"][0]["matcher"].update(choiceIds=["B000000002None"]),
            lambda f: f["conditionalRules"][0]["matcher"].update(choiceIds=["missing"]),
            lambda f: f["conditionalRules"][0].update(dependentId="missing"),
            lambda f: f["imageInputs"][0].update(placementId="missing"),
            lambda f: f["componentParent"].update({"B000000002panel": "missing"}),
            lambda f: f["componentParent"].update({"B000000002panel": "B000000002name"}),
            lambda f: f["conditionalRules"][0].update(ownerComponentId="B000000002photo"),
            lambda f: f["optionGroups"][0].update(options=f["optionGroups"][0]["options"][:1]),
            lambda f: f["pricing"]["paidOptionGroups"][0]["options"][0]["price"].update(amount=3),
            lambda f: f["pricing"]["paidOptionGroups"][0].update(label="Gift Packaging"),
        ]:
            with self.subTest(change=change):
                bad = deepcopy(self.second)
                change(bad["customizationRaw"])
                held, ready = self.products(self.first, bad, other)
                self.assertIn("customization_incomplete", self.crawler._product_publish_blockers(held))
                self.assertEqual([], self.crawler._product_publish_blockers(ready))
