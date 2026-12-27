from __future__ import annotations

import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from engine.crawler_core import AmazonCrawler, CrawlSettings
from engine.customization_converter import (
    expand_paid_variants, money, normalize_customization, prepare_cover_form, remove_chillgen_variant_option_choosers,
    remove_option_choosers, remove_preaureum_variant_option_choosers, scoped_seller_components,
)
from engine.tests.test_core import cache_family, source_variant


def option(identifier, label, amount):
    return {"identifier": identifier, "label": label, "additionalCost": {"amount": amount}}


def chooser(identifier, label, choices):
    return {"type": "OptionChooserComponent", "identifier": identifier, "label": label,
            "isRequired": True, "defaultOptionIdentifier": choices[0]["identifier"], "options": choices}


def rule(target, source, *choices):
    return {"dependentId": target, "matcher": {"matcherType": "ChoiceMatcher",
            "componentIdentifier": source, "choiceIds": list(choices)}}


def seller_form(fee=19.99):
    children = [
        chooser("style", "Style", [option("blank", "Blank Runner Rug - No Design", 0),
                                    option("full", "Full Design Runner Rug - Customize Yours", fee)]),
        chooser("confirm", "Confirm blank", [option("yes", "Keep it blank", 0)]),
        chooser("blank-size", "Choose Size", [option("blank-s", "Small", 30.99)]),
        chooser("size", "Choose Size", [option("s", "Small", 2.99),
                                         option("m", "Medium", 12.99), option("l", "Large", 32.99)]),
        chooser("count", "Number Of Members", [option(f"n{i}", str(i), 0 if i == 1 else 0.99)
                                                for i in range(1, 16)]),
        chooser("title", "Choose The Title", [option("grandma", "Grandma", 0), option("custom", "Custom Title", 0.99)]),
        {"type": "ContainerComponent", "identifier": "title-box", "children": [
            {"type": "TextInputComponent", "identifier": "title-text", "label": "Title"}]},
    ]
    rules = [rule("confirm", "style", "blank"), rule("blank-size", "confirm", "yes"),
             *(rule(group, "style", "full") for group in ("size", "count", "title")),
             rule("title-box", "title", "custom")]
    for index in range(1, 16):
        children.append({"type": "TextInputComponent", "identifier": f"name{index}", "label": f"Name {index}"})
        rules.append(rule(f"name{index}", "count", *(f"n{i}" for i in range(index, 16))))
    return {"sellerConfigComponents": {"type": "FlatContainerComponent", "identifier": "page",
                                       "children": children, "conditionalDisplayRules": rules}}


def base(asin="B012345678"):
    return {"id": asin, "sku": asin, "sourceAsin": asin, "price": money(9.99), "options": {}}


