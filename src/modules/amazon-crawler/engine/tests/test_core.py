from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
import urllib.request
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from engine.cache import CACHE_SCHEMA_VERSION, RawFamilyCache
from engine.amazon_customization_entry import RenderedCustomizationEntry
from engine.crawler_core import AmazonCrawler, CrawlFetchError, CrawlSettings, HttpFetcher, NormalizedInput, classify_crawl_failure, effective_product_threads, normalize_amazon_input, parse_product_html
from engine.customization_converter import apply_preaurem_size_profile, expand_paid_variants, money, normalize_customization, remove_option_choosers
from engine.proxy_profiles import ProxyAssignment
from engine.variant_presets import (
    BEDDING_PRESET_ID,
    BLANKET_PRESET_ID,
    PRESET_ID,
    build_jeminise_blanket_variants,
    build_jeminise_preset_variants,
    build_jeminise_variants,
)


PRODUCT_HTML = """
<!doctype html><html><body>
<input id="ASIN" value="B012345678">
<h1 id="productTitle">  Original   Amazon Title </h1>
<a id="bylineInfo">Test Brand</a><div id="availability"><span>In Stock</span></div>
<div id="corePrice_feature_div"><span class="a-offscreen">$19.99</span></div>
<div class="basisPrice"><span class="a-offscreen">$24.99</span></div>
<div id="feature-bullets"><li><span> First bullet </span></li></div>
<img id="landingImage" src="https://m.media-amazon.com/images/I/product.jpg">
<script>
var variationDisplayLabels = {"design_name":"Design","size_name":"Size"};
var variationValues = {"design_name":["Ocean","Forest"],"size_name":["Twin","Queen"]};
var dimensionValuesDisplayData = {"B012345678":["Ocean","Twin"],"B012345679":["Ocean","Queen"],"B012345680":["Forest","Twin"]};
var dimensionToAsinMap = {"1_1":"B012345681"};
</script>
<script type="application/json">{"surfaces":[{"id":"front"}],"components":[{"componentType":"TextInputComponent","id":"name","label":"Name"},{"componentType":"OptionChooserComponent","id":"finish","label":"Finish","required":false,"options":[{"id":"plain","label":"Plain","price":0},{"id":"gold","label":"Gold","price":"+$5.00"}]}]}</script>
</body></html>
"""

SPARSE_VARIATION_HTML = """
<input id="ASIN" value="B012345678">
<h1 id="productTitle">Rug</h1>
<div id="corePrice_feature_div"><span class="a-offscreen">$19.99</span></div>
<script>
var twister = {
    "parentAsin":"B0PARENT00",
    "variationDisplayLabels":{"size_name":"Size","color_name":"Color"},
    "variationValues":{"size_name":["3 x 5 ft","5 x 7 ft"],"color_name":["Ocean","Forest"]},
    "dimensions":["color_name","size_name"],
    "dimensionValuesDisplayData":{"B012345678":["Ocean","3 x 5 ft"],"B012345680":["Forest","5 x 7 ft"]},
    "dimensionToAsinMap":{"0_0":"B012345678","0_1":"B012345679","1_1":"B012345680"}
};
</script>
"""

DIRECT_GALLERY_HTML = r'''<html><body>
<input id="ASIN" value="B012345678"><h1 id="productTitle">Gallery product</h1>
<script>
var imageBlock = {"colorImages":{"initial":[
  {"hiRes":"https://m.media-amazon.com/images/I/MAINIMAGE01._SL1500_.jpg","large":"https://m.media-amazon.com/images/I/MAINIMAGE01._SL1000_.jpg","mainUrl":"https://m.media-amazon.com/images/I/MAINIMAGE01._SL500_.jpg"},
  {"large":"https://m.media-amazon.com/images/I/GALLERYIMG2._SL1000_.jpg"},
  {"thumb":"https://m.media-amazon.com/images/I/VIDEOICON01._SS40_PKplay-button-mb-image-grid-small_.png","isVideo":true},
  {"hiRes":"https://m.media-amazon.com/images/I/MAINIMAGE01._SL1500_.jpg"}
]}};
</script></body></html>'''

PARSE_JSON_GALLERY_HTML = r'''<html><body>
<input id="ASIN" value="B012345678"><h1 id="productTitle">Encoded gallery</h1>
<script>
var data = {"colorImages":{"initial":A.$.parseJSON('[{"hiRes":"https:\/\/m.media-amazon.com\/images\/I\/PARSEJSON01._SL1500_.jpg"},{"mainUrl":"https:\/\/m.media-amazon.com\/images\/I\/PARSEJSON02._SL500_.jpg"}]')}};
</script></body></html>'''

CUSTOMIZABLE_ENTRY_HTML = """
<html><body><input id="ASIN" value="B012345678"><h1 id="productTitle">Custom product</h1>
<script type="a-state" data-a-state='{"key":"gc:productInfo"}'>
{"customizationFormLink":"/customize/B012345678"}
</script></body></html>
"""

MISSING_CUSTOMIZATION_PAYLOAD_HTML = """
<html><body><input id="ASIN" value="B012345678"><h1 id="productTitle">Custom product</h1>
<button id="customizeNow">Customize Now</button></body></html>
"""


class FakeBrowser:
    def __init__(self, html: str) -> None:
        self.html = html
        self.calls: list[str] = []

    def fetch(self, url: str, *, cancel_event: threading.Event | None = None) -> str:
        self.calls.append(url)
        return self.html

    def close(self) -> None:
        pass


class CustomizationAwareBrowser(FakeBrowser):
    def __init__(self, entry_html_by_asin: dict[str, str], form_html: str) -> None:
        super().__init__(form_html)
        self.entry_html_by_asin = entry_html_by_asin
        self.entry_calls: list[str] = []
        self.form_calls: list[str] = []

    def fetch_customization_entry(self, url: str, *, cancel_event: threading.Event | None = None) -> str:
        self.entry_calls.append(url)
        asin = url.rstrip("/").rsplit("/", 1)[-1]
        return self.entry_html_by_asin[asin]

    def fetch_customization_form(self, url: str, *, cancel_event: threading.Event | None = None) -> str:
        self.form_calls.append(url)
        return self.html


class FailingFetcher:
    def fetch(self, url: str) -> tuple[str, int]:
        raise RuntimeError("Amazon returned CAPTCHA or a location interstitial.")


class StaticFetcher:
    def __init__(self, html: str) -> None:
        self.html = html
        self.calls: list[str] = []

    def fetch(self, url: str) -> tuple[str, int]:
        self.calls.append(url)
        return self.html, 1


class FakeHttpResponse:
    status = 200

    def __init__(self, html: str) -> None:
        self.html = html

    def __enter__(self):
        return self

    def __exit__(self, *_args) -> None:
        pass

    def read(self) -> bytes:
        return self.html.encode("utf-8")


class RotatingHttpFetcher(HttpFetcher):
    def __init__(self) -> None:
        super().__init__(
            retries=2,
            assignments=[
                ProxyAssignment(index=0, name="proxy-1", server="http://proxy-1.test:80"),
                ProxyAssignment(index=1, name="proxy-2", server="http://proxy-2.test:80"),
            ],
        )

    def _bootstrap_us_cookie(self, assignment: ProxyAssignment) -> str:
        self._us_profile_applied[assignment.index] = True
        return "i18n-prefs=USD"

    def _opener(self, assignment: ProxyAssignment, cookie_jar=None):
        html = "<form action='/errors/validateCaptcha'>" if assignment.index == 0 else PRODUCT_HTML + (" " * 5_000)

        class Opener:
            def open(self, _request, timeout: int):
                return FakeHttpResponse(html)

        return Opener()


class DirectFirstHttpFetcher(HttpFetcher):
    def __init__(self, *, direct_html: str) -> None:
        super().__init__(
            retries=2,
            assignments=[
                ProxyAssignment(index=0, name="direct"),
                ProxyAssignment(index=1, name="proxy-1", server="http://proxy-1.test:80"),
            ],
        )
        self.direct_html = direct_html
        self.opened_profiles: list[str] = []

    def _bootstrap_us_cookie(self, assignment: ProxyAssignment) -> str:
        self._us_profile_applied[assignment.index] = True
        return "i18n-prefs=USD"

    def _opener(self, assignment: ProxyAssignment, cookie_jar=None):
        self.opened_profiles.append(assignment.name)
        html = self.direct_html if not assignment.is_enabled else PRODUCT_HTML + (" " * 5_000)

        class Opener:
            def open(self, _request, timeout: int):
                return FakeHttpResponse(html)

        return Opener()


class FixtureCrawler(AmazonCrawler):
    def __init__(self, family: dict, **kwargs) -> None:
        super().__init__(**kwargs)
        self.family = family

    def _crawl_family(self, normalized: NormalizedInput) -> dict:
        return self.family


class ParentFamilyCrawler(AmazonCrawler):
    def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
        variants = {
            "B012345678": {"Design": "Ocean"},
            "B012345679": {"Design": "Forest"},
        }
        return ({
            "asin": normalized.asin,
            "parentAsin": "B0PARENT00",
            "url": normalized.canonical_url,
            "title": "Family",
            "description": None,
            "bulletPoints": [],
            "categories": [],
            "productDetails": {},
            "price": {"raw": "$20.00", "amount": 20.0, "currency": "USD"},
            "media": [],
            "dimensions": {"Design": ["Ocean", "Forest"]},
            "asinOptions": variants,
            "customizationRaw": None,
            "customizationWarnings": [],
            "customizationFormUrl": None,
        }, {
            "fetchMode": "http", "attempts": 1, "captchaEncountered": False,
            "locationFallbackUsed": False, "amazonZip": "10001", "usProfileApplied": True,
            "matrixSwept": False, "cacheHit": False,
        })


class PartiallyDetectedCustomizeFamilyCrawler(AmazonCrawler):
    def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
        first_asin = "B012345678"
        second_asin = "B012345679"
        has_customize = normalized.asin == first_asin
        return ({
            "asin": normalized.asin,
            "parentAsin": "B0PARENT00",
            "url": normalized.canonical_url,
            "title": "Custom family",
            "description": None,
            "bulletPoints": [],
            "categories": [],
            "productDetails": {},
            "price": {"raw": "$20.00", "amount": 20.0, "currency": "USD"},
            "media": [],
            "dimensions": {"Design": ["Ocean", "Forest"]},
            "asinOptions": {
                first_asin: {"Design": "Ocean"},
                second_asin: {"Design": "Forest"},
            },
            "customizationRaw": {"state": {"gc:productInfo": {}}} if has_customize else None,
            "customizationWarnings": [],
            "customizationFormUrl": f"https://www.amazon.com/customize/{normalized.asin}" if has_customize else None,
        }, {
            "fetchMode": "playwright", "attempts": 1, "captchaEncountered": False,
            "locationFallbackUsed": False, "amazonZip": "10001", "usProfileApplied": True,
            "matrixSwept": False, "cacheHit": False,
        })


def source_variant(asin: str, design: str, size: str, customization: dict | None = None) -> dict:
    return {
        "asin": asin, "url": f"https://www.amazon.com/dp/{asin}", "options": {"Design": design, "Size": size},
        "price": {"raw": "$20.00", "amount": 20.0, "currency": "USD"},
        "media": [], "customizationRaw": None,
        "customization": customization, "customizationFingerprint": customization.get("fingerprint") if customization else None,
        "priceInference": {"isInferred": False, "sourceAsins": []}, "warnings": [],
    }


def cache_family() -> dict:
    return {
        "parentAsin": "B012345678", "sourceTitle": "Cached product", "canonicalUrl": "https://www.amazon.com/dp/B012345678",
        "variantMatrix": {"complete": True}, "customizationChecked": True, "diagnostics": {},
        "sourceVariants": [source_variant("B012345678", "Ocean", "Twin")],
    }


def cache_partial() -> dict:
    return {"parent": parse_product_html(PRODUCT_HTML, "B012345678", "https://www.amazon.com/dp/B012345678"), "family": cache_family()}


class CoreTests(unittest.TestCase):
    def test_grouped_sizes_compare_the_form_instead_of_the_amazon_offer(self) -> None:
        family = cache_family()
        first = source_variant("B012345678", "Ocean", "Small")
        second = source_variant("B012345679", "Ocean", "Medium")
        for variant in (first, second):
            asin = variant["asin"]
            variant["customizationComplete"] = True
            variant["customizationRaw"] = {
                "asin": asin, "sku": asin, "offerListingId": asin,
                "buybox": {"basePrice": variant["options"]["Size"], "addToCartParams": {"offerListingId": asin}},
                "sellerConfigComponents": {"type": "PageContainerComponent", "identifier": f"page-{asin}", "children": [
                    {"type": "TextInputComponent", "identifier": f"field-{asin}", "label": "Name", "maxLength": 100},
                    {"type": "OptionChooserComponent", "identifier": f"choice-{asin}", "label": "Finish",
                     "options": [{"identifier": "gold", "label": "Gold", "additionalCost": 2}]},
                ]},
                "productImageUrl": "https://img.example.test/bag.jpg",
            }
        other_design = {**source_variant("B012345680", "Forest", "Small"), "customizationComplete": True}
        family["sourceVariants"] = [first, second, other_design]
        with tempfile.TemporaryDirectory() as directory:
            crawler = FixtureCrawler(family, root=Path(directory), settings=CrawlSettings())
            product = crawler._products_from_family(family)[0]
            self.assertEqual(crawler._product_publish_blockers(product), [])
            self.assertNotIn("syncBlockers", product)
            self.assertNotEqual(*[v["customizationFingerprint"] for v in product["sourceVariants"]])
            for difference in ("limit", "price", "image", "rule", "unknown", "missing"):
                with self.subTest(difference=difference):
                    changed = deepcopy(family)
                    variant = changed["sourceVariants"][1]
                    config = variant["customizationRaw"]
                    controls = config["sellerConfigComponents"]["children"]
                    if difference == "limit":
                        controls[0]["maxLength"] = 1000
                    elif difference == "price":
                        controls[1]["options"][0]["additionalCost"] = 3
                    elif difference == "image":
                        config["productImageUrl"] += "?design=other"
                    elif difference == "rule":
                        # Same rule text in both forms, but it points to a field in only one.
                        rule = [{"dependentId": f"field-{first['asin']}"}]
                        for sibling in changed["sourceVariants"][:2]:
                            sibling["customizationRaw"]["sellerConfigComponents"]["children"][1]["conditionalDisplayRules"] = rule
                    elif difference == "unknown":
                        controls[0]["newSellerRestriction"] = {"required": True}
                    else:
                        variant["customizationRaw"] = None
                    report = FixtureCrawler(changed, root=Path(directory), settings=CrawlSettings()).run(
                        job_id="different-forms", sources=[first["asin"]], write_export=False)
                    grouped = report["products"][0]
                    if difference in {"limit", "price", "image", "unknown"}:
                        self.assertEqual(crawler._product_publish_blockers(grouped), [])
                        forms = grouped["customizationByAsin"]
                        self.assertEqual(set(forms), {first["asin"], second["asin"]})
                        form = forms[second["asin"]]
                        self.assertEqual(form["textInputs"][0]["maxLength"], 1000 if difference == "limit" else 100)
                        self.assertEqual(form["product"]["productImageUrl"], config["productImageUrl"])
                        self.assertEqual(form["sellerConfigComponents"], config["sellerConfigComponents"])
                        self.assertNotIn("offerListingId", form)
                        self.assertFalse(grouped.get("syncBlockers"))
                        self.assertEqual(grouped["asin"], grouped["customization"]["source"]["asin"])
                        self.assertEqual(grouped["customization"]["textInputs"][0]["maxLength"], 100)
                        prices = {v["sourceAsin"]: v["price"]["amount"] for v in grouped["variants"]}
                        self.assertEqual(prices, {first["asin"]: 22, second["asin"]: 23 if difference == "price" else 22})
                    else:
                        self.assertIn("customization_incomplete", crawler._product_publish_blockers(grouped))
                        self.assertEqual(report["status"], "partial")
                        self.assertIn("Ocean", report["errors"][0]["message"])
                        self.assertFalse(report["errors"][0]["retryable"])

    def test_only_real_sizes_are_kept_as_variants_of_one_product(self) -> None:
        family = cache_family()
        family["sourceVariants"] = [source_variant("B012345678", "Ocean", "Small"),
                                    source_variant("B012345679", "Ocean", "Large")]
        with tempfile.TemporaryDirectory() as directory:
            products = FixtureCrawler(family, root=Path(directory), settings=CrawlSettings())._products_from_family(family)
        self.assertEqual(len(products), 1)
        self.assertEqual(products[0]["splitContext"]["attribute"], "Design")
        self.assertEqual([v["options"] for v in products[0]["variants"]], [{"Size": "Small"}, {"Size": "Large"}])
        for v in family["sourceVariants"]:
            del v["options"]["Design"]
        with tempfile.TemporaryDirectory() as directory:
            products = FixtureCrawler(family, root=Path(directory), settings=CrawlSettings())._products_from_family(family)
        self.assertEqual(len(products), 1)
        self.assertIsNone(products[0]["splitContext"]["attribute"])

    def test_verified_plain_size_does_not_inherit_the_other_sizes_form_or_surcharge(self) -> None:
        family = cache_family()
        small = source_variant("B012345678", "Ocean", "Small")
        small.update(customizationComplete=True, hasCustomizationSignal=False)
        large = source_variant("B012345679", "Ocean", "Large")
        large.update(customizationComplete=True, customizationRaw={
            "asin": large["asin"], "sellerConfigComponents": {"type": "OptionChooserComponent", "label": "Print",
            "identifier": "print", "options": [{"identifier": "gold", "label": "Gold", "additionalCost": 7}]}})
        family["sourceVariants"] = [small, large]
        with tempfile.TemporaryDirectory() as directory:
            crawler = FixtureCrawler(family, root=Path(directory), settings=CrawlSettings())
            product, = crawler._products_from_family(family)
            self.assertEqual(crawler._product_publish_blockers(product), [])
            self.assertIsNone(product["customizationByAsin"][small["asin"]])
            self.assertEqual([(v["options"], v["price"]["amount"]) for v in product["variants"]],
                             [({"Size": "Small"}, 20), ({"Size": "Large", "Print": "None"}, 20),
                              ({"Size": "Large", "Print": "Gold"}, 27)])
            large["customizationRaw"]["asin"] = small["asin"]
            self.assertIn("customization_incomplete", crawler._product_publish_blockers(crawler._products_from_family(family)[0]))

    def test_paid_custom_size_never_replaces_the_amazon_choice_of_size(self) -> None:
        base = {"id": "base", "sku": "BASE", "sourceAsin": "B012345678", "options": {"Size": "Large"},
                "price": money(20), "metadata": {}}
        form, _ = normalize_customization({"sellerConfigComponents": {
            "type": "OptionChooserComponent", "identifier": "print-size", "label": "Size", "required": True,
            "options": [{"identifier": "wide", "label": "Wide", "additionalCost": 3}]}})
        variant, = expand_paid_variants([base], form, customization_by_asin={base["sourceAsin"]: form})
        self.assertEqual(variant["options"], {"Size": "Large", "Size (Customize)": "Wide"})
        self.assertEqual(variant["price"]["amount"], 23)

    def test_accepts_preaurem_crawl_profile(self) -> None:
        settings = CrawlSettings.from_api({"profileSlug": "preaurem"})

        self.assertEqual(settings.profile_slug, "preaurem")
        self.assertEqual(settings.api_dict()["profileSlug"], "preaurem")

    def test_default_crawl_uses_required_los_angeles_delivery_zip(self) -> None:
        self.assertEqual(CrawlSettings().amazon_zip, "90001")
        self.assertEqual(CrawlSettings.from_api({}).amazon_zip, "90001")
        self.assertEqual(CrawlSettings.from_api({"amazonZip": "10001"}).amazon_zip, "90001")

    def test_http_response_wait_is_interrupted_by_stop_event(self) -> None:
        request_started = threading.Event()
        release_request = threading.Event()
        cancel_event = threading.Event()

        class BlockingResponse:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def read(self) -> bytes:
                request_started.set()
                release_request.wait(timeout=2)
                return b"late response"

        class BlockingOpener:
            def open(self, *_args: object, **_kwargs: object) -> BlockingResponse:
                return BlockingResponse()

        fetcher = HttpFetcher(cancel_event=cancel_event)
        timer = threading.Timer(0.05, cancel_event.set)
        timer.start()
        try:
            with self.assertRaisesRegex(InterruptedError, "cancelled"):
                fetcher._read_response(
                    BlockingOpener(),
                    urllib.request.Request("https://example.test"),
                    timeout=90,
                )
            self.assertTrue(request_started.is_set())
        finally:
            release_request.set()
            timer.cancel()

    def test_default_settings_match_four_proxy_concurrency_profile(self) -> None:
        settings = CrawlSettings.from_api({})

        self.assertEqual(settings.product_threads, 3)
        self.assertEqual(settings.variant_threads, 8)
        self.assertEqual(settings.urllib_threads, 12)
        self.assertEqual(settings.browser_profiles, 4)
        self.assertEqual(settings.browser_tabs, 2)

    def test_product_workers_use_at_least_the_browser_profile_count(self) -> None:
        settings = CrawlSettings(product_threads=3, browser_profiles=4)

        self.assertEqual(effective_product_threads(10, settings), 4)
        self.assertEqual(effective_product_threads(2, settings), 2)

    def test_normalizes_asin_and_rejects_etsy(self) -> None:
        self.assertEqual(normalize_amazon_input("b012345678").canonical_url, "https://www.amazon.com/dp/B012345678")
        self.assertEqual(normalize_amazon_input("https://amazon.co.uk/dp/B012345678?tag=x").asin, "B012345678")
        with self.assertRaisesRegex(ValueError, "Etsy"):
            normalize_amazon_input("https://www.etsy.com/listing/123")
        with self.assertRaisesRegex(ValueError, "Only Amazon"):
            normalize_amazon_input("https://example.com/dp/B012345678")

    def test_parses_family_matrix_media_and_customization(self) -> None:
        parsed = parse_product_html(PRODUCT_HTML, "B012345678", "https://www.amazon.com/dp/B012345678")
        self.assertEqual(parsed["title"], "Original Amazon Title")
        self.assertEqual(parsed["price"]["amount"], 19.99)
        self.assertEqual(len(parsed["asinOptions"]), 4)
        self.assertEqual(parsed["asinOptions"]["B012345681"], {"Design": "Forest", "Size": "Queen"})
        self.assertEqual(parsed["media"][0]["sourceAsin"], "B012345678")
        self.assertIsNotNone(parsed["customizationRaw"])
        for field in ("brand", "seller", "rating", "reviewCount", "availability", "isAvailable"):
            self.assertNotIn(field, parsed)

    def test_sparse_variant_map_keeps_sizes_under_their_color(self) -> None:
        class VariationFetcher(StaticFetcher):
            def fetch(self, url: str) -> tuple[str, int]:
                html, attempts = super().fetch(url)
                asin = url.rsplit("/", 1)[-1]
                return html.replace('id="ASIN" value="B012345678"', f'id="ASIN" value="{asin}"'), attempts

        incomplete_html = SPARSE_VARIATION_HTML.replace(',"1_1":"B012345680"', "")
        for needs_sweep, html in ((False, SPARSE_VARIATION_HTML), (True, incomplete_html)):
            with self.subTest(needs_sweep=needs_sweep), tempfile.TemporaryDirectory() as directory:
                browser = FakeBrowser(html)
                crawler = AmazonCrawler(
                    root=Path(directory), settings=CrawlSettings(),
                    fetcher=VariationFetcher(html), browser_pool=browser,
                )
                with patch.object(browser, "sweep_variant_matrix", create=True, return_value=[SPARSE_VARIATION_HTML]) as sweep:
                    family = crawler._crawl_family(normalize_amazon_input("B012345678"))
                self.assertEqual(sweep.call_count, int(needs_sweep))
                self.assertEqual(family["variantMatrix"]["expectedCount"], 3)
                self.assertTrue(family["variantMatrix"]["complete"])
                self.assertEqual(family["variantMatrix"]["dimensions"], {
                    "Color": ["Ocean", "Forest"], "Size": ["3 x 5 ft", "5 x 7 ft"],
                })
                self.assertEqual(
                    {variant["asin"]: variant["options"] for variant in family["sourceVariants"]},
                    {
                        "B012345678": {"Color": "Ocean", "Size": "3 x 5 ft"},
                        "B012345679": {"Color": "Ocean", "Size": "5 x 7 ft"},
                        "B012345680": {"Color": "Forest", "Size": "5 x 7 ft"},
                    },
                )
                products = crawler._products_from_family(family)
                self.assertEqual(
                    {product["splitContext"]["value"]: [variant["options"] for variant in product["variants"]] for product in products},
                    {"Ocean": [{"Size": "3 x 5 ft"}, {"Size": "5 x 7 ft"}], "Forest": [{"Size": "5 x 7 ft"}]},
                )

    def test_media_prefers_amazon_image_block_high_resolution_urls(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Images</h1>
        <img id='landingImage' src='https://m.media-amazon.com/images/I/main-thumb._AC_US100_.jpg'>
        <div id='altImages'><img src='https://m.media-amazon.com/images/I/alt-thumb._AC_US100_.jpg'></div>
        <script>
        var data = {'colorImages': {'initial': A.$.parseJSON('[{"hiRes":"https://m.media-amazon.com/images/I/main-hires._AC_SL1500_.jpg","thumb":"https://m.media-amazon.com/images/I/main-thumb._AC_US100_.jpg","large":"https://m.media-amazon.com/images/I/main-large._AC_.jpg"},{"hiRes":null,"thumb":"https://m.media-amazon.com/images/I/alt-thumb._AC_US100_.jpg","large":"https://m.media-amazon.com/images/I/alt-large._AC_.jpg"} ]')}};
        </script></body></html>"""

        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")

        self.assertEqual([media["url"] for media in parsed["media"]], [
            "https://m.media-amazon.com/images/I/main-hires._AC_SL1500_.jpg",
            "https://m.media-amazon.com/images/I/alt-large._AC_.jpg",
        ])

    def test_media_parses_direct_color_images_and_preserves_gallery_metadata(self) -> None:
        parsed = parse_product_html(
            DIRECT_GALLERY_HTML,
            "B012345678",
            "https://www.amazon.com/dp/B012345678",
        )

        self.assertEqual(len(parsed["media"]), 2)
        self.assertEqual(parsed["media"][0]["amazonImageId"], "MAINIMAGE01")
        self.assertTrue(parsed["media"][0]["isMain"])
        self.assertEqual(parsed["media"][1]["amazonImageId"], "GALLERYIMG2")
        self.assertFalse(parsed["media"][1]["isMain"])
        self.assertTrue(all(media["sourceAsin"] == "B012345678" for media in parsed["media"]))

    def test_media_parses_amazon_parse_json_main_url_fallback(self) -> None:
        parsed = parse_product_html(
            PARSE_JSON_GALLERY_HTML,
            "B012345678",
            "https://www.amazon.com/dp/B012345678",
        )

        self.assertEqual(
            [media["amazonImageId"] for media in parsed["media"]],
            ["PARSEJSON01", "PARSEJSON02"],
        )

    def test_media_excludes_product_videos(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Images only</h1>
        <img id='landingImage' src='https://m.media-amazon.com/images/I/product.jpg'>
        <video src='https://m.media-amazon.com/images/S/product-video.mp4'></video>
        <video><source src='https://m.media-amazon.com/images/S/second-video.mp4'></video>
        </body></html>"""

        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")

        self.assertEqual([media["url"] for media in parsed["media"]], [
            "https://m.media-amazon.com/images/I/product._SL1500_.jpg",
        ])

    def test_parses_description_and_bullets_from_new_product_facts_layout(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Facts</h1>
        <div id='productFactsDesktopExpander'><ul><li>First product fact</li><li>Second product fact</li></ul></div>
        </body></html>"""
        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")
        self.assertEqual(parsed["bulletPoints"], ["First product fact", "Second product fact"])
        self.assertEqual(parsed["description"], "First product fact Second product fact")

    def test_price_parser_skips_blank_offscreen_nodes(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Price</h1>
        <div id='corePriceDisplay_desktop_feature_div'><span class='a-offscreen'> </span>
        <span id='apex-pricetopay-accessibility-label'> $29.93 </span></div></body></html>"""
        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")
        self.assertEqual(parsed["price"], {"raw": "$29.93", "amount": 29.93, "currency": "USD"})

    def test_price_parser_reads_buy_box_selector_from_previous_crawler(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Price</h1>
        <div id='corePriceDisplay_desktop_feature_div'><span class='aok-offscreen'>$24.75</span></div>
        </body></html>"""
        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")
        self.assertEqual(parsed["price"], {"raw": "$24.75", "amount": 24.75, "currency": "USD"})

    def test_unrelated_recommendation_asins_are_not_variants(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Family</h1>
        <div id='twister'><li data-asin='B012345679'></li></div>
        <div id='recommendations'><div data-asin='B0BADASIN1'></div></div></body></html>"""
        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")
        self.assertIn("B012345679", parsed["asinOptions"])
        self.assertNotIn("B0BADASIN1", parsed["asinOptions"])

    def test_detects_customize_form_url_from_amazon_state(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Custom</h1>
        <script type='a-state' data-a-state='{&quot;key&quot;:&quot;gc:productInfo&quot;}'>{"customizationFormLink":"/customize/B012345678"}</script>
        </body></html>"""
        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")
        self.assertEqual(parsed["customizationFormUrl"], "https://www.amazon.com/customize/B012345678")

    def test_recovers_customize_form_url_from_non_a_state_script(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Custom</h1>
        <script>window.payload = {"customizationFormLink":"\\/customize\\/B012345678"};</script>
        </body></html>"""

        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")

        self.assertEqual(parsed["customizationFormUrl"], "https://www.amazon.com/customize/B012345678")
        self.assertEqual(parsed["customizationWarnings"], [])

    def test_add_to_cart_product_is_not_mistaken_for_customize(self) -> None:
        html = """<html><body><input id='ASIN' value='B012345678'><h1 id='productTitle'>Regular product</h1>
        <input id='add-to-cart-button' value='Add to Cart'>
        <a href='/Amazon-Custom/'>Amazon Custom</a>
        <script>window.flags = {"customization": true, "customizeNow": "Customize Now"};</script>
        </body></html>"""

        parsed = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")

        self.assertIsNone(parsed["customizationRaw"])
        self.assertIsNone(parsed["customizationFormUrl"])
        self.assertEqual(parsed["customizationWarnings"], [])

    def test_missing_customize_payload_retries_http_then_playwright(self) -> None:
        fetcher = StaticFetcher(MISSING_CUSTOMIZATION_PAYLOAD_HTML)
        browser = FakeBrowser(CUSTOMIZABLE_ENTRY_HTML)
        normalized = normalize_amazon_input("B012345678")
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(
                root=Path(directory),
                settings=CrawlSettings(),
                fetcher=fetcher,
                browser_pool=browser,
            )
            crawler._initialize_progress([normalized])
            recovered, errors = crawler._recover_customization_entry(
                asin=normalized.asin,
                source=normalized.source,
                options={"Size": "Queen"},
            )

        self.assertIsNotNone(recovered)
        self.assertEqual(errors, [])
        self.assertEqual(recovered["customizationFormUrl"], "https://www.amazon.com/customize/B012345678")
        self.assertEqual(len(fetcher.calls), 1)
        self.assertEqual(browser.calls, ["https://www.amazon.com/dp/B012345678"])

    def test_regular_offer_ignores_hidden_bundle_customizers_and_other_product_actions(self) -> None:
        html = """<input id="ASIN" value="B012345678"><h1 id="productTitle">Quilt</h1>
        <div id="buybox"><input type="submit" id="add-to-cart-button" value="Add to cart"></div>
        <div id="sims-productBundle_feature_div_0"><form action="/cart/add-to-cart/ref=pd_bxgy_crt">
          <input type="hidden" name="customizers" value="">
          <a href="/customization/form?asin=B012345679">Customize now</a>
          <button id="customizeNow">Customize now</button>
        </form></div>"""
        offer = parse_product_html(html, "B012345678", "https://www.amazon.com/dp/B012345678")
        self.assertEqual(offer["customizationWarnings"], [])
        self.assertIsNone(offer["customizationFormUrl"])
        self.assertIsNone(offer["customizationRaw"])

    def test_incomplete_buy_box_is_verified_before_accepting_a_regular_offer(self) -> None:
        html = """<input id="ASIN" value="B012345678"><h1 id="productTitle">Quilt</h1>
        <div id="corePrice_feature_div"><span class="a-offscreen">$20.00</span></div>
        <div id="buybox" aria-busy="true"></div>
        <div id="sims-productBundle_feature_div_0"><input type="hidden" name="customizers"></div>"""
        ready = html.replace('aria-busy="true">', '><input id="add-to-cart-button" type="submit" value="Add to Cart">')
        browser = FakeBrowser(ready)
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), fetcher=StaticFetcher(html), browser_pool=browser)
            family = crawler._crawl_family(normalize_amazon_input("B012345678"))
        variant = family["sourceVariants"][0]
        self.assertEqual(browser.calls, ["https://www.amazon.com/dp/B012345678"])
        self.assertTrue(variant["customizationComplete"])
        self.assertFalse(variant["hasCustomizationSignal"])

    def test_buy_box_action_and_form_are_scoped_to_the_selected_asin(self) -> None:
        start = '<input id="ASIN" value="B012345678"><h1 id="productTitle">Bag</h1><div id="buybox">'
        for action in ('<button id="gestalt-popover-button-announce"> Customize now </button>',
                       '<button type="button" aria-label="Personalize now"></button>'):
            with self.subTest(action=action):
                offer = parse_product_html(start + action + '</div>', "B012345678", "")
                self.assertTrue(offer["customizationWarnings"])
                self.assertIsNone(offer["customizationFormUrl"])
        good_link = "/customization/form?asin=B012345678&amp;sku=example"
        other_link = "/customization/form?asin=B012345679"
        html = start + f'<a href="{other_link}">Customize now</a><a href="{good_link}">Customize now</a></div>'
        offer = parse_product_html(html, "B012345678", "")
        self.assertEqual(offer["customizationFormUrl"], "https://www.amazon.com/customization/form?asin=B012345678&sku=example")
        self.assertEqual(offer["customizationWarnings"], [])
        stale = CUSTOMIZABLE_ENTRY_HTML.replace("/customize/B012345678", other_link)
        self.assertIsNone(parse_product_html(stale, "B012345678", "")["customizationFormUrl"])

    def test_unresolved_customize_is_checked_once_and_identifies_only_the_affected_asin(self) -> None:
        class MixedFamilyCrawler(ParentFamilyCrawler):
            def _fetch_parsed(self, normalized: NormalizedInput, **kwargs) -> tuple[dict, dict]:
                child, diagnostics = super()._fetch_parsed(normalized, **kwargs)
                if child["asin"] == "B012345678":
                    child["customizationWarnings"] = ["Customize now has no form link"]
                return child, diagnostics

        browser = CustomizationAwareBrowser({"B012345678": MISSING_CUSTOMIZATION_PAYLOAD_HTML}, "")
        fetcher = StaticFetcher(MISSING_CUSTOMIZATION_PAYLOAD_HTML)
        with tempfile.TemporaryDirectory() as directory:
            crawler = MixedFamilyCrawler(root=Path(directory), settings=CrawlSettings(variant_threads=1),
                                         fetcher=fetcher, browser_pool=browser)
            handed_off = []
            outcome = crawler.run(job_id="customize-test", sources=["B012345678"], write_export=False,
                                  on_product_complete=lambda event: handed_off.append(event["product"]))

        self.assertEqual(browser.entry_calls, ["https://www.amazon.com/dp/B012345678"])
        self.assertEqual(len(fetcher.calls), 1)
        self.assertEqual([p["asin"] for p in handed_off], ["B012345679"])
        failure = outcome["errors"][0]
        self.assertEqual(failure["failedAsins"], ["B012345678"])
        self.assertIn("B012345678", failure["message"])
        self.assertIn("Customize", failure["message"])
        self.assertFalse(failure["retryable"])

    def test_captured_customize_form_yields_two_fields_and_no_cross_variant_data(self) -> None:
        entry = RenderedCustomizationEntry(MISSING_CUSTOMIZATION_PAYLOAD_HTML, "https://www.amazon.com/customization/form?asin=B012345678")
        for widget_asin in ("B012345678", "B012345679", None):
            with self.subTest(widget_asin=widget_asin), tempfile.TemporaryDirectory() as directory:
                config = {"sellerConfigComponents": [
                    {"componentType": "TextInputComponent", "id": "name", "label": "Name"},
                    {"componentType": "TextInputComponent", "id": "message", "label": "Message"},
                ], "asin": widget_asin}
                form_html = f"<script type='application/json'>{json.dumps(config)}</script>" if widget_asin else "<main>Form unavailable</main>"
                browser = CustomizationAwareBrowser({"B012345678": entry}, form_html)
                fetcher = StaticFetcher(MISSING_CUSTOMIZATION_PAYLOAD_HTML)
                class OfferCrawler(ParentFamilyCrawler):
                    def _fetch_parsed(self, normalized: NormalizedInput, **kwargs) -> tuple[dict, dict]:
                        child, diag = super()._fetch_parsed(normalized, **kwargs)
                        if child["asin"] == "B012345678":
                            child["customizationWarnings"] = ["Missing form"]
                        return child, diag
                crawler = OfferCrawler(root=Path(directory), settings=CrawlSettings(variant_threads=1),
                                       fetcher=fetcher, browser_pool=browser)
                family = crawler._crawl_family(normalize_amazon_input("B012345678"))
                first, second = family["sourceVariants"]
                self.assertEqual(browser.entry_calls, ["https://www.amazon.com/dp/B012345678"])
                self.assertEqual(browser.form_calls, [entry.form_url])
                self.assertEqual(first["customizationComplete"], widget_asin == first["asin"])
                if widget_asin == first["asin"]:
                    self.assertEqual([x["label"] for x in first["customization"]["textInputs"]], ["Name", "Message"])
                else:
                    self.assertTrue(first["customizationNeedsReview"])
                    self.assertIsNone(first["customization"])
                self.assertTrue(second["customizationComplete"])
                self.assertIsNone(second["customization"])

    def test_customize_family_does_not_fetch_form_for_child_without_customize_signal(self) -> None:
        second_entry_html = CUSTOMIZABLE_ENTRY_HTML.replace("B012345678", "B012345679")
        widget_html = """<html><body><script type='application/json'>
        {"sellerConfigComponents":[{"componentType":"TextInputComponent","id":"name","label":"Name"}]}
        </script></body></html>"""
        browser = CustomizationAwareBrowser({"B012345679": second_entry_html}, widget_html)
        fetcher = StaticFetcher(MISSING_CUSTOMIZATION_PAYLOAD_HTML)

        with tempfile.TemporaryDirectory() as directory:
            crawler = PartiallyDetectedCustomizeFamilyCrawler(
                root=Path(directory),
                settings=CrawlSettings(variant_threads=1),
                fetcher=fetcher,
                browser_pool=browser,
            )
            family = crawler._crawl_family(normalize_amazon_input("B012345678"))

        variants = {variant["asin"]: variant for variant in family["sourceVariants"]}
        self.assertIsNone(variants["B012345679"]["customization"])
        self.assertTrue(variants["B012345679"]["customizationComplete"])
        self.assertEqual(browser.entry_calls, [])
        self.assertNotIn("https://www.amazon.com/customize/B012345679", browser.form_calls)

    def test_variant_matrix_failure_is_not_treated_as_customize_signal(self) -> None:
        class IncompleteMatrixCrawler(ParentFamilyCrawler):
            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                parsed, diagnostics = super()._fetch_parsed(normalized, require_price=require_price)
                parsed["dimensions"]["Design"].append("Desert")
                return parsed, diagnostics

        class FailingMatrixBrowser(FakeBrowser):
            def sweep_variant_matrix(self, *_args: object, **_kwargs: object) -> list[str]:
                raise RuntimeError("matrix unavailable")

        with tempfile.TemporaryDirectory() as directory:
            crawler = IncompleteMatrixCrawler(
                root=Path(directory), settings=CrawlSettings(variant_threads=1),
                browser_pool=FailingMatrixBrowser(PRODUCT_HTML),
            )
            family = crawler._crawl_family(normalize_amazon_input("B012345678"))

        self.assertIn("matrix unavailable", family["diagnostics"]["matrixWarning"])
        self.assertTrue(all(variant["hasCustomizationSignal"] is False for variant in family["sourceVariants"]))
        self.assertTrue(all(variant["customizationComplete"] is True for variant in family["sourceVariants"]))

    def test_gallery_failure_does_not_mark_regular_product_customize_incomplete(self) -> None:
        class FailingGalleryBrowser(FakeBrowser):
            def fetch_gallery(self, *_args: object, **_kwargs: object) -> str:
                raise RuntimeError("gallery unavailable")

        with tempfile.TemporaryDirectory() as directory:
            crawler = ParentFamilyCrawler(
                root=Path(directory), settings=CrawlSettings(variant_threads=1),
                browser_pool=FailingGalleryBrowser(PRODUCT_HTML),
            )
            family = crawler._crawl_family(normalize_amazon_input("B012345678"))

        self.assertTrue(all(variant["customizationComplete"] is True for variant in family["sourceVariants"]))
        self.assertTrue(all(any("gallery unavailable" in warning for warning in variant["warnings"])
                            for variant in family["sourceVariants"]))

    def test_http_product_without_price_retries_rendered_page_and_records_page_signals(self) -> None:
        html_without_price = PRODUCT_HTML.replace("$19.99", "")
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(
                root=Path(directory), settings=CrawlSettings(amazon_zip="90001"),
                fetcher=StaticFetcher(html_without_price), browser_pool=FakeBrowser(PRODUCT_HTML),
            )
            parsed, diagnostics = crawler._fetch_parsed(normalize_amazon_input("B012345678"))
        self.assertEqual(parsed["price"]["amount"], 19.99)
        self.assertEqual(diagnostics["fetchMode"], "playwright")
        self.assertEqual(diagnostics["amazonZip"], "90001")
        self.assertFalse(diagnostics["fetchTrace"]["http"][-1]["hasPrice"])
        self.assertTrue(diagnostics["fetchTrace"]["playwright"][-1]["hasPrice"])

    def test_unpriced_family_page_still_discovers_variants_and_refetches_its_child(self) -> None:
        class UnpricedDiscoveryCrawler(ParentFamilyCrawler):
            def __init__(self, **kwargs: object) -> None:
                super().__init__(**kwargs)
                self.fetches: list[tuple[str, bool]] = []

            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                self.fetches.append((normalized.asin, require_price))
                parsed, diagnostics = super()._fetch_parsed(normalized)
                if normalized.asin == "B012345678" and not require_price:
                    parsed["price"] = None
                return parsed, diagnostics

        with tempfile.TemporaryDirectory() as directory:
            crawler = UnpricedDiscoveryCrawler(
                root=Path(directory), settings=CrawlSettings(variant_threads=1), browser_pool=FakeBrowser(PRODUCT_HTML),
            )
            family = crawler._crawl_family(normalize_amazon_input("B012345678"))
        self.assertEqual(crawler.fetches[0], ("B012345678", False))
        self.assertIn(("B012345678", True), crawler.fetches)
        self.assertTrue(all(variant["price"] is not None for variant in family["sourceVariants"]))

    def test_missing_price_after_render_keeps_diagnostic_instead_of_guessing_price(self) -> None:
        html_without_price = PRODUCT_HTML.replace("$19.99", "")
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(
                root=Path(directory), settings=CrawlSettings(amazon_zip="90001"),
                fetcher=StaticFetcher(html_without_price), browser_pool=FakeBrowser(html_without_price),
            )
            with self.assertRaises(CrawlFetchError) as raised:
                crawler._fetch_parsed(normalize_amazon_input("B012345678"))
        diagnostics = raised.exception.diagnostics
        self.assertEqual(diagnostics["amazonZip"], "90001")
        self.assertFalse(diagnostics["fetchTrace"]["http"][-1]["hasPrice"])
        self.assertFalse(diagnostics["fetchTrace"]["playwright"][-1]["hasPrice"])

    def test_http_failure_uses_playwright_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            browser = FakeBrowser(PRODUCT_HTML)
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), fetcher=FailingFetcher(), browser_pool=browser)
            parsed, diagnostics = crawler._fetch_parsed(NormalizedInput("B012345678", "B012345678", "https://www.amazon.com/dp/B012345678"))
        self.assertEqual(parsed["asin"], "B012345678")
        self.assertEqual(diagnostics["fetchMode"], "playwright")
        self.assertTrue(diagnostics["captchaEncountered"])

    def test_http_proxy_captcha_skips_without_rotating_and_records_trace(self) -> None:
        from engine.retry_policy import FetchFailure
        fetcher = RotatingHttpFetcher()
        with self.assertRaises(FetchFailure) as caught:
            fetcher.fetch("https://www.amazon.com/dp/B012345678")
        self.assertEqual(caught.exception.reason, "captcha_skipped")
        self.assertEqual([(trace["profile"], trace["outcome"]) for trace in fetcher.last_diagnostics()],
                         [("proxy-1", "captcha")])

    def test_http_fetch_uses_direct_connection_without_touching_proxy_when_it_succeeds(self) -> None:
        fetcher = DirectFirstHttpFetcher(direct_html=PRODUCT_HTML + (" " * 5_000))

        html, attempts = fetcher.fetch("https://www.amazon.com/dp/B012345678")

        self.assertIn("productTitle", html)
        self.assertEqual(attempts, 1)
        self.assertEqual(fetcher.opened_profiles, ["direct"])
        self.assertEqual(fetcher.last_diagnostics()[0]["proxyEnabled"], False)

        fetcher.fetch("https://www.amazon.com/dp/B012345679")

        self.assertEqual(fetcher.opened_profiles, ["direct", "direct"])

    def test_http_captcha_skips_without_proxy_and_next_link_can_use_direct(self) -> None:
        from engine.retry_policy import FetchFailure
        fetcher = DirectFirstHttpFetcher(direct_html="<form action='/errors/validateCaptcha'>")
        with self.assertRaises(FetchFailure) as caught:
            fetcher.fetch("https://www.amazon.com/dp/B012345678")
        self.assertEqual(caught.exception.reason, "captcha_skipped")
        self.assertEqual(fetcher.opened_profiles, ["direct"])
        fetcher.direct_html = PRODUCT_HTML + " " * 5000
        html, attempts = fetcher.fetch("https://www.amazon.com/dp/B012345679")
        self.assertIn("productTitle", html)
        self.assertEqual(attempts, 1)
        self.assertEqual(fetcher.opened_profiles, ["direct", "direct"])

    def test_family_parent_asin_is_not_injected_as_a_child_variant(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            crawler = ParentFamilyCrawler(
                root=Path(directory), settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML)
            )
            family = crawler._crawl_family(normalize_amazon_input("B012345678"))
        self.assertEqual(family["parentAsin"], "B0PARENT00")
        self.assertEqual([variant["asin"] for variant in family["sourceVariants"]], ["B012345678", "B012345679"])
        self.assertNotIn("B0PARENT00", [variant["asin"] for variant in family["sourceVariants"]])

    def test_family_reports_per_variant_options_and_counts(self) -> None:
        progress_events: list[dict] = []
        normalized = normalize_amazon_input("B012345678")
        with tempfile.TemporaryDirectory() as directory:
            crawler = ParentFamilyCrawler(
                root=Path(directory),
                settings=CrawlSettings(),
                browser_pool=FakeBrowser(PRODUCT_HTML),
                progress=progress_events.append,
            )
            crawler._initialize_progress([normalized])
            crawler._crawl_family(normalized)

        variant_events = [
            event
            for event in progress_events
            if event.get("items") and event["items"][0].get("variantTotal") == 2
        ]
        self.assertTrue(variant_events)
        final_item = variant_events[-1]["items"][0]
        self.assertEqual(final_item["variantCompleted"], 2)
        self.assertEqual(final_item["variantTotal"], 2)
        self.assertEqual(final_item["activeVariants"], [])
        self.assertIn("2/2", final_item["message"])
        self.assertTrue(any(event["items"][0].get("currentOptions") for event in variant_events))

    def test_customization_filters_options_and_multiplies_base_variants(self) -> None:
        raw = {"components": [{
            "componentType": "OptionChooserComponent", "id": "box", "label": "Gift Box", "required": False,
            "options": [
                {"id": "bad", "label": "No Print", "price": 0},
                {"id": "sold", "label": "Red", "price": 3, "status": "sold_out"},
                {"id": "premium", "label": "Premium", "price": "+$5.00"},
            ],
        }, {"componentType": "TextInputComponent", "id": "name", "label": "Name"}]}
        normalized, warnings = normalize_customization(raw)
        self.assertEqual(warnings, [])
        self.assertIsNotNone(normalized)
        assert normalized is not None
        paid_groups = normalized["pricing"]["paidOptionGroups"]
        self.assertEqual([option["label"] for option in paid_groups[0]["options"]], ["None", "Premium"])
        self.assertEqual(normalized["optionGroups"], [])
        self.assertTrue(all(entry["id"] != "box" for entry in normalized["controlOrder"]))
        base = [
            {"id": "base", "sku": "BASE", "sourceAsin": "B012345678", "options": {"Size": "Twin"}, "price": {"raw": "$20.00", "amount": 20.0, "currency": "USD"}, "surcharge": None, "metadata": {}},
            {"id": "base-2", "sku": "BASE-2", "sourceAsin": "B012345679", "options": {"Size": "Queen"}, "price": None, "surcharge": None, "metadata": {}},
        ]
        variants = expand_paid_variants(base, normalized)
        self.assertEqual(len(variants), 4)
        self.assertEqual([variant["price"]["amount"] for variant in variants[:2]], [20.0, 25.0])
        self.assertIsNone(variants[2]["price"])
        self.assertEqual([control["type"] for control in normalized["textInputs"]], ["TextInputComponent"])
        self.assertNotIn("controls", normalized)
        self.assertNotIn("rules", normalized)

    def test_paid_selector_preserves_display_and_instructions_for_profile_projection(self) -> None:
        raw = {"components": [{
            "componentType": "OptionChooserComponent", "id": "art", "label": "Choose Design", "required": True,
            "instructions": "Pick one motif", "options": [{"id": "rose", "label": "Rose", "price": 5}],
        }]}
        normalized, _ = normalize_customization(raw)
        assert normalized is not None
        group = normalized["pricing"]["paidOptionGroups"][0]
        self.assertEqual(group["instructions"], "Pick one motif")
        self.assertEqual(group["displayHint"], "select")

    def test_customization_filters_mini_size_and_all_unavailable_option_signals(self) -> None:
        raw = {"components": [{
            "componentType": "OptionChooserComponent", "id": "size", "label": "Size", "required": False,
            "defaultOptionId": "mini",
            "options": [
                {"id": "mini", "label": "SMALL (Mini Size)", "price": 0},
                {"id": "no-print", "label": "Small Size - No-Print", "price": 0},
                {"id": "stock-flag", "label": "Medium", "price": 4, "outOfStock": True},
                {"id": "available-flag", "label": "Large", "price": 5, "isAvailable": False},
                {"id": "status", "label": "X-Large", "price": 6, "status": "currently_unavailable"},
                {"id": "regular", "label": "Regular Size", "price": 7},
            ],
        }]}

        normalized, warnings = normalize_customization(raw)

        self.assertEqual(warnings, [])
        assert normalized is not None
        paid_group = normalized["pricing"]["paidOptionGroups"][0]
        self.assertEqual([option["label"] for option in paid_group["options"]], ["None", "Regular Size"])
        self.assertEqual(paid_group["defaultOptionId"], "")
        variants = expand_paid_variants([
            {
                "id": "base", "sku": "BASE", "sourceAsin": "B012345678", "options": {},
                "price": {"raw": "$20.00", "amount": 20.0, "currency": "USD"},
                "surcharge": None, "metadata": {},
            },
        ], normalized)
        self.assertEqual([variant["options"]["Size"] for variant in variants], ["None", "Regular Size"])

    def test_customization_keeps_normal_small_options_without_mini_marker(self) -> None:
        raw = {"components": [{
            "componentType": "OptionChooserComponent", "id": "size", "label": "Size", "required": True,
            "defaultOptionId": "small",
            "options": [
                {"id": "small", "label": "Small", "price": 3},
                {"id": "large", "label": "Large", "price": 5},
            ],
        }]}

        normalized, _ = normalize_customization(raw)

        assert normalized is not None
        paid_group = normalized["pricing"]["paidOptionGroups"][0]
        self.assertEqual([option["label"] for option in paid_group["options"]], ["Small", "Large"])
        self.assertEqual(paid_group["defaultOptionId"], "small")

    def test_preaurem_profile_removes_small_and_canonicalizes_supported_size_labels(self) -> None:
        raw = {"components": [{
            "componentType": "OptionChooserComponent", "id": "size", "label": "Size", "required": True,
            "defaultOptionId": "small",
            "options": [
                {"id": "small", "label": "🔥 X-Small Best Seller", "price": 2},
                {"id": "medium", "label": "⭐ Medium Best Seller", "price": 3},
                {"id": "large", "label": "Large 🏆 Popular", "price": 4},
                {"id": "xlarge", "label": "✨ XLarge Recommended", "price": 5},
                {"id": "4xlarge", "label": "4X-Large 🔥", "price": 6},
                {"id": "custom", "label": "Custom Size", "price": 7},
            ],
        }]}
        customization, _ = normalize_customization(raw)

        profiled, warnings = apply_preaurem_size_profile(customization)

        assert profiled is not None
        paid_group = profiled["pricing"]["paidOptionGroups"][0]
        self.assertEqual(warnings, [])
        self.assertEqual(paid_group["defaultOptionId"], "medium")
        self.assertEqual(
            [option["label"] for option in paid_group["options"]],
            [
                'Medium (11.4" W x 7.9" H x 4.7" D)',
                'Large (13.8" W x 10.6" H x 5.5" D)',
                'X-Large (16.1" W x 13.4" H x 7.5" D)',
                '4X-Large (16.1" W x 13.4" H x 7.5" D)',
                "Custom Size",
            ],
        )
        variants = expand_paid_variants([
            {
                "id": "base", "sku": "BASE", "sourceAsin": "B012345678", "options": {},
                "price": {"raw": "$20.00", "amount": 20.0, "currency": "USD"},
                "surcharge": None, "metadata": {},
            },
        ], profiled)
        self.assertEqual([variant["price"]["amount"] for variant in variants], [23.0, 24.0, 25.0, 26.0, 27.0])

    def test_preaurem_profile_keeps_abbreviations_and_unknown_sizes_unchanged(self) -> None:
        customization = {
            "pricing": {
                "paidOptionGroups": [{
                    "id": "size", "label": "Size", "required": True, "defaultOptionId": "xl",
                    "options": [
                        {"id": "xl", "label": "XL", "price": money(5)},
                        {"id": "4xl", "label": "4XL", "price": money(6)},
                        {"id": "custom", "label": "Custom Size ⭐", "price": money(7)},
                    ],
                }],
            },
        }

        profiled, warnings = apply_preaurem_size_profile(customization)

        assert profiled is not None
        self.assertEqual(warnings, [])
        self.assertEqual(
            [option["label"] for option in profiled["pricing"]["paidOptionGroups"][0]["options"]],
            ["XL", "4XL", "Custom Size ⭐"],
        )

    def test_preaurem_profile_normalizes_size_only_handbag_to_three_fixed_variants_and_prunes_conditional_rules(self) -> None:
        raw = {
            "asin": "B012345678",
            "sellerConfigComponents": {
                "type": "PreviewContainerComponent",
                "identifier": "front",
                "label": "Front",
                "children": [
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "size",
                        "label": "Choose Size",
                        "isRequired": True,
                        "defaultOptionIdentifier": "small",
                        "options": [
                            {"identifier": "small", "label": "🔥 Small Best Seller", "additionalCost": {"amount": 0}},
                            {"identifier": "large", "label": "Larger-Best Seller", "additionalCost": {"amount": 20}},
                        ],
                    },
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "material",
                        "label": "Choose Material",
                        "isRequired": True,
                        "options": [
                            {"identifier": "pu", "label": "PU Leather", "additionalCost": {"amount": 0}},
                            {"identifier": "twill", "label": "Twill Faux Leather", "additionalCost": {"amount": 15}},
                        ],
                    },
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "items",
                        "label": "Number of Items",
                        "isRequired": True,
                        "options": [
                            {"identifier": "one", "label": "1", "additionalCost": {"amount": 0}},
                        ],
                    },
                    {
                        "type": "TextInputComponent",
                        "identifier": "custom-name",
                        "label": "Enter Your Name",
                        "isRequired": True,
                        "maxLength": 20,
                        "conditionalDisplayRules": [
                            {
                                "dependentId": "custom-name",
                                "matcher": {
                                    "matcherType": "ChoiceMatcher",
                                    "componentIdentifier": "size",
                                    "choiceIds": ["large"],
                                },
                            },
                        ],
                    },
                ],
            },
        }
        customization, _ = normalize_customization(raw)
        family = {
            "parentAsin": "B012345678", "canonicalUrl": "https://www.amazon.com/dp/B012345678", "sourceTitle": "Christmas Cat Leather Handbag",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [source_variant("B012345678", "Ocean", "One Size", customization)],
            "variantMatrix": {"dimensions": {"Design": ["Ocean"], "Size": ["One Size"]}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(profile_slug="preaurem"), browser_pool=FakeBrowser(PRODUCT_HTML))
            product = crawler._products_from_family(family)[0]

        self.assertEqual(product["preset"], "preaureum_handbag_v1")
        self.assertEqual(len(product["variants"]), 3)
        self.assertEqual(
            [(v["options"], v["price"]["amount"]) for v in product["variants"]],
            [
                ({"Size": 'Medium (11.4" W x 7.9" H x 4.7" D)'}, 48.9),
                ({"Size": 'Large (13.8" W x 10.6" H x 5.5" D)'}, 68.9),
                ({"Size": 'X-Large (16.1" W x 13.4" H x 7.5" D)'}, 99.9),
            ],
        )
        self.assertEqual(product["customization"]["optionGroups"], [])
        self.assertEqual(product["customization"]["pricing"]["paidOptionGroups"], [])
        self.assertEqual(product["customization"]["conditionalRules"], [])
        self.assertNotIn("size", product["customization"]["componentTypes"])
        self.assertEqual(len(product["customization"]["textInputs"]), 1)
        self.assertEqual(product["customization"]["textInputs"][0]["id"], "custom-name")
        self.assertTrue(product["customization"]["textInputs"][0]["required"])
        self.assertEqual(product["customization"]["controlOrder"], [{"type": "text", "id": "custom-name"}])
        self.assertEqual(product.get("syncBlockers"), None)

    def test_preaurem_profile_auto_detects_wallet_addon_and_builds_six_variants(self) -> None:
        raw = {
            "asin": "B0WALLET01",
            "sellerConfigComponents": {
                "type": "PreviewContainerComponent",
                "identifier": "front",
                "label": "Front",
                "children": [
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "size",
                        "label": "Size",
                        "isRequired": True,
                        "options": [
                            {"identifier": "m", "label": "Medium", "additionalCost": {"amount": 0}},
                            {"identifier": "l", "label": "Large", "additionalCost": {"amount": 20}},
                        ],
                    },
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "wallet",
                        "label": "Add Matching Wallet",
                        "isRequired": False,
                        "options": [
                            {"identifier": "no", "label": "Handbag Only", "additionalCost": {"amount": 0}},
                            {"identifier": "yes", "label": "Handbag + Matching Wallet", "additionalCost": {"amount": 25}},
                        ],
                    },
                    {
                        "type": "TextInputComponent",
                        "identifier": "name",
                        "label": "Custom Name",
                        "isRequired": False,
                        "maxLength": 15,
                    },
                ],
            },
        }
        customization, _ = normalize_customization(raw)
        wallet_only = source_variant("B0WALLET00", "Floral", "Wallet", None)
        handbag_variant = source_variant("B0WALLET01", "Floral", "Medium", customization)
        family = {
            "parentAsin": "B0WALLET99", "canonicalUrl": "https://www.amazon.com/dp/B0WALLET99", "sourceTitle": "Floral Leather Handbag",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [wallet_only, handbag_variant],
            "variantMatrix": {"dimensions": {"Design": ["Floral"], "Size": ["Wallet", "Medium"]}, "expectedCount": 2, "discoveredCount": 2, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(profile_slug="preaurem"), browser_pool=FakeBrowser(PRODUCT_HTML))
            product = crawler._products_from_family(family)[0]

        self.assertEqual(product["preset"], "preaureum_handbag_wallet_v1")
        self.assertEqual(product["asin"], "B0WALLET01")
        self.assertEqual(len(product["variants"]), 6)
        self.assertEqual(
            [(v["options"]["Size"], v["options"]["Would you like to purchase a matching Leather Long Wallet?"], v["price"]["amount"]) for v in product["variants"]],
            [
                ('Medium (11.4" W x 7.9" H x 4.7" D)', "No, thank you", 48.9),
                ('Medium (11.4" W x 7.9" H x 4.7" D)', "Yes, I want to", 74.9),
                ('Large (13.8" W x 10.6" H x 5.5" D)', "No, thank you", 68.9),
                ('Large (13.8" W x 10.6" H x 5.5" D)', "Yes, I want to", 94.9),
                ('X-Large (16.1" W x 13.4" H x 7.5" D)', "No, thank you", 99.9),
                ('X-Large (16.1" W x 13.4" H x 7.5" D)', "Yes, I want to", 125.9),
            ],
        )
        self.assertFalse(product["customization"]["textInputs"][0]["required"])

    def test_preaurem_profile_blocks_background_editing_customizer(self) -> None:
        raw = {
            "asin": "B0BGEDIT01",
            "sellerConfigComponents": {
                "type": "PreviewContainerComponent",
                "identifier": "front",
                "label": "Front",
                "children": [
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "bg",
                        "label": "Choose Bag Background",
                        "isRequired": True,
                        "options": [
                            {"identifier": "bg1", "label": "Brown Background", "additionalCost": {"amount": 0}},
                            {"identifier": "bg2", "label": "Black Background", "additionalCost": {"amount": 0}},
                        ],
                    },
                ],
            },
        }
        customization, _ = normalize_customization(raw)
        family = {
            "parentAsin": "B0BGEDIT01", "canonicalUrl": "https://www.amazon.com/dp/B0BGEDIT01", "sourceTitle": "Custom Pet Handbag",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [source_variant("B0BGEDIT01", "Dog", "Medium", customization)],
            "variantMatrix": {"dimensions": {"Design": ["Dog"], "Size": ["Medium"]}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(profile_slug="preaurem"), browser_pool=FakeBrowser(PRODUCT_HTML))
            product = crawler._products_from_family(family)[0]

        self.assertTrue(product.get("syncBlockers"))
        self.assertIn("Choose Bag Background", product["syncBlockers"][0])
        self.assertEqual(product["variants"], [])

    def test_preaurem_profile_preserves_free_personalization_option_groups_and_thumbnails(self) -> None:
        raw = {
            "asin": "B0HTFH5HYW",
            "sellerConfigComponents": {
                "type": "PreviewContainerComponent",
                "identifier": "front",
                "label": "Front",
                "baseImage": {"imageUrl": "https://img/base.jpg", "dimension": {"width": 1200, "height": 1200}},
                "children": [
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "slwbuTVC",
                        "label": "Choose The Size",
                        "isRequired": True,
                        "options": [
                            {"identifier": "m", "label": "Medium", "additionalCost": {"amount": 0}},
                            {"identifier": "l", "label": "Large", "additionalCost": {"amount": 14}},
                        ],
                    },
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "McHTQYKK",
                        "label": "Choose Material",
                        "isRequired": True,
                        "options": [
                            {"identifier": "pu", "label": "PU Leather", "additionalCost": {"amount": 0}},
                            {"identifier": "tw", "label": "Twill Faux Leather", "additionalCost": {"amount": 10}},
                        ],
                    },
                    {
                        "type": "ContainerComponent",
                        "identifier": "R-XpwSox",
                        "conditionalDisplayRules": [
                            {
                                "dependentId": "R-XpwSox",
                                "matcher": {
                                    "matcherType": "ChoiceMatcher",
                                    "componentIdentifier": "slwbuTVC",
                                    "choiceIds": ["m", "l"],
                                },
                            },
                        ],
                        "children": [
                            {
                                "type": "OptionChooserComponent",
                                "identifier": "L2OQ2dqn",
                                "label": "Choose The Color",
                                "isRequired": True,
                                "options": [
                                    {"identifier": "c1", "label": "1", "additionalCost": {"amount": 0}, "thumbnailImage": {"imageUrl": "https://img/c1.jpg"}},
                                    {"identifier": "c2", "label": "2", "additionalCost": {"amount": 0}, "thumbnailImage": {"imageUrl": "https://img/c2.jpg"}},
                                ],
                            },
                            {
                                "type": "OptionChooserComponent",
                                "identifier": "SsuqTheI",
                                "label": "Choose Quote",
                                "isRequired": True,
                                "options": [
                                    {"identifier": "q1", "label": "BLESSED", "additionalCost": {"amount": 0}},
                                    {"identifier": "q2", "label": "CLASSIC", "additionalCost": {"amount": 0}},
                                ],
                            },
                            {
                                "type": "TextInputComponent",
                                "identifier": "xrU9hMEX",
                                "label": "Add The Name",
                                "isRequired": True,
                                "maxLength": 20,
                            },
                            {
                                "type": "ImageInputComponent",
                                "identifier": "qM58vPtn",
                                "label": "Upload Photo",
                                "isRequired": True,
                            },
                        ],
                    },
                ],
            },
        }
        customization, _ = normalize_customization(raw)
        family = {
            "parentAsin": "B0HTFH5HYW", "canonicalUrl": "https://www.amazon.com/dp/B0HTFH5HYW",
            "sourceTitle": "Personalized Paisley Leather Handbag",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [source_variant("B0HTFH5HYW", "Paisley", "One Size", customization)],
            "variantMatrix": {"dimensions": {"Design": ["Paisley"], "Size": ["One Size"]}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(profile_slug="preaurem"), browser_pool=FakeBrowser(PRODUCT_HTML))
            product = crawler._products_from_family(family)[0]

        self.assertEqual(product["preset"], "preaureum_handbag_v1")
        self.assertEqual(len(product["variants"]), 3)
        self.assertEqual([g["label"] for g in product["customization"]["optionGroups"]], ["Choose The Color", "Choose Quote"])
        self.assertEqual(product["customization"]["pricing"]["paidOptionGroups"], [])
        self.assertEqual(product["customization"]["conditionalRules"], [])
        self.assertEqual([t["label"] for t in product["customization"]["textInputs"]], ["Add The Name"])
        self.assertEqual([i["label"] for i in product["customization"]["imageInputs"]], ["Upload Photo"])
        self.assertEqual(
            [entry["id"] for entry in product["customization"]["controlOrder"]],
            ["L2OQ2dqn", "SsuqTheI", "xrU9hMEX", "qM58vPtn"],
        )
        asset_urls = {asset["url"] for asset in product["customization"]["assets"]}
        self.assertTrue({"https://img/base.jpg", "https://img/c1.jpg", "https://img/c2.jpg"}.issubset(asset_urls))

    def test_preaurem_profile_does_not_block_photo_upload_instructions_or_strip_font_size_and_family_type(self) -> None:
        raw = {
            "asin": "B0SAFE0001",
            "sellerConfigComponents": {
                "type": "PreviewContainerComponent",
                "identifier": "front",
                "label": "Front",
                "children": [
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "font-size",
                        "label": "Font Size",
                        "isRequired": False,
                        "options": [
                            {"identifier": "fs1", "label": "Regular", "additionalCost": {"amount": 0}},
                            {"identifier": "fs2", "label": "Bold", "additionalCost": {"amount": 0}},
                        ],
                    },
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "family-type",
                        "label": "Choose Type",
                        "isRequired": True,
                        "options": [
                            {"identifier": "mom", "label": "Mom", "additionalCost": {"amount": 0}},
                            {"identifier": "grandma", "label": "Grandma", "additionalCost": {"amount": 0}},
                        ],
                    },
                    {
                        "type": "ImageInputComponent",
                        "identifier": "photo",
                        "label": "Upload Photo",
                        "isRequired": True,
                        "instructions": "Upload a clear photo with a clean or transparent background.",
                    },
                ],
            },
        }
        customization, _ = normalize_customization(raw)
        family = {
            "parentAsin": "B0SAFE0001", "canonicalUrl": "https://www.amazon.com/dp/B0SAFE0001",
            "sourceTitle": "Custom Family Portrait Leather Handbag",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [source_variant("B0SAFE0001", "Family", "Medium", customization)],
            "variantMatrix": {"dimensions": {"Design": ["Family"], "Size": ["Medium"]}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(profile_slug="preaurem"), browser_pool=FakeBrowser(PRODUCT_HTML))
            product = crawler._products_from_family(family)[0]

        self.assertIsNone(product.get("syncBlockers"))
        self.assertEqual(len(product["variants"]), 3)
        self.assertEqual([g["label"] for g in product["customization"]["optionGroups"]], ["Font Size", "Choose Type"])
        self.assertEqual([i["label"] for i in product["customization"]["imageInputs"]], ["Upload Photo"])

    def test_child_failure_with_list_diagnostics_defers_cleanly_without_parser_error(self) -> None:
        from engine.crawler_core import classify_crawl_failure
        from engine.retry_policy import AmazonAccessCooldown

        captcha_err = RuntimeError("generic browser failure")
        setattr(captcha_err, "diagnostics", [{"attempt": 1, "outcome": "captcha"}])
        captcha_policy = classify_crawl_failure(captcha_err)
        self.assertEqual(captcha_policy["status"], "temporarily_blocked")
        self.assertEqual(captcha_policy["reason"], "captcha")
        self.assertTrue(captcha_policy["retryable"])

        cooldown = AmazonAccessCooldown(60)
        setattr(cooldown, "diagnostics", [{"attempt": 1, "outcome": "access_cooldown", "route": "direct"}])

        class ChildCooldownFetcher:
            def fetch(self, url: str) -> tuple[str, int]:
                if "B012345679" in url:
                    raise cooldown
                return PRODUCT_HTML, 200

        class ChildCooldownBrowser(FakeBrowser):
            def fetch(self, url: str, *, cancel_event: threading.Event | None = None) -> str:
                if "B012345679" in url:
                    raise cooldown
                return super().fetch(url, cancel_event=cancel_event)

        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(
                root=Path(directory),
                settings=CrawlSettings(profile_slug="preaurem"),
                fetcher=ChildCooldownFetcher(),
                browser_pool=ChildCooldownBrowser(PRODUCT_HTML),
            )
            result = crawler.run(job_id="test-list-diag", sources=["B012345678"], write_export=False)

        self.assertEqual(result["status"], "partial")
        self.assertEqual(len(result["errors"]), 1)
        self.assertEqual(result["errors"][0]["reason"], "access_cooldown")
        self.assertIn("B012345679", result["errors"][0]["deferredAccessAsins"])
        self.assertTrue(result["errors"][0]["retryable"])
        self.assertNotIn("not a mapping", result["errors"][0]["message"])

    def test_customization_ports_amazon_identifiers_costs_hierarchy_and_assets(self) -> None:
        raw = {
            "asin": "B0CUSTOM01", "marketplaceId": "ATVPDKIKX0DER", "productImageUrl": "https://img/product.jpg",
            "preview": {"previewSize": 600},
            "sellerConfigComponents": {
                "type": "PreviewContainerComponent", "identifier": "front", "label": "Front",
                "baseImage": {"imageUrl": "https://img/base.png", "dimension": {"width": 600, "height": 600}},
                "children": [{
                    "type": "PlacementContainerComponent", "identifier": "placement", "children": [
                        {"type": "OptionChooserComponent", "identifier": "finish", "label": "Finish", "isRequired": False,
                         "defaultOptionIdentifier": "plain", "options": [
                             {"identifier": "plain", "label": "Plain", "additionalCost": {"amount": 0, "currencyCode": "USD"}},
                             {"identifier": "gold", "label": "Gold", "additionalCost": {"amount": 5.25, "currencyCode": "USD"}, "thumbnailImage": {"imageUrl": "https://img/gold.png"}},
                             {"identifier": "sold", "label": "Sold out", "additionalCost": {"amount": 8}, "outOfStock": True},
                         ]},
                        {"type": "OptionChooserComponent", "identifier": "shape", "label": "Shape", "options": [
                            {"identifier": "round", "label": "Round", "additionalCost": {"amount": 0}},
                        ]},
                        {"type": "TextInputComponent", "identifier": "name", "label": "Name", "maxLength": 20},
                        {"type": "ImageInputComponent", "identifier": "photo", "label": "Photo"},
                        {"type": "FontChooserComponent", "identifier": "font", "fontOptions": [{"identifier": "arial", "family": "Arial", "fontUrl": "https://img/font.woff"}]},
                        {"type": "ColorChooserComponent", "identifier": "color", "colorOptions": [{"identifier": "red", "name": "Red", "value": "#f00"}]},
                    ],
                }],
            },
        }
        original = deepcopy(raw)
        normalized, warnings = normalize_customization(raw)
        self.assertEqual(warnings, [])
        self.assertEqual(raw, original)
        assert normalized is not None
        paid = normalized["pricing"]["paidOptionGroups"][0]
        self.assertEqual(paid["id"], "finish")
        self.assertEqual([option["id"] for option in paid["options"]], ["plain", "gold"])
        self.assertEqual(paid["options"][1]["price"]["amount"], 5.25)
        self.assertEqual([group["id"] for group in normalized["optionGroups"]], ["shape"])
        self.assertNotIn("finish", [entry["id"] for entry in normalized["controlOrder"]])
        self.assertEqual(normalized["componentParent"]["name"], "placement")
        self.assertEqual(normalized["textInputs"][0]["placementId"], "placement")
        self.assertEqual(normalized["surfaces"][0]["previewSize"], 600)
        self.assertIn("thumbnail", next(asset["roles"] for asset in normalized["assets"] if asset["url"] == "https://img/gold.png"))

    def test_multiple_paid_groups_multiply_prices_and_keep_missing_prices_null(self) -> None:
        raw = {"components": [
            {"componentType": "OptionChooserComponent", "id": "finish", "label": "Finish", "options": [{"id": "plain", "label": "Plain", "price": 0}, {"id": "gold", "label": "Gold", "price": 5}]},
            {"componentType": "OptionChooserComponent", "id": "wrap", "label": "Wrap", "required": True, "options": [{"id": "paper", "label": "Paper", "price": 2}, {"id": "box", "label": "Box", "price": 4}]},
        ]}
        customization, _ = normalize_customization(raw)
        base_variants = [
            {"id": "priced", "sku": "PRICED", "sourceAsin": "B012345678", "options": {"Size": "Queen"}, "price": {"raw": "$20.00", "amount": 20, "currency": "USD"}, "surcharge": None, "metadata": {}},
            {"id": "missing", "sku": "MISSING", "sourceAsin": "B012345679", "options": {"Size": "King"}, "price": None, "surcharge": None, "metadata": {}},
        ]
        first = expand_paid_variants(base_variants, customization)
        second = expand_paid_variants(base_variants, customization)
        self.assertEqual(len(first), 8)
        self.assertEqual([variant["id"] for variant in first], [variant["id"] for variant in second])
        self.assertEqual(first[0]["price"]["amount"], 22)
        self.assertTrue(all("listPrice" not in variant for variant in first))
        self.assertTrue(all(variant["price"] is None for variant in first[4:]))
        self.assertTrue(all(len(variant["metadata"]["paidOptions"]) == 2 for variant in first))

    def test_expand_paid_variants_respects_conditional_rules_and_excludes_inapplicable_branches(self) -> None:
        customization = {
            "pricing": {
                "paidOptionGroups": [
                    {
                        "id": "quilt_thick_twin",
                        "label": "Thicker Quilt Upgrade",
                        "required": False,
                        "options": [
                            {"id": "std", "label": "Standard", "price": money(0)},
                            {"id": "up_twin", "label": "Thicker Twin (+$20)", "price": money(20)},
                        ],
                    },
                    {
                        "id": "pillowcases",
                        "label": "Pillowcases",
                        "required": False,
                        "options": [
                            {"id": "p0", "label": "No Pillowcases", "price": money(0)},
                            {"id": "p1", "label": "1 Pillowcase (+$10)", "price": money(10)},
                            {"id": "p2", "label": "2 Pillowcases (+$20)", "price": money(20)},
                        ],
                    },
                ],
            },
            "conditionalRules": [
                {
                    "ownerComponentId": "quilt_thick_twin",
                    "dependentId": "type_choice",
                    "matcher": {"value": "Quilt"},
                },
                {
                    "ownerComponentId": "pillowcases",
                    "dependentId": "type_choice",
                    "matcher": {"value": "Quilt"},
                },
            ],
            "componentParent": {},
        }
        base_variants = [
            {
                "id": "fleece_twin",
                "sku": "FL-TW",
                "options": {"Type": "Fleece Blanket", "Size": "Twin"},
                "price": money(30),
            },
            {
                "id": "quilt_twin",
                "sku": "QT-TW",
                "options": {"Type": "Quilt", "Size": "Twin"},
                "price": money(60),
            },
        ]
        expanded = expand_paid_variants(base_variants, customization)
        # Fleece has 0 applicable paid groups -> 1 variant
        fleece_variants = [v for v in expanded if v["options"]["Type"] == "Fleece Blanket"]
        self.assertEqual(len(fleece_variants), 1)
        self.assertNotIn("Thicker Quilt Upgrade", fleece_variants[0]["options"])
        self.assertNotIn("Pillowcases", fleece_variants[0]["options"])

        # Quilt has 2 applicable groups (2 thickness * 3 pillowcases = 6 variants)
        quilt_variants = [v for v in expanded if v["options"]["Type"] == "Quilt"]
        self.assertEqual(len(quilt_variants), 6)
        self.assertEqual(len(expanded), 7)

    def test_expand_paid_variants_deduplicates_mutually_exclusive_same_label_groups(self) -> None:
        customization = {
            "pricing": {
                "paidOptionGroups": [
                    {
                        "id": "quilt_thick_throw",
                        "label": "Thicker Quilt Upgrade",
                        "required": False,
                        "options": [
                            {"id": "t0", "label": "Standard", "price": money(0)},
                            {"id": "t1", "label": "Thick Throw (+$15)", "price": money(15)},
                        ],
                    },
                    {
                        "id": "quilt_thick_twin",
                        "label": "Thicker Quilt Upgrade",
                        "required": False,
                        "options": [
                            {"id": "tw0", "label": "Standard", "price": money(0)},
                            {"id": "tw1", "label": "Thick Twin (+$20)", "price": money(20)},
                        ],
                    },
                    {
                        "id": "quilt_thick_full",
                        "label": "Thicker Quilt Upgrade",
                        "required": False,
                        "options": [
                            {"id": "fu0", "label": "Standard", "price": money(0)},
                            {"id": "fu1", "label": "Thick Full (+$25)", "price": money(25)},
                        ],
                    },
                ],
            },
            "conditionalRules": [],
            "componentParent": {},
        }
        base_variants = [
            {
                "id": "quilt_twin",
                "sku": "QT-TW",
                "options": {"Type": "Quilt", "Size": "Twin (68\" x 86\")"},
                "price": money(60),
            },
        ]
        expanded = expand_paid_variants(base_variants, customization)
        # Should only apply the Twin upgrade (2 options), NOT 2 * 2 * 2 = 8 variants!
        self.assertEqual(len(expanded), 2)
        prices = sorted([v["price"]["amount"] for v in expanded])
        self.assertEqual(prices, [60.0, 80.0])

    def test_expand_paid_variants_circuit_breaker_prevents_explosion(self) -> None:
        # Simulate runaway Cartesian product: 1 base variant * 11 * 3 * 2 * 2 * 2 * 2 * 2 * 5 * 3 = 15840
        customization = {
            "pricing": {
                "paidOptionGroups": [
                    {"id": f"group_{i}", "label": f"Option_{i}", "required": True, "options": [{"id": f"o_{i}_1", "label": "A", "price": money(1)}, {"id": f"o_{i}_2", "label": "B", "price": money(2)}]}
                    for i in range(8)  # 2^8 = 256 combinations > 100 max
                ],
            },
            "conditionalRules": [],
            "componentParent": {},
        }
        base_variants = [
            {"id": "b1", "sku": "B1", "options": {"Size": "Standard"}, "price": money(50)},
        ]
        warnings: list[str] = []
        expanded = expand_paid_variants(base_variants, customization, max_variants=100, warnings=warnings)
        # Should trip the safety cap (100) and preserve 1 base variant safely
        self.assertEqual(len(expanded), 1)
        self.assertEqual(expanded[0]["id"], "b1")
        self.assertTrue(any("variant explosion prevented" in w for w in warnings))

    def test_auto_split_and_jeminise_replace_variants_per_child(self) -> None:
        raw = {"components": [{"componentType": "TextInputComponent", "id": "name", "label": "Name"}, {"componentType": "OptionChooserComponent", "id": "free", "label": "Free", "options": [{"label": "A", "price": 0}]}]}
        customization, _ = normalize_customization(raw)
        family = {
            "parentAsin": "B012345678", "canonicalUrl": "https://www.amazon.com/dp/B012345678", "sourceTitle": "Bedding",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [source_variant("B012345678", "Ocean", "Twin", customization), source_variant("B012345679", "Forest", "Twin", customization)],
            "variantMatrix": {"dimensions": {"Design": ["Ocean", "Forest"], "Size": ["Twin"]}, "expectedCount": 2, "discoveredCount": 2, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(profile_slug="jeminise", apply_jeminise_preset=True), browser_pool=FakeBrowser(PRODUCT_HTML))
            products = crawler._products_from_family(family)
        self.assertEqual(len(products), 2)
        self.assertEqual([product["asin"] for product in products], ["B012345678", "B012345679"])
        self.assertEqual(products[0]["splitContext"]["attribute"], "Design")
        self.assertTrue(products[0]["title"].startswith("Bedding - "))
        self.assertTrue(all(product["preset"] == PRESET_ID and len(product["variants"]) == 47 for product in products))
        self.assertEqual(products[0]["customization"]["optionGroups"], [])
        self.assertEqual(products[0]["customizationAuditSource"]["optionGroups"][0]["id"], "free")
        self.assertEqual(products[0]["customizationAuditSource"]["textInputs"][0]["id"], "name")

    def test_split_products_use_only_their_source_variant_media(self) -> None:
        ocean = source_variant("B012345678", "Ocean", "Twin")
        forest = source_variant("B012345679", "Forest", "Twin")
        ocean["media"] = [{"url": "https://img/ocean.jpg", "kind": "image", "sourceAsin": ocean["asin"]}]
        forest["media"] = [{"url": "https://img/forest.jpg", "kind": "image", "sourceAsin": forest["asin"]}]
        family = {
            "parentAsin": "B0PARENT00", "canonicalUrl": "https://www.amazon.com/dp/B0PARENT00", "sourceTitle": "Blanket",
            "description": None, "bulletPoints": [],
            "media": [{"url": "https://img/parent.jpg", "kind": "image", "sourceAsin": "B0PARENT00"}],
            "sourceVariants": [ocean, forest],
            "variantMatrix": {"dimensions": {"Design": ["Ocean", "Forest"], "Size": ["Twin"]}, "expectedCount": 2, "discoveredCount": 2, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML))
            products = crawler._products_from_family(family)
        media_by_split = {product["splitContext"]["value"]: [media["url"] for media in product["media"]] for product in products}
        self.assertEqual(media_by_split["Ocean"], ["https://img/ocean.jpg"])
        self.assertEqual(media_by_split["Forest"], ["https://img/forest.jpg"])
        links_by_split = {product["splitContext"]["value"]: product["canonicalUrl"] for product in products}
        self.assertEqual(links_by_split["Ocean"], "https://www.amazon.com/dp/B012345678")
        self.assertEqual(links_by_split["Forest"], "https://www.amazon.com/dp/B012345679")
        self.assertTrue(all(product["parentAsin"] == "B0PARENT00" for product in products))

    def test_failed_split_child_does_not_display_parent_media(self) -> None:
        failed = source_variant("B012345679", "Forest", "Twin")
        failed["price"] = None
        failed["media"] = []
        failed["diagnostics"] = {"fetchMode": "failed"}
        family = {
            "parentAsin": "B0PARENT00", "canonicalUrl": "https://www.amazon.com/dp/B0PARENT00",
            "sourceTitle": "Blanket", "description": None, "bulletPoints": [],
            "media": [{"url": "https://img/ocean.jpg", "kind": "image", "sourceAsin": "B012345678"}],
            "sourceVariants": [source_variant("B012345678", "Ocean", "Twin"), failed],
            "variantMatrix": {"dimensions": {"Design": ["Ocean", "Forest"]}, "expectedCount": 2, "discoveredCount": 2, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http"},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML))
            products = crawler._products_from_family(family)
        failed_product = next(product for product in products if product["asin"] == failed["asin"])
        self.assertEqual(failed_product["media"], [])

    def test_child_fetches_share_one_network_capacity_across_families(self) -> None:
        class ConcurrentCrawler(ParentFamilyCrawler):
            def __init__(self, **kwargs: object) -> None:
                super().__init__(**kwargs)
                self.active = 0
                self.peak = 0
                self.lock = threading.Lock()

            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                with self.lock:
                    self.active += 1
                    self.peak = max(self.peak, self.active)
                try:
                    time.sleep(0.05)
                    parsed, diagnostics = super()._fetch_parsed(normalized)
                    parsed["asinOptions"] = {
                        f"B01234567{digit}": {"Design": f"Design {digit}"}
                        for digit in range(4, 9)
                    }
                    parsed["dimensions"] = {"Design": [f"Design {digit}" for digit in range(4, 9)]}
                    return parsed, diagnostics
                finally:
                    with self.lock:
                        self.active -= 1

        with tempfile.TemporaryDirectory() as directory:
            crawler = ConcurrentCrawler(
                root=Path(directory), settings=CrawlSettings(product_threads=2, variant_threads=8, browser_profiles=2),
                browser_pool=FakeBrowser(PRODUCT_HTML),
            )
            crawler.run(job_id="concurrency", sources=["B012345678", "B012345679"], write_export=False)
        self.assertLessEqual(crawler.peak, 2)

    def test_split_uses_actual_source_options_when_matrix_labels_are_inconsistent(self) -> None:
        first = source_variant("B012345678", "Ocean", "Twin")
        second = source_variant("B012345679", "Forest", "Twin")
        first["options"] = {"Size": "Ocean", "Color": "One Size"}
        second["options"] = {"Size": "Forest", "Color": "One Size"}
        family = {
            "parentAsin": "B0PARENT00",
            "canonicalUrl": "https://www.amazon.com/dp/B0PARENT00",
            "sourceTitle": "Tote",
            "description": None,
            "bulletPoints": [],
            "categories": [],
            "productDetails": {},
            "media": [],
            "sourceVariants": [first, second],
            # Amazon occasionally swaps the display-label/value arrays. The
            # source option map is authoritative for grouping final products.
            "variantMatrix": {
                "dimensions": {"Color": ["Ocean", "Forest"], "Size": ["One Size", "Ocean", "Forest"]},
                "expectedCount": 6,
                "discoveredCount": 2,
                "complete": False,
                "safetyCap": 500,
            },
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML))
            products = crawler._products_from_family(family)

        self.assertEqual([product["splitContext"]["value"] for product in products], ["Ocean", "Forest"])
        self.assertTrue(all(product["splitContext"]["attribute"] == "Size" for product in products))
        self.assertTrue(all(product["variantMatrix"]["complete"] for product in products))
        self.assertTrue(all(product["variantMatrix"]["dimensions"] == {"Color": ["One Size"]} for product in products))

    def test_product_rebuilds_customization_from_raw_cache_payload(self) -> None:
        raw = {"sellerConfigComponents": {"type": "OptionChooserComponent", "identifier": "finish", "label": "Finish", "options": [
            {"identifier": "plain", "label": "Plain", "additionalCost": {"amount": 0}},
            {"identifier": "gold", "label": "Gold", "additionalCost": {"amount": 5}},
        ]}}
        cached_variant = source_variant("B012345678", "Ocean", "Twin", {"pricingGroups": [], "fingerprint": "legacy"})
        cached_variant["customizationRaw"] = raw
        cached_variant["description"] = "Description from the child ASIN"
        cached_variant["bulletPoints"] = ["Child bullet"]
        family = {
            "parentAsin": "B012345678", "canonicalUrl": "https://www.amazon.com/dp/B012345678", "sourceTitle": "Cached",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [cached_variant],
            "variantMatrix": {"dimensions": {"Design": ["Ocean"], "Size": ["Twin"]}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "cache", "attempts": 0, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": True},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML))
            product = crawler._products_from_family(family)[0]
        self.assertEqual(product["customization"]["pricing"]["paidOptionGroups"][0]["id"], "finish")
        self.assertEqual(len(product["variants"]), 2)
        self.assertEqual(product["description"], "Description from the child ASIN")
        self.assertEqual(product["bulletPoints"], ["Child bullet"])
        self.assertEqual(product["sourceVariants"][0]["customizationFingerprint"], product["customization"]["fingerprint"])
        self.assertNotIn("customizationRaw", product)
        self.assertNotIn("customizationRaw", product["sourceVariants"][0])
        self.assertNotIn("customization", product["sourceVariants"][0])
        self.assertNotIn("customizationComplete", product["sourceVariants"][0])
        self.assertNotIn("diagnostics", product["sourceVariants"][0])

    def test_source_variant_keeps_structured_fetch_trace_for_debugging(self) -> None:
        variant = source_variant("B012345678", "Ocean", "Twin")
        variant["diagnostics"] = {
            "fetchMode": "failed",
            "attempts": 2,
            "captchaEncountered": True,
            "locationFallbackUsed": False,
            "matrixSwept": False,
            "cacheHit": False,
            "fetchTrace": {
                "http": [{"profile": "proxy-1", "outcome": "captcha"}],
                "playwright": [{"profile": "proxy-2", "outcome": "error"}],
            },
        }
        family = {
            "parentAsin": "B012345678", "canonicalUrl": "https://www.amazon.com/dp/B012345678", "sourceTitle": "Debug",
            "description": None, "bulletPoints": [], "categories": [], "productDetails": {}, "media": [],
            "sourceVariants": [variant],
            "variantMatrix": {"dimensions": {"Design": ["Ocean"], "Size": ["Twin"]}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML))
            product = crawler._products_from_family(family)[0]

        self.assertEqual(product["sourceVariants"][0]["diagnostics"]["fetchTrace"]["http"][0]["outcome"], "captcha")

    def test_jeminise_preset_is_exactly_47_variants(self) -> None:
        variants = build_jeminise_variants("B012345678")
        self.assertEqual(len(variants), 47)
        self.assertEqual(len({variant["sku"] for variant in variants}), 47)
        # Verify standardized option names matching store
        self.assertEqual(list(variants[0]["options"].keys()), ["Bedding Type", "Size", "Set Options"])
        # Verify sample values
        option_types = {v["options"]["Bedding Type"] for v in variants}
        self.assertEqual(option_types, {"Duvet Cover", "Quilt", "Comforter"})
        pillow_options = {v["options"]["Set Options"] for v in variants}
        self.assertIn("No Pillowcases", pillow_options)
        self.assertIn("2 Pillowcases + 1 Sheet", pillow_options)
        # Keep the established Jeminise storefront labels instead of Amazon's inch aliases.
        comforter_sizes = {
            v["options"]["Size"]
            for v in variants
            if v["options"]["Bedding Type"] == "Comforter"
        }
        self.assertEqual(
            comforter_sizes,
            {"Twin (173 x 218 cm)", "Full (200 x 230 cm)", "Queen (228 x 228 cm)", "King (228 x 264 cm)"}
        )

    def test_jeminise_blanket_preset_is_exactly_8_variants(self) -> None:
        variants = build_jeminise_blanket_variants("B0BB96K6H8")
        self.assertEqual(len(variants), 8)
        self.assertEqual(len({variant["sku"] for variant in variants}), 8)
        # Verify standardized option names
        self.assertEqual(set(variants[0]["options"].keys()), {"Material", "Size"})
        materials = {v["options"]["Material"] for v in variants}
        self.assertEqual(materials, {"Fleece", "Sherpa"})
        sizes = {v["options"]["Size"] for v in variants}
        self.assertEqual(sizes, {'40" x 30"', '50" x 40"', '60" x 50"', '80" x 60"'})
        # Verify SKU format matches sample
        skus = [v["sku"] for v in variants]
        self.assertIn("AMZ-B0BB96K6H8-BL-FL-4030", skus)
        self.assertIn("AMZ-B0BB96K6H8-BL-SH-8060", skus)
        # Keep crawler output aligned with the canonical Jeminise Shopify catalog prices.
        prices = {
            (variant["options"]["Material"], variant["options"]["Size"]): variant["price"]["amount"]
            for variant in variants
        }
        self.assertEqual(prices, {
            ("Fleece", '40" x 30"'): 26.90,
            ("Fleece", '50" x 40"'): 36.90,
            ("Fleece", '60" x 50"'): 46.90,
            ("Fleece", '80" x 60"'): 56.90,
            ("Sherpa", '40" x 30"'): 41.90,
            ("Sherpa", '50" x 40"'): 51.90,
            ("Sherpa", '60" x 50"'): 66.90,
            ("Sherpa", '80" x 60"'): 76.90,
        })
        self.assertTrue(all(variant["metadata"]["preset"] == "jeminise_blanket_v2" for variant in variants))

    def test_jeminise_preset_dispatch_by_product_type_and_title(self) -> None:
        # 1. Product type Blanket -> 8 variants
        blanket_v, b_id = build_jeminise_preset_variants("ASIN1", product_type="Blanket")
        self.assertEqual(len(blanket_v), 8)
        self.assertEqual(b_id, BLANKET_PRESET_ID)

        # 2. Product type Bedding -> 47 variants
        bedding_v, d_id = build_jeminise_preset_variants("ASIN2", product_type="Bedding")
        self.assertEqual(len(bedding_v), 47)
        self.assertEqual(d_id, BEDDING_PRESET_ID)

        # 3. Title with Blanket -> 8 variants
        t_blanket_v, tb_id = build_jeminise_preset_variants("ASIN3", title="Custom Fleece Throw Blanket")
        self.assertEqual(len(t_blanket_v), 8)
        self.assertEqual(tb_id, BLANKET_PRESET_ID)

        # 4. Title with Quilt Bedding -> 47 variants
        t_bedding_v, td_id = build_jeminise_preset_variants("ASIN4", title="Vintage Gothic Witch Quilt Bedding")
        self.assertEqual(len(t_bedding_v), 47)
        self.assertEqual(td_id, BEDDING_PRESET_ID)

    def test_jeminise_bedding_set_beats_generic_blanket_in_marketplace_title(self) -> None:
        title = "Custom Pickleball Art Bedding Set, Pickleball Team Bed Set Blanket Bedspread"
        variants, preset = build_jeminise_preset_variants("pickleball", title=title)
        self.assertEqual(preset, BEDDING_PRESET_ID)
        self.assertEqual(len(variants), 47)

    def test_jeminise_respects_explicit_type_and_flags_conflicting_automatic_evidence(self) -> None:
        title = "Duvet Cover Set or Fleece Throw Blanket with Custom Artwork"
        self.assertEqual(build_jeminise_preset_variants("conflict", title=title), ([], None))
        variants, preset = build_jeminise_preset_variants("override", product_type="Blanket", title=title)
        self.assertEqual(preset, BLANKET_PRESET_ID)
        self.assertEqual(len(variants), 8)
        self.assertEqual(build_jeminise_preset_variants("generic", title="Personalized Holiday Gift Blanket"), ([], None))

    def test_preaureum_waits_for_gallery_before_applying_a_handbag_table(self) -> None:
        family = cache_family()
        settings = CrawlSettings.from_api({"profileSlug": "preaurem", "useProductProfiles": True})
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=settings, browser_pool=FakeBrowser(PRODUCT_HTML))
            for title in ("Bible Cover Case with Strap", "Bible Bag Christian Cross Handbag"):
                family["sourceTitle"] = title
                product, = crawler._products_from_family(family)
                self.assertEqual(product.get("productProfileResolution"), "pending_ai")
                self.assertEqual(product["variants"], [])
                self.assertIsNone(product["preset"])
                self.assertTrue(product.get("sourceVariants"))
                self.assertFalse(product.get("syncBlockers"))

    def test_jeminise_ai_profiles_ignore_legacy_product_type_and_blanket_rules(self) -> None:
        family = cache_family()
        family["sourceTitle"] = "Vintage Quilt Bedding"
        settings = CrawlSettings.from_api({"profileSlug": "jeminise", "applyJeminisePreset": True,
                                           "useProductProfiles": True, "productType": "Bedding"})
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=settings, browser_pool=FakeBrowser(PRODUCT_HTML))
            bedding, = crawler._products_from_family(family)
            family["sourceTitle"] = "Fleece Throw Blanket"
            family["bulletPoints"] = ["Waterproof picnic mat"]
            mat, = crawler._products_from_family(family)
        self.assertEqual(bedding.get("productProfileResolution"), "pending_ai")
        self.assertEqual(bedding["variants"], [])
        self.assertEqual(mat.get("productProfileResolution"), "pending_ai")
        self.assertEqual(mat["variants"], [])
        self.assertFalse(mat.get("syncBlockers"))

    def test_jeminise_preserves_source_when_sold_formats_conflict(self) -> None:
        family = cache_family()
        family["sourceTitle"] = "Custom Duvet Cover Set or Sherpa Throw Blanket"
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(profile_slug="jeminise", apply_jeminise_preset=True),
                                    browser_pool=FakeBrowser(PRODUCT_HTML))
            product, = crawler._products_from_family(family)
        self.assertIsNone(product["preset"])
        self.assertEqual(product["variants"], [])
        self.assertEqual(product["sourceVariants"][0]["asin"], "B012345678")
        self.assertEqual(product.get("productProfileResolution"), "pending_ai")
        self.assertFalse(product.get("syncBlockers"))

    def test_versioned_cache_invalidates_incomplete_matrix(self) -> None:
        family = cache_family()
        family["variantMatrix"]["complete"] = False
        with tempfile.TemporaryDirectory() as directory:
            cache = RawFamilyCache(Path(directory))
            cache.save("B012345678", family)
            self.assertIsNone(cache.load("B012345678"))
            raw = json.loads(next(Path(directory).glob("*.json")).read_text(encoding="utf-8"))
            self.assertEqual(raw["schemaVersion"], CACHE_SCHEMA_VERSION)

    def test_negative_cache_expires_and_stays_separate_from_product_data(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            cache = RawFamilyCache(Path(directory))
            cache.save_failure("B012345678:90001:us-v1", status="temporarily_blocked", reason="captcha", retry_after_seconds=60)
            failure = cache.load_failure("B012345678:90001:us-v1")
            self.assertEqual(failure["status"], "temporarily_blocked")
            self.assertEqual(failure["reason"], "captcha")
            self.assertIsNone(cache.load("B012345678:90001:us-v1"))
            cache.save_failure("B012345679:90001:us-v1", status="network_error", reason="network_error", retry_after_seconds=-1)
            self.assertIsNone(cache.load_failure("B012345679:90001:us-v1"))
            cache.save("B012345678:90001:us-v1", {"variantMatrix": {"complete": True}, "customizationChecked": True})
            self.assertIsNone(cache.load_failure("B012345678:90001:us-v1"))

    def test_crawl_failure_reasons_have_distinct_retry_policies(self) -> None:
        self.assertEqual(classify_crawl_failure(RuntimeError("HTTP Error 404"))["status"], "network_error")
        self.assertTrue(classify_crawl_failure(RuntimeError("HTTP Error 404"))["retryable"])
        self.assertEqual(classify_crawl_failure(RuntimeError("Amazon CAPTCHA detected"))["reason"], "captcha")
        self.assertEqual(classify_crawl_failure(TimeoutError("timed out"))["status"], "network_error")
        self.assertEqual(classify_crawl_failure(ValueError("Amazon HTML does not contain a product title."))["status"], "parser_error")
        self.assertFalse(classify_crawl_failure(ValueError("Amazon HTML does not contain a product title."))["retryable"])
        self.assertEqual(classify_crawl_failure(RuntimeError("unexpected parser shape"))["status"], "parser_error")

    def test_partial_cache_keeps_successful_variants_for_resume(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            cache = RawFamilyCache(Path(directory))
            partial = cache_partial()
            cache.save_partial("B012345678:90001:us-v1", partial)
            self.assertEqual(cache.load_partial("B012345678:90001:us-v1"), partial)
            self.assertIsNone(cache.load("B012345678:90001:us-v1"))
            cache.save_partial("B012345679:90001:us-v1", partial, ttl_seconds=-1)
            self.assertIsNone(cache.load_partial("B012345679:90001:us-v1"))

    def test_partial_family_resumes_only_missing_child(self) -> None:
        class RecoveringCrawler(ParentFamilyCrawler):
            def __init__(self, **kwargs: object) -> None:
                super().__init__(**kwargs)
                self.fetches: list[str] = []
                self.should_fail = True

            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                self.fetches.append(normalized.asin)
                if normalized.asin == "B012345679" and self.should_fail:
                    raise TimeoutError("network timed out")
                return super()._fetch_parsed(normalized, require_price=require_price)

        with tempfile.TemporaryDirectory() as directory:
            crawler = RecoveringCrawler(root=Path(directory), settings=CrawlSettings(variant_threads=1), browser_pool=FakeBrowser(PRODUCT_HTML))
            normalized = normalize_amazon_input("B012345678")
            first = crawler._crawl_family(normalized)
            self.assertEqual(first["sourceVariants"][1]["diagnostics"]["fetchMode"], "failed")
            self.assertIsNotNone(crawler.cache.load_partial("B012345678:90001:us-v1"))
            crawler.should_fail = False
            crawler.cache.clear_failure("B012345679:90001:us-v1")
            second = crawler._crawl_family(normalized)
            self.assertEqual(crawler.fetches, ["B012345678", "B012345679", "B012345679"])
            self.assertTrue(all(variant["price"] is not None for variant in second["sourceVariants"]))
            self.assertIsNotNone(crawler.cache.load("B012345678:90001:us-v1", require_customization=True))

    def test_restart_after_child_crash_keeps_completed_family_work(self) -> None:
        class CrashingCrawler(ParentFamilyCrawler):
            def __init__(self, **kwargs: object) -> None:
                super().__init__(**kwargs)
                self.fetches: list[str] = []
                self.should_crash = True

            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                self.fetches.append(normalized.asin)
                if normalized.asin == "B012345679" and self.should_crash:
                    raise KeyboardInterrupt("agent terminated during child crawl")
                return super()._fetch_parsed(normalized, require_price=require_price)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            normalized = normalize_amazon_input("B012345678")
            first = CrashingCrawler(root=root, settings=CrawlSettings(variant_threads=1), browser_pool=FakeBrowser(PRODUCT_HTML))
            with self.assertRaises(KeyboardInterrupt):
                first._crawl_family(normalized)

            restarted = CrashingCrawler(root=root, settings=CrawlSettings(variant_threads=1), browser_pool=FakeBrowser(PRODUCT_HTML))
            restarted.should_crash = False
            family = restarted._crawl_family(normalized)

            self.assertEqual(restarted.fetches, ["B012345679"])
            self.assertTrue(all(variant["price"] is not None for variant in family["sourceVariants"]))
            self.assertIsNotNone(restarted.cache.load("B012345678:90001:us-v1", require_customization=True))

    def test_restart_after_last_child_skips_all_amazon_fetches(self) -> None:
        class RecordingCrawler(ParentFamilyCrawler):
            def __init__(self, **kwargs: object) -> None:
                super().__init__(**kwargs)
                self.fetches: list[str] = []

            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                self.fetches.append(normalized.asin)
                return super()._fetch_parsed(normalized, require_price=require_price)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            normalized = normalize_amazon_input("B012345678")
            first = RecordingCrawler(root=root, settings=CrawlSettings(variant_threads=1), browser_pool=FakeBrowser(PRODUCT_HTML))

            def crash_before_family_save(_cache_key: str, _family: dict) -> None:
                raise KeyboardInterrupt("agent terminated after last child")

            first.cache.save = crash_before_family_save
            with self.assertRaises(KeyboardInterrupt):
                first._crawl_family(normalized)

            restarted = RecordingCrawler(root=root, settings=CrawlSettings(variant_threads=1), browser_pool=FakeBrowser(PRODUCT_HTML))
            family = restarted._crawl_family(normalized)
            self.assertEqual(restarted.fetches, [])
            self.assertTrue(all(variant["price"] is not None for variant in family["sourceVariants"]))
            self.assertIsNone(restarted.cache.load_checkpoint("B012345678:90001:us-v1"))

    def test_checkpoint_recovers_after_torn_write_and_invalidation_removes_it(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            cache = RawFamilyCache(Path(directory))
            key = "B012345678:90001:us-v1"
            cache.append_checkpoint(key, "parent_complete", {"parent": {"asin": "B012345678"}, "diagnostics": {}})
            checkpoint_path = next(Path(directory).glob("checkpoint-*.jsonl"))
            with checkpoint_path.open("ab") as handle:
                handle.write(b'{"schemaVersion":\xc3')
            cache.append_checkpoint(key, "matrix_complete", {"asinOptions": {"B012345678": {}}, "dimensions": {}})

            restarted = RawFamilyCache(Path(directory))
            self.assertEqual(restarted.load_checkpoint(key)["matrix"]["asinOptions"], {"B012345678": {}})
            restarted.invalidate(key)
            self.assertIsNone(restarted.load_checkpoint(key))

    def test_incomplete_matrix_is_swept_again_after_restart(self) -> None:
        class IncompleteMatrixCrawler(ParentFamilyCrawler):
            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                parsed, diagnostics = super()._fetch_parsed(normalized, require_price=require_price)
                parsed["dimensions"]["Design"].append("Desert")
                return parsed, diagnostics

        class MatrixBrowser(FakeBrowser):
            def __init__(self) -> None:
                super().__init__(PRODUCT_HTML)
                self.sweeps = 0

            def sweep_variant_matrix(self, *_args: object, **_kwargs: object) -> list[str]:
                self.sweeps += 1
                return []

        with tempfile.TemporaryDirectory() as directory:
            browser = MatrixBrowser()
            root = Path(directory)
            settings = CrawlSettings(variant_threads=1)
            normalized = normalize_amazon_input("B012345678")
            IncompleteMatrixCrawler(root=root, settings=settings, browser_pool=browser)._crawl_family(normalized)
            IncompleteMatrixCrawler(root=root, settings=settings, browser_pool=browser)._crawl_family(normalized)
            self.assertEqual(browser.sweeps, 2)

    def test_restart_after_media_checkpoint_skips_completed_gallery(self) -> None:
        class GalleryBrowser(FakeBrowser):
            def __init__(self) -> None:
                super().__init__(PRODUCT_HTML)
                self.gallery_calls: list[str] = []

            def fetch_gallery(self, url: str, *, cancel_event: threading.Event | None = None) -> str:
                self.gallery_calls.append(url)
                return PRODUCT_HTML

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = CrawlSettings(variant_threads=1)
            normalized = normalize_amazon_input("B012345678")
            first = ParentFamilyCrawler(root=root, settings=settings, browser_pool=GalleryBrowser())
            append_checkpoint = first.cache.append_checkpoint

            def crash_before_customization(cache_key: str, stage: str, payload: dict) -> None:
                if stage == "customization_complete" and payload.get("asin") == "B012345678":
                    raise KeyboardInterrupt("agent terminated after media")
                append_checkpoint(cache_key, stage, payload)

            first.cache.append_checkpoint = crash_before_customization
            with self.assertRaises(KeyboardInterrupt):
                first._crawl_family(normalized)

            browser = GalleryBrowser()
            restarted = ParentFamilyCrawler(root=root, settings=settings, browser_pool=browser)
            restarted._crawl_family(normalized)
            self.assertNotIn("https://www.amazon.com/dp/B012345678", browser.gallery_calls)

    def test_restart_after_customization_checkpoint_skips_completed_child(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = CrawlSettings(variant_threads=1)
            normalized = normalize_amazon_input("B012345678")
            first = ParentFamilyCrawler(root=root, settings=settings, browser_pool=FakeBrowser(PRODUCT_HTML))
            append_checkpoint = first.cache.append_checkpoint

            def crash_before_child_complete(cache_key: str, stage: str, payload: dict) -> None:
                if stage == "child_complete" and payload.get("asin") == "B012345678":
                    raise KeyboardInterrupt("agent terminated after customization")
                append_checkpoint(cache_key, stage, payload)

            first.cache.append_checkpoint = crash_before_child_complete
            with self.assertRaises(KeyboardInterrupt):
                first._crawl_family(normalized)

            restarted = ParentFamilyCrawler(root=root, settings=settings, browser_pool=FakeBrowser(PRODUCT_HTML))
            resumed_stages: list[tuple[str, str]] = []
            restarted_append = restarted.cache.append_checkpoint

            def record_checkpoint(cache_key: str, stage: str, payload: dict) -> None:
                resumed_stages.append((stage, str(payload.get("asin") or "")))
                restarted_append(cache_key, stage, payload)

            restarted.cache.append_checkpoint = record_checkpoint
            restarted._crawl_family(normalized)
            self.assertIn(("child_complete", "B012345678"), resumed_stages)
            self.assertNotIn(("customization_complete", "B012345678"), resumed_stages)

    def test_failed_parent_uses_negative_cache_on_next_job(self) -> None:
        class BlockedCrawler(ParentFamilyCrawler):
            def __init__(self, **kwargs: object) -> None:
                super().__init__(**kwargs)
                self.fetch_count = 0

            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                self.fetch_count += 1
                raise RuntimeError("Amazon CAPTCHA detected")

        with tempfile.TemporaryDirectory() as directory:
            crawler = BlockedCrawler(root=Path(directory), settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML))
            first = crawler.run(job_id="first", sources=["B012345678"], write_export=False)
            second = crawler.run(job_id="second", sources=["B012345678"], write_export=False)
            self.assertEqual(crawler.fetch_count, 1)
            self.assertEqual(first["errors"][0]["status"], "temporarily_blocked")
            self.assertEqual(second["errors"][0]["reason"], "captcha")
            self.assertIn("retryAfter", second["errors"][0])

    def test_partial_parser_failure_keeps_products_and_is_not_retried(self) -> None:
        class BrokenChildCrawler(ParentFamilyCrawler):
            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                if normalized.asin == "B012345679":
                    raise ValueError("Amazon HTML does not contain a product title.")
                return super()._fetch_parsed(normalized, require_price=require_price)

        with tempfile.TemporaryDirectory() as directory:
            crawler = BrokenChildCrawler(root=Path(directory), settings=CrawlSettings(variant_threads=1), browser_pool=FakeBrowser(PRODUCT_HTML))
            output = crawler.run(job_id="partial-parser", sources=["B012345678"], write_export=False)
            self.assertEqual(output["status"], "partial")
            self.assertTrue(output["products"])
            self.assertEqual(output["errors"][0]["code"], "PARSER_ERROR")
            self.assertFalse(output["errors"][0]["retryable"])

    def test_mixed_child_failures_report_asins_and_retry_recoverable_child(self) -> None:
        class MixedFailureCrawler(ParentFamilyCrawler):
            def __init__(self, **kwargs: object) -> None:
                super().__init__(**kwargs)
                self.fetches: list[str] = []
                self.should_fail_network = True

            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                self.fetches.append(normalized.asin)
                if normalized.asin == "B012345679":
                    raise ValueError("Amazon HTML does not contain a product title.")
                if normalized.asin == "B012345680" and self.should_fail_network:
                    raise TimeoutError("network timed out")
                parsed, diagnostics = super()._fetch_parsed(normalized, require_price=require_price)
                parsed["dimensions"]["Design"].append("Desert")
                parsed["asinOptions"]["B012345680"] = {"Design": "Desert"}
                return parsed, diagnostics

        with tempfile.TemporaryDirectory() as directory:
            crawler = MixedFailureCrawler(root=Path(directory), settings=CrawlSettings(variant_threads=1), browser_pool=FakeBrowser(PRODUCT_HTML))
            first = crawler.run(job_id="mixed-first", sources=["B012345678"], write_export=False)
            self.assertEqual(first["status"], "partial")
            self.assertEqual(first["completedAsins"], ["B012345678"])
            self.assertEqual(first["failedAsins"], ["B012345679", "B012345680"])
            self.assertEqual(first["retryableAsins"], ["B012345680"])
            self.assertEqual(first["nonRetryableAsins"], ["B012345679"])
            self.assertTrue(first["errors"][0]["retryable"])
            self.assertEqual(first["errors"][0]["retryableAsins"], ["B012345680"])
            partial = crawler.cache.load_partial("B012345678:90001:us-v1")
            self.assertEqual(partial["completedAsins"], ["B012345678"])
            self.assertEqual(partial["failedAsins"], ["B012345679", "B012345680"])
            self.assertEqual(partial["completedAsins"], first["completedAsins"])
            self.assertEqual(partial["failedAsins"], first["failedAsins"])

            crawler.should_fail_network = False
            crawler.cache.clear_failure("B012345680:90001:us-v1")
            second = crawler.run(job_id="mixed-second", sources=["B012345678"], write_export=False)
            self.assertEqual(second["completedAsins"], ["B012345678", "B012345680"])
            self.assertEqual(second["failedAsins"], ["B012345679"])
            self.assertEqual(second["retryableAsins"], [])
            self.assertEqual(second["nonRetryableAsins"], ["B012345679"])
            self.assertFalse(second["errors"][0]["retryable"])
            self.assertEqual(crawler.cache.load_partial("B012345678:90001:us-v1")["completedAsins"], ["B012345678", "B012345680"])
            self.assertEqual(crawler.fetches, ["B012345678", "B012345679", "B012345680", "B012345680"])

    def test_gallery_failure_blocks_publishing_incomplete_product(self) -> None:
        product = {
            "variantMatrix": {"complete": True},
            "sourceVariants": [{"price": {"amount": 20}, "warnings": ["Full gallery browser fallback failed"]}],
        }
        self.assertIn("media_incomplete", AmazonCrawler._product_publish_blockers(product))

    def test_cache_invalidates_media_from_pre_hires_schema(self) -> None:
        family = {
            "variantMatrix": {"complete": True},
            "customizationChecked": True,
            "media": [{"url": "https://m.media-amazon.com/video.mp4", "kind": "video"}],
        }
        with tempfile.TemporaryDirectory() as directory:
            cache = RawFamilyCache(Path(directory))
            cache.save("B012345678", family)
            cache_path = next(Path(directory).glob("*.json"))
            raw = json.loads(cache_path.read_text(encoding="utf-8"))
            raw["schemaVersion"] = 6
            cache_path.write_text(json.dumps(raw), encoding="utf-8")

            self.assertIsNone(cache.load("B012345678", require_customization=True))

    def test_complete_matrix_does_not_make_failed_child_a_valid_product_cache(self) -> None:
        family = {
            "variantMatrix": {"complete": True}, "customizationChecked": True,
            "sourceVariants": [{"asin": "B012345679", "price": None, "diagnostics": {"fetchMode": "failed"}}],
        }
        with tempfile.TemporaryDirectory() as directory:
            cache = RawFamilyCache(Path(directory))
            cache.save("B012345678", family)
            self.assertIsNone(cache.load("B012345678", require_customization=True))

    def test_cache_clear_removes_only_amazon_cache_files(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            cache_directory = Path(directory)
            cache = RawFamilyCache(cache_directory)
            cache.save("B012345678", {"variantMatrix": {"complete": True}})
            cache.save_failure("B012345679", status="temporarily_blocked", reason="captcha", retry_after_seconds=60)
            cache.save_partial("B012345680", {"parent": {}, "family": {}})
            unrelated = cache_directory / "keep.txt"
            unrelated.write_text("keep", encoding="utf-8")
            result = cache.clear()
            self.assertEqual(result["removedFiles"], 3)
            self.assertGreater(result["removedBytes"], 0)
            self.assertTrue(unrelated.is_file())
            self.assertEqual(list(cache_directory.glob("family-*.json")), [])

    def test_price_inference_requires_one_consensus_price(self) -> None:
        priced = source_variant("B012345678", "Ocean", "Twin")
        missing = source_variant("B012345679", "Ocean", "Twin")
        missing["price"] = None
        AmazonCrawler._infer_consensus_prices([priced, missing])
        self.assertEqual(missing["price"]["amount"], 20.0)
        self.assertTrue(missing["priceInference"]["isInferred"])
        self.assertEqual(missing["priceInference"]["sourceAsins"], ["B012345678"])

    def test_malformed_customization_warns_without_dropping_product(self) -> None:
        normalized, warnings = normalize_customization("not-json")
        self.assertIsNone(normalized)
        self.assertTrue(warnings)
        self.assertIsNone(remove_option_choosers(None))

    def test_partial_batch_isolates_invalid_input_and_writes_atomic_export(self) -> None:
        family = {
            "parentAsin": "B012345678", "canonicalUrl": "https://www.amazon.com/dp/B012345678", "sourceTitle": "Bedding",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [
                source_variant("B012345678", "Ocean", "Twin"),
                source_variant("B012345679", "Forest", "Twin"),
            ],
            "variantMatrix": {"dimensions": {"Design": ["Ocean", "Forest"], "Size": ["Twin"]}, "expectedCount": 2, "discoveredCount": 2, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            crawler = FixtureCrawler(family, root=root, settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML))
            output = crawler.run(job_id="test-job", sources=["https://etsy.com/listing/1", "B012345678"])
            export_path = root / "exports" / output["exportFilename"]
            self.assertTrue(export_path.is_file())
            exported = json.loads(export_path.read_text(encoding="utf-8"))
            self.assertEqual(exported["jobId"], "test-job")
            self.assertEqual(list((root / "exports").glob("*.tmp")), [])
        self.assertEqual(output["status"], "partial")
        self.assertEqual(output["errors"][0]["status"], "invalid_asin")
        self.assertFalse(output["errors"][0]["retryable"])
        self.assertEqual(output["statistics"]["rejectedInputs"], 1)
        self.assertEqual(len(output["products"]), 2)

    def test_cancelled_batch_does_not_write_export(self) -> None:
        cancel_event = threading.Event()
        cancel_event.set()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            crawler = FixtureCrawler({}, root=root, settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML), cancel_event=cancel_event)
            output = crawler.run(job_id="cancelled-job", sources=["B012345678"])
            self.assertIsNone(output["exportFilename"])
            self.assertFalse((root / "exports").exists())
        self.assertEqual(output["status"], "cancelled")

    def test_distributed_mode_reports_each_input_without_writing_export(self) -> None:
        family = {
            "parentAsin": "B012345678", "canonicalUrl": "https://www.amazon.com/dp/B012345678", "sourceTitle": "Bedding",
            "description": None, "bulletPoints": [], "media": [],
            "sourceVariants": [source_variant("B012345678", "Ocean", "Twin")],
            "variantMatrix": {"dimensions": {"Design": ["Ocean"], "Size": ["Twin"]}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        callbacks: list[dict[str, object]] = []
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            crawler = FixtureCrawler(family, root=root, settings=CrawlSettings(), browser_pool=FakeBrowser(PRODUCT_HTML))

            output = crawler.run(
                job_id="distributed-job",
                sources=["B012345678"],
                on_input_complete=callbacks.append,
                write_export=False,
            )

            self.assertFalse((root / "exports").exists())
        self.assertIsNone(output["exportFilename"])
        self.assertEqual(len(callbacks), 1)
        self.assertEqual(callbacks[0]["asin"], "B012345678")
        self.assertEqual(callbacks[0]["status"], "completed")
        self.assertEqual(len(callbacks[0]["products"]), 1)

    def test_product_callback_is_forwarded_before_input_completion(self) -> None:
        family = {
            "parentAsin": "B012345678", "canonicalUrl": "https://www.amazon.com/dp/B012345678", "sourceTitle": "Bedding",
            "description": None, "bulletPoints": [], "categories": [], "productDetails": {}, "media": [],
            "sourceVariants": [source_variant("B012345678", "Ocean", "Twin")],
            "variantMatrix": {"dimensions": {"Design": ["Ocean"], "Size": ["Twin"]}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }

        class StreamingFixtureCrawler(FixtureCrawler):
            def _crawl_family(self, normalized, on_product_complete=None):
                crawled = super()._crawl_family(normalized)
                if on_product_complete is not None:
                    on_product_complete(
                        self._products_from_family(
                            crawled,
                            split_attribute_override="Design",
                        )[0]
                    )
                return crawled

        callback_order: list[str] = []
        with tempfile.TemporaryDirectory() as directory:
            crawler = StreamingFixtureCrawler(
                family,
                root=Path(directory),
                settings=CrawlSettings(),
                browser_pool=FakeBrowser(PRODUCT_HTML),
            )
            crawler.run(
                job_id="streaming-job",
                sources=["B012345678"],
                on_product_complete=lambda payload: callback_order.append(f"product:{payload['product']['sourceKey']}"),
                on_input_complete=lambda _payload: callback_order.append("input"),
                write_export=False,
            )

        self.assertEqual(callback_order[0], "product:amazon:B012345678:design:ocean")
        self.assertEqual(callback_order[-1], "input")

    def test_split_group_is_emitted_while_a_different_group_is_still_crawling(self) -> None:
        ocean_emitted = threading.Event()
        forest_finished_before_ocean = False

        class ConcurrentGroupCrawler(AmazonCrawler):
            def _fetch_parsed(self, normalized: NormalizedInput, *, require_price: bool = True) -> tuple[dict, dict]:
                nonlocal forest_finished_before_ocean
                options_by_asin = {
                    "B012345678": {"Design": "Ocean", "Size": "Twin"},
                    "B012345679": {"Design": "Forest", "Size": "Twin"},
                }
                if normalized.asin == "B012345679":
                    forest_finished_before_ocean = not ocean_emitted.wait(timeout=1)
                parsed = {
                    "asin": normalized.asin,
                    "parentAsin": "B0PARENT00",
                    "url": normalized.canonical_url,
                    "title": "Bedding",
                    "description": None,
                    "bulletPoints": [],
                    "categories": [],
                    "productDetails": {},
                    "price": {"raw": "$20.00", "amount": 20.0, "currency": "USD"},
                    "media": [],
                    "dimensions": {"Design": ["Ocean", "Forest"], "Size": ["Twin"]},
                    "asinOptions": options_by_asin,
                    "customizationRaw": None,
                    "customizationWarnings": [],
                    "customizationFormUrl": None,
                }
                diagnostics = {
                    "fetchMode": "http", "attempts": 1, "captchaEncountered": False,
                    "locationFallbackUsed": False, "amazonZip": "10001", "usProfileApplied": True,
                    "matrixSwept": False, "cacheHit": False,
                }
                return parsed, diagnostics

        emitted: list[str] = []
        with tempfile.TemporaryDirectory() as directory:
            crawler = ConcurrentGroupCrawler(
                root=Path(directory),
                settings=CrawlSettings(variant_threads=2),
                browser_pool=FakeBrowser(PRODUCT_HTML),
            )

            def product_completed(product: dict[str, object]) -> None:
                emitted.append(str(product["sourceKey"]))
                if str(product["sourceKey"]).endswith(":ocean"):
                    ocean_emitted.set()

            crawler._crawl_family(
                normalize_amazon_input("B012345678"),
                on_product_complete=product_completed,
            )

        self.assertIn("amazon:B0PARENT00:design:ocean", emitted)
        self.assertFalse(forest_finished_before_ocean)

    def test_incomplete_or_priceless_product_is_blocked_from_live_publish(self) -> None:
        product = {
            "variantMatrix": {"complete": False},
            "sourceVariants": [{"price": None, "warnings": []}],
        }
        self.assertEqual(
            AmazonCrawler._product_publish_blockers(product),
            ["variant_matrix_incomplete", "price_missing"],
        )

    def test_sparse_family_is_complete_when_every_discovered_split_is_publishable(self) -> None:
        variants = [
            {
                **source_variant(f"B01234567{index}", f"Design {index}", "One"),
                "customizationComplete": True,
                "diagnostics": {"fetchMode": "http"},
            }
            for index in range(1, 4)
        ]
        family = {
            "parentAsin": "B0PARENT00",
            "sourceVariants": variants,
            "variantMatrix": {
                "dimensions": {
                    "Design": ["Design 1", "Design 2", "Design 3"],
                    "Number of Items": ["One", "Two", "Three"],
                },
                "expectedCount": 9,
                "discoveredCount": 3,
                "complete": False,
                "safetyCap": 500,
            },
        }
        products = [
            {
                "variantMatrix": {"complete": True},
                "sourceVariants": [variant],
                "warnings": [],
            }
            for variant in variants
        ]
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(
                root=Path(directory),
                settings=CrawlSettings(),
                browser_pool=FakeBrowser(PRODUCT_HTML),
            )

            self.assertFalse(crawler._family_requires_partial_failure(family, products))

        products[0]["sourceVariants"][0]["price"] = None
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(
                root=Path(directory),
                settings=CrawlSettings(),
                browser_pool=FakeBrowser(PRODUCT_HTML),
            )

            self.assertTrue(crawler._family_requires_partial_failure(family, products))

    def test_chillgen_six_des_presets_match_exact_labels_and_prices(self) -> None:
        from engine.variant_presets import (
            CHILLGEN_DOORMAT_PRESET_ID,
            CHILLGEN_HALLWAY_RUNNER_PRESET_ID,
            CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
            CHILLGEN_RECT_RUG_PRESET_ID,
            CHILLGEN_ROUND_RUG_PRESET_ID,
            CHILLGEN_SHAPED_RUG_PRESET_ID,
            CHILLGEN_SIZE_OPTION,
            build_chillgen_variants,
        )

        expected = {
            CHILLGEN_RECT_RUG_PRESET_ID: [
                ("X-Small: 2x3ft", 31.90),
                ("Small: 3x5ft", 66.90),
                ("Medium: 4x6ft", 101.90),
                ("Large: 5x8ft", 136.90),
            ],
            CHILLGEN_ROUND_RUG_PRESET_ID: [
                ("2x2 ft - XS", 30.90),
                ("3x3 ft - S", 54.90),
                ("4x4 ft - M", 64.90),
                ("5x5 ft - L", 94.90),
                ("6x6 ft - XL", 124.90),
            ],
            CHILLGEN_SHAPED_RUG_PRESET_ID: [
                ('XS (18"x18")', 24.90),
                ('S (24"x24")', 31.90),
                ('M (36"x36")', 53.90),
                ('L (48"x48")', 63.90),
                ('XL (60"x60")', 93.90),
                ('2XL (72"x72")', 123.90),
            ],
            CHILLGEN_KITCHEN_RUNNER_PRESET_ID: [
                ('XS - 20"x31"', 30.90),
                ('S - 20"x48"', 38.90),
                ('M - 20"x60"', 44.90),
                ('L - 24"x60"', 50.90),
                ("Rug Set 1 (XS + M)", 71.90),
                ("Rug Set 2 (XS + L)", 76.90),
            ],
            CHILLGEN_HALLWAY_RUNNER_PRESET_ID: [
                ("2x6 ft (Runner)", 54.90),
                ("2x8 ft (Runner)", 69.90),
                ("2x10 ft (Runner)", 84.90),
            ],
            CHILLGEN_DOORMAT_PRESET_ID: [
                ('Small: 24"x16"', 25.90),
                ('Medium: 32"x20"', 29.90),
                ('Large: 36"x24"', 34.90),
            ],
        }
        for preset_id, expected_rows in expected.items():
            variants = build_chillgen_variants("B0CHILL001", preset_id)
            actual_rows = [(v["options"][CHILLGEN_SIZE_OPTION], v["price"]["amount"]) for v in variants]
            self.assertEqual(actual_rows, expected_rows)
            self.assertTrue(all(v["sourceAsin"] is None for v in variants))
            self.assertTrue(all(v["metadata"]["preset"] == preset_id for v in variants))

    def test_chillgen_coir_only_for_door_mats(self) -> None:
        from engine.variant_presets import build_chillgen_preset_variants
        for title in ("Jenaai Faux Coir Doormat with Non Slip TPR Backing", "Natural Coconut Fiber Welcome Mat", "Coir Look Door Mat"):
            rows, preset, _ = build_chillgen_preset_variants("B0HC9QX12C", title=title)
            self.assertEqual(preset, "chillgen_coir_doormat_v1")
            self.assertEqual([v["price"]["amount"] for v in rows], [35.9, 50.9, 65.9])
        for title in ("Coconut Design Doormat", "Brown Welcome Mat", "Coir Brush for Cleaning Doormat"):
            self.assertEqual(build_chillgen_preset_variants("A", title=title)[1], "chillgen_doormat_v1")
        self.assertEqual(build_chillgen_preset_variants("A", title="Coir Round Area Rug")[1], "chillgen_round_rug_v1")

    def test_chillgen_auto_detection_and_fail_closed_ambiguity(self) -> None:
        from engine.variant_presets import (
            CHILLGEN_DOORMAT_PRESET_ID,
            CHILLGEN_HALLWAY_RUNNER_PRESET_ID,
            CHILLGEN_KITCHEN_RUNNER_PRESET_ID,
            CHILLGEN_RECT_RUG_PRESET_ID,
            CHILLGEN_ROUND_RUG_PRESET_ID,
            CHILLGEN_SHAPED_RUG_PRESET_ID,
            build_chillgen_preset_variants,
        )

        # Operator override always wins
        _, preset, ambiguous = build_chillgen_preset_variants("B01", product_type="Shaped Area Rug", title="Generic Rug")
        self.assertEqual(preset, CHILLGEN_SHAPED_RUG_PRESET_ID)
        self.assertEqual(ambiguous, [])

        # Clear auto-detection cases
        _, preset, _ = build_chillgen_preset_variants(
            "B02", title="Boho Forest Area Rug for Living Room",
            source_variants=[{"options": {"Size": "3x5 ft"}}, {"options": {"Size": "5x8 ft"}}],
        )
        self.assertEqual(preset, CHILLGEN_RECT_RUG_PRESET_ID)

        _, preset, _ = build_chillgen_preset_variants("B03", title="Moon Phase Round Area Rug", product_details={"Shape": "Round"})
        self.assertEqual(preset, CHILLGEN_ROUND_RUG_PRESET_ID)

        _, preset, _ = build_chillgen_preset_variants("B04", title="Anime Cat Die-Cut Tufted Area Rug")
        self.assertEqual(preset, CHILLGEN_SHAPED_RUG_PRESET_ID)

        _, preset, _ = build_chillgen_preset_variants("B05", title="2 Piece Kitchen Rugs and Mats Non Slip")
        self.assertEqual(preset, CHILLGEN_KITCHEN_RUNNER_PRESET_ID)

        _, preset, _ = build_chillgen_preset_variants(
            "B06", title="Floral Runner Rug",
            source_variants=[{"options": {"Size": "2x8 ft"}}],
        )
        self.assertEqual(preset, CHILLGEN_HALLWAY_RUNNER_PRESET_ID)

        _, preset, _ = build_chillgen_preset_variants("B07", title="Personalized Welcome Doormat Front Door Mat")
        self.assertEqual(preset, CHILLGEN_DOORMAT_PRESET_ID)

        # Ambiguous cases must fail closed
        variants, preset, ambiguous = build_chillgen_preset_variants(
            "B08", title="Cute Cat Tufted Area Rug",
            source_variants=[{"options": {"Size": '24"x24"'}}, {"options": {"Size": '36"x36"'}}],
        )
        self.assertEqual((variants, preset), ([], None))
        self.assertEqual(len(ambiguous), 2)

        variants, preset, ambiguous = build_chillgen_preset_variants("B09", title="Boho Runner Rug")
        self.assertEqual((variants, preset), ([], None))
        self.assertEqual(len(ambiguous), 2)

    def test_chillgen_separates_product_identity_from_secondary_uses(self):
        from engine.variant_presets import (
            build_chillgen_preset_variants, CHILLGEN_ROUND_RUG_PRESET_ID,
            CHILLGEN_RECT_RUG_PRESET_ID, CHILLGEN_DOORMAT_PRESET_ID,
        )
        cases = [
            ("Round Rug Suitable for Bedroom Kitchen Door Mat", ["Soft round area rugs"], {}, CHILLGEN_ROUND_RUG_PRESET_ID),
            ("Dragon Area Rug, Nursery Door Mat", ["Available sizes: 3x5 ft, 4x6 ft"], {}, CHILLGEN_RECT_RUG_PRESET_ID),
            ("Doormat Custom Name Floor Door Mat Area Rug for Entrance", ["Entrance doormat"], {}, CHILLGEN_DOORMAT_PRESET_ID),
            ("Round Rug Suitable for a Door Mat", ["Available sizes: 2, 3, 5, 7 ft"], {}, CHILLGEN_ROUND_RUG_PRESET_ID),
            ("Round Rug Suitable for a Door Mat", [], {"Shape": "Round"}, CHILLGEN_ROUND_RUG_PRESET_ID),
            ("Round Rug Doormat Set", ["Soft round rug"], {}, None),
            ("Door Mat Kitchen Rug Bath Mat", ["Absorbent diatomaceous earth bath mat"], {}, None),
            ("Round Rug Suitable for Bedroom Door Mat", ["Soft round rug"], {"Shape": "Rectangular"}, None),
            ("Round Rug and Doormat Set", ["A soft round rug"], {}, None),
        ]
        for title, bullets, details, expected in cases:
            with self.subTest(title=title):
                _, preset, _ = build_chillgen_preset_variants("group", title=title, bullet_points=bullets, product_details=details)
                self.assertEqual(preset, expected)

    def test_chillgen_profile_strips_variant_choosers_but_keeps_free_personalization(self) -> None:
        raw_customization = {
            "customizationData": {
                "children": [
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "rug-size-chooser",
                        "label": "Choose Your Rug Size",
                        "options": [
                            {"identifier": "sz-1", "label": "3x5ft", "additionalCost": {"amount": 20.0}},
                            {"identifier": "sz-2", "label": "5x8ft", "additionalCost": {"amount": 50.0}},
                        ],
                    },
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "backing-chooser",
                        "label": "Choose Backing",
                        "options": [
                            {"identifier": "bk-1", "label": "Non-Slip Backing"},
                            {"identifier": "bk-2", "label": "Rubber Backing"},
                        ],
                    },
                    {
                        "type": "OptionChooserComponent",
                        "identifier": "font-size-chooser",
                        "label": "Font Size",
                        "options": [
                            {"identifier": "fs-1", "label": "Small Text"},
                            {"identifier": "fs-2", "label": "Large Text"},
                        ],
                    },
                    {
                        "type": "TextInputComponent",
                        "identifier": "family-name",
                        "label": "Enter Family Name",
                        "required": True,
                    },
                ],
                "conditionalRules": [
                    {
                        "ownerComponentId": "family-name",
                        "dependentId": "family-name",
                        "matcher": {"componentIdentifier": "rug-size-chooser", "choiceIds": ["sz-1"]},
                    }
                ],
            }
        }
        variant = {
            **source_variant("B0CHILL101", None, '24"x16"'),
            "options": {"Size": '24"x16"'},
            "customizationRaw": raw_customization,
        }
        family = {
            "parentAsin": "B0CHILL100",
            "canonicalUrl": "https://www.amazon.com/dp/B0CHILL101",
            "sourceTitle": "Personalized Family Welcome Doormat",
            "description": None,
            "bulletPoints": [],
            "categories": ["Patio, Lawn & Garden", "Doormats"],
            "productDetails": {},
            "media": [],
            "sourceVariants": [variant],
            "variantMatrix": {"dimensions": {"Size": ['24"x16"']}, "expectedCount": 1, "discoveredCount": 1, "complete": True, "safetyCap": 500},
            "diagnostics": {"fetchMode": "http", "attempts": 1, "captchaEncountered": False, "locationFallbackUsed": False, "matrixSwept": False, "cacheHit": False},
        }
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(
                root=Path(directory),
                settings=CrawlSettings.from_api({"profileSlug": "chillgen"}),
                browser_pool=FakeBrowser(PRODUCT_HTML),
            )
            products = crawler._products_from_family(family)

        self.assertEqual(len(products), 1)
        product = products[0]
        self.assertEqual(product["preset"], "chillgen_doormat_v1")
        self.assertEqual(len(product["variants"]), 3)
        self.assertEqual(product["variants"][0]["options"], {"Choose Your Size": 'Small: 24"x16"'})
        self.assertEqual(product["variants"][0]["price"]["amount"], 25.90)
        customization = product["customization"]
        self.assertEqual([g["label"] for g in customization["optionGroups"]], ["Font Size"])
        self.assertEqual([t["label"] for t in customization["textInputs"]], ["Enter Family Name"])
        self.assertEqual(customization["pricing"]["paidOptionGroups"], [])
        self.assertEqual(customization["conditionalRules"], [])


if __name__ == "__main__":
    unittest.main()