class DesignChoiceTests(unittest.TestCase):
    def test_paid_color_stays_in_the_form_with_images_order_and_rules_across_profiles(self):
        shades = [option("random", "RANDOM", 0), option("black", "Black (+$0.99)", 0.99),
                  option("white", "White", 0.99), {**option("sold", "Sold out", 1), "isAvailable": False}]
        shades[1]["thumbnailImage"] = {"imageUrl": "https://example.com/black.jpg"}
        for label in ("Choose Color", "SELECT YOUR COLOUR", "Journal Color", "Design Color", "Notebook Colour",
                      "Leather Color", "Choose Strap Color", "Font Colors"):
            with self.subTest(label=label):
                color = {**chooser("shade", label, shades), "defaultOptionIdentifier": "black"}
                raw = {"sellerConfigComponents": {"type": "ContainerComponent", "identifier": "panel",
                       "children": [color, {"type": "TextInputComponent", "identifier": "name", "label": "Name"}],
                       "conditionalDisplayRules": [rule("name", "shade", "black")]}}
                before = deepcopy(raw)
                form, warnings = normalize_customization(raw)
                self.assertEqual(raw, before)
                self.assertFalse(warnings)
                self.assertEqual(expand_paid_variants([base()], form), [base()])
                cover, issue = prepare_cover_form(form)
                self.assertIsNone(issue)
                for projected in (form, cover, remove_preaureum_variant_option_choosers(form),
                                  remove_chillgen_variant_option_choosers(form), remove_option_choosers(form)):
                    group, = projected["optionGroups"]
                    self.assertEqual(group["defaultOptionId"], "black")
                    self.assertEqual([c["label"] for c in group["options"]], ["RANDOM", "Black", "White"])
                    self.assertEqual([c["price"] for c in group["options"]], [money(0)] * 3)
                    self.assertEqual(group["options"][1]["thumbnailImage"]["url"], "https://example.com/black.jpg")
                    self.assertEqual(projected["controlOrder"], [{"type": "option", "id": "shade"},
                                                                 {"type": "text", "id": "name"}])
                    self.assertEqual(projected["conditionalRules"][0]["matcher"]["choiceIds"], ["black"])

    def test_design_and_other_paid_choices_still_change_price_but_optional_colors_do_not(self):
        color = {**chooser("color", "Cover Color", [option("red", "Red", 1), option("blue", "Blue", 2)]),
                 "isRequired": False}
        for label in ("Size & Color", "Book Set", "Gold foil", "Full Color Print", "Coloring book"):
            with self.subTest(label=label):
                raw = {"sellerConfigComponents": [
                    chooser("style", "Style", [option("blank", "Blank - No Design", 0),
                                               option("full", "Full Design", 10)]),
                    color, chooser("add", label, [option("no", "No", 0), option("yes", "Yes", 3)])]}
                form, _ = normalize_customization(raw)
                self.assertEqual([g["id"] for g in form["pricing"]["paidOptionGroups"]], ["add"])
                self.assertEqual([o["id"] for o in form["optionGroups"][0]["options"]], ["red", "blue"])
                variants = expand_paid_variants([base()], form)
                self.assertEqual([v["price"]["amount"] for v in variants], [19.99, 22.99])

    def test_runner_projects_designed_branch_before_price_matrix_and_keeps_nested_conditions(self):
        raw = seller_form()
        original = deepcopy(raw)
        form, warnings = normalize_customization(raw)
        self.assertEqual(warnings, [])
        self.assertEqual(raw, original)
        removed = {"style", "confirm", "blank-size"}
        self.assertFalse(removed.intersection(form["componentTypes"]))
        self.assertEqual([g["id"] for g in form["pricing"]["paidOptionGroups"]], ["size", "count", "title"])
        self.assertEqual(len(form["textInputs"]), 16)
        self.assertEqual(form["componentParent"]["title-text"], "title-box")
        self.assertEqual({r["dependentId"] for r in form["conditionalRules"]
                          if "n3" in r["matcher"]["choiceIds"]}, {"name1", "name2", "name3"})
        self.assertTrue(any(r["dependentId"] == "title-box" and r["matcher"]["choiceIds"] == ["custom"]
                            for r in form["conditionalRules"]))
        self.assertFalse(removed.intersection(c["identifier"] for c in scoped_seller_components(raw)["children"]))
        variants = expand_paid_variants([base()], form)
        self.assertEqual(len(variants), 90)
        default = [v for v in variants if v["options"]["Number Of Members"] == "1"
                   and v["options"]["Choose The Title"] == "Grandma"]
        self.assertEqual([v["price"]["amount"] for v in default], [32.97, 42.97, 62.97])
        self.assertEqual([v["surcharge"]["amount"] for v in default], [22.98, 32.98, 52.98])
        self.assertEqual(variants, expand_paid_variants([base()], normalize_customization(raw)[0]))

    def test_multiple_designs_expand_only_their_own_active_priced_options(self):
        raw = seller_form()
        page = raw["sellerConfigComponents"]
        page["children"] = page["children"][:1] + [
            chooser("front-size", "Size", [option("f", "Small", 1)]),
            chooser("both-size", "Size", [option("b", "Large", 3)])]
        page["children"][0]["options"].append(option("both", "Double-sided printed design", 24.99))
        page["conditionalDisplayRules"] = [rule("front-size", "style", "full"), rule("both-size", "style", "both")]
        form, _ = normalize_customization(raw)
        variants = expand_paid_variants([base()], form)
        self.assertEqual([(v["options"]["Size"], v["price"]["amount"]) for v in variants],
                         [("Small", 30.98), ("Large", 37.98)])
        self.assertTrue(all("Style" in v["options"] for v in variants))
        with TemporaryDirectory() as directory:
            family = cache_family()
            family["sourceVariants"][0].update(customizationRaw=raw, price=money(9.99))
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings.from_api({}))
            product, = crawler._products_from_family(family)
            self.assertEqual(crawler._product_publish_blockers(product), [])

    def test_only_fixed_fee_applies_once_to_each_source_offer(self):
        forms = {}
        for asin, fee in (("B012345678", 5), ("B012345679", 12)):
            raw = seller_form(fee)
            page = raw["sellerConfigComponents"]
            page["children"] = [page["children"][0], {"type": "TextInputComponent", "identifier": "name"}]
            page["conditionalDisplayRules"] = [rule("name", "style", "full")]
            forms[asin] = normalize_customization(raw)[0]
        bases = [dict(base(asin), options={"Size": size}) for asin, size in zip(forms, ["Small", "Large"])]
        variants = expand_paid_variants(bases, forms["B012345678"], customization_by_asin=forms)
        self.assertEqual([v["price"]["amount"] for v in variants], [14.99, 21.99])
        self.assertEqual([v["options"] for v in variants], [v["options"] for v in bases])

    def test_no_fallback_to_blank_price_if_selected_cost_unknown_or_matrix_too_large(self):
        for raw, limit in [(seller_form("TBD"), 100), (seller_form(), 89)]:
            with self.subTest(limit=limit), TemporaryDirectory() as directory:
                settings = CrawlSettings.from_api({"profileSlug": "default", "maxMatrixVariants": limit})
                crawler = AmazonCrawler(root=Path(directory), settings=settings)
                family = cache_family()
                family["sourceVariants"][0].update(customizationRaw=raw, price=money(9.99))
                product, = crawler._products_from_family(family)
                self.assertTrue(product.get("syncBlockers"))
                self.assertEqual(product["variants"], [])

    def test_unrelated_options_remain_available_and_unpriced(self):
        raw = {"sellerConfigComponents": chooser("color", "Blanket color", [
            option("linen", "Blank canvas", 0), option("red", "Christmas red", 0)])}
        form, _ = normalize_customization(raw)
        self.assertEqual(len(form["optionGroups"][0]["options"]), 2)
        self.assertEqual(expand_paid_variants([base()], form), [base()])

    def test_conditions_for_same_target_are_alternatives_and_ancestors_still_apply(self):
        raw = seller_form()
        page = raw["sellerConfigComponents"]
        page["conditionalDisplayRules"].extend([rule("size", "style", "blank"), rule("name3", "style", "blank")])
        form, _ = normalize_customization(raw)
        self.assertIn("size", form["componentTypes"])
        self.assertIn("name3", form["componentTypes"])
        self.assertEqual(len(expand_paid_variants([base()], form)), 90)
        name_rules = [r for r in form["conditionalRules"] if r["dependentId"] == "name3"]
        self.assertEqual([r["matcher"]["componentIdentifier"] for r in name_rules], ["count"])

    def test_unverified_price_in_active_branch_blocks_only_that_offer(self):
        raw = seller_form()
        raw["sellerConfigComponents"]["children"][3]["options"][0]["additionalCost"] = {"amount": "TBD"}
        form, _ = normalize_customization(raw)
        messages = []
        self.assertEqual(expand_paid_variants([base()], form, sync_blockers=messages), [])
        self.assertIn("Small", messages[0])

    def test_older_cached_offer_without_seller_evidence_cannot_sync_at_blank_price(self):
        legacy = {"pricing": {"paidOptionGroups": [{"id": "style", "label": "Style", "options": [
            {"id": "none", "label": "Blank - No Design", "price": money(0)},
            {"id": "full", "label": "Full Design", "price": money(19.99)}]}]}}
        with TemporaryDirectory() as directory:
            family = cache_family()
            family["sourceVariants"][0].update(customization=legacy, price=money(9.99))
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings.from_api({}))
            product, = crawler._products_from_family(family)
            self.assertTrue(product.get("syncBlockers"))
            self.assertEqual(product["variants"], [])

    def test_explicit_zero_is_a_valid_price_but_an_inferred_offer_is_not(self):
        form, _ = normalize_customization(seller_form(0))
        self.assertEqual(expand_paid_variants([base()], form)[0]["price"]["amount"], 12.98)
        inferred = dict(base(), metadata={"priceInference": {"isInferred": True}})
        reasons = []
        self.assertEqual(expand_paid_variants([inferred], form, sync_blockers=reasons), [])
        self.assertTrue(reasons)

    def test_controls_stored_inside_the_selected_design_are_not_lost(self):
        raw = seller_form()
        style = raw["sellerConfigComponents"]["children"][0]
        style["options"][0]["children"] = [{"type": "TextInputComponent", "identifier": "blank-note"}]
        style["options"][1]["children"] = [{"type": "TextInputComponent", "identifier": "design-name"}]
        raw["sellerConfigComponents"]["children"] = [style]
        raw["sellerConfigComponents"]["conditionalDisplayRules"] = []
        form, _ = normalize_customization(raw)
        self.assertEqual([field["id"] for field in form["textInputs"]], ["design-name"])
        self.assertEqual(form["optionGroups"], [])
        self.assertEqual(expand_paid_variants([base()], form)[0]["price"]["amount"], 29.98)

    def test_design_form_applies_with_store_preset_and_to_healthy_siblings(self):
        with TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings.from_api({
                "profileSlug": "jeminise", "applyJeminisePreset": True}))
            family = cache_family()
            family["sourceVariants"] = [source_variant("B012345678", "Ocean", "Twin"),
                                        source_variant("B012345679", "Forest", "Twin")]
            for variant, fee in zip(family["sourceVariants"], (19.99, "TBD")):
                variant.update(customizationRaw=seller_form(fee), price=money(9.99))
            good, uncertain = crawler._products_from_family(family, split_attribute_override="Design")
            self.assertFalse(good.get("syncBlockers"))
            self.assertEqual(len(good["variants"]), 90)
            self.assertEqual(good["variants"][0]["price"]["amount"], 32.97)
            self.assertTrue(uncertain.get("syncBlockers"))
            self.assertEqual(uncertain["variants"], [])
