import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from engine.amazon_buying_options import OfferUnconfirmed, SellerOffer, no_eligible_offer
from engine.amazon_locale import html_is_location_blocked
from engine.crawler_core import AmazonCrawler, CrawlSettings, normalize_amazon_input, parse_product_html
from engine.distributed.retry_taxonomy import classify_task_error
from engine.tests.test_product_unavailable import PageBrowser, PageFetcher, product_html


ASIN = "B012345678"
SIBLING = "B012345679"
CHOICES = '<div id="desktop_buybox"><a id="buybox-see-all-buying-choices">See All Buying Options</a></div>'
TILE = '<div id="twister"><span class="priceToPay"><span class="a-offscreen">$12.00</span></span></div>'
LOCATION = '<div id="glow-ingress-line2">Los Angeles 90001</div>'
PAGE = product_html(ASIN, availability="", extra=LOCATION + CHOICES + TILE)
FORM = "https://www.amazon.com/customization/form?asin=" + ASIN


class BuyingOptionsTests(unittest.TestCase):
    def test_generic_http_failure_keeps_normal_browser_recovery_until_a_seller_drawer_is_seen(self):
        direct_page = product_html(ASIN, availability="In Stock", price='<span class="a-offscreen">$29.50</span>')
        for page, expected_price, expected_lookups in [(direct_page, 29.50, 0), (PAGE, 84.99, 1)]:
            with self.subTest(price=expected_price), tempfile.TemporaryDirectory() as directory:
                browser = PageBrowser(page)
                browser.profiles = 1
                browser.fetch_variant_offer = Mock(return_value=(PAGE, SellerOffer("$84.99", "$7.98", FORM)))
                crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(),
                                        fetcher=PageFetcher("<html></html>"), browser_pool=browser)
                parsed, _ = crawler._fetch_parsed(normalize_amazon_input(ASIN))
                self.assertEqual(parsed["price"]["amount"], expected_price)
                self.assertEqual(browser.calls, 1)
                self.assertEqual(browser.fetch_variant_offer.call_count, expected_lookups)

    def test_swatch_price_is_not_the_selling_price_and_alternate_offers_are_not_a_zip_error(self):
        parsed = parse_product_html(PAGE, ASIN, "https://www.amazon.com/dp/" + ASIN)
        self.assertIsNone(parsed["price"])
        self.assertFalse(parsed["productUnavailable"])
        self.assertFalse(html_is_location_blocked(PAGE.replace(TILE, "No featured offers available")))
        other_zip = product_html(ASIN, availability="In Stock", price='<span class="a-offscreen">$20.99</span>',
                                 extra=LOCATION.replace("90001", "10001"))
        self.assertIsNone(parse_product_html(other_zip, ASIN, "https://www.amazon.com/dp/" + ASIN, expected_zip="90001")["price"])

    def test_seller_lookup_retries_only_an_inconclusive_read_and_keeps_delivery_separate(self):
        from engine.retry_policy import FetchFailure
        with tempfile.TemporaryDirectory() as directory:
            browser = PageBrowser(PAGE)
            lookup = Mock(side_effect=[OfferUnconfirmed("Danh sách chưa tải."), (PAGE, SellerOffer("$84.99", "$7.98", FORM))])
            browser.fetch_variant_offer = lookup
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), fetcher=PageFetcher(PAGE), browser_pool=browser)
            parsed, diagnostics = crawler._fetch_parsed(normalize_amazon_input(ASIN))
            self.assertEqual(lookup.call_count, 2)
            self.assertEqual(parsed["price"]["amount"], 84.99)
            self.assertEqual(parsed["customizationFormUrl"], FORM)
            self.assertEqual(diagnostics["fetchTrace"]["playwright"][-1]["offerShipping"], "$7.98")
            lookup.reset_mock(side_effect=True)
            lookup.side_effect = no_eligible_offer(ASIN, "90001")
            with self.assertRaises(FetchFailure):
                crawler._fetch_parsed(normalize_amazon_input(ASIN))
            self.assertEqual(lookup.call_count, 1)

    def test_stalled_seller_lookup_marks_only_the_offer_unconfirmed(self):
        from time import monotonic
        from engine.crawler_core import OfferVerificationError
        from engine.timeouts import CrawlTimeout
        with tempfile.TemporaryDirectory() as directory:
            browser = PageBrowser(PAGE)
            browser.fetch_variant_offer = Mock(side_effect=CrawlTimeout("offer_verification", started=monotonic()))
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), fetcher=PageFetcher(PAGE), browser_pool=browser)
            with self.assertRaises(OfferVerificationError):
                crawler._fetch_parsed(normalize_amazon_input(ASIN))
            self.assertEqual(browser.fetch_variant_offer.call_count, 1)

    def test_unverified_size_does_not_hold_its_purchasable_sibling(self):
        other_color = "B012345680"
        matrix = '''<script>var variationDisplayLabels={"color_name":"Color","size_name":"Size"};
        var variationValues={"color_name":["Red","Blue"],"size_name":["Small","Large"]};
        var dimensions=["color_name","size_name"];
        var dimensionToAsinMap={"0_0":"B012345678","0_1":"B012345679","1_0":"B012345680"};
        var dimensionValuesDisplayData={"B012345678":["Red","Small"],"B012345679":["Red","Large"],"B012345680":["Blue","Small"]};</script>'''
        def priced(asin):
            return product_html(asin, availability="In Stock", price='<span class="a-offscreen">$19.99</span>', extra=matrix)
        missing = product_html(SIBLING, availability="")

        class FamilyFetcher(PageFetcher):
            def fetch(self, url):
                return (self.html if SIBLING in url else priced(other_color if other_color in url else ASIN)), 1

        with tempfile.TemporaryDirectory() as directory:
            browser = PageBrowser(missing)
            fetcher = FamilyFetcher(missing)
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), fetcher=fetcher, browser_pool=browser)
            handed_off = []
            result = crawler.run(job_id="sizes", sources=[ASIN], write_export=False,
                                 on_product_complete=lambda event: handed_off.extend(event["product"]["splitContext"]["sourceAsins"]))
            error = result["errors"][0]
            self.assertCountEqual(handed_off, [ASIN, other_color])
            self.assertEqual(error["nonRetryableAsins"], [SIBLING])
            self.assertEqual(error["unverifiedOfferAsins"], [SIBLING])
            self.assertIn(SIBLING, error["message"])
            self.assertEqual(classify_task_error(error)["errorCode"], "OFFER_UNVERIFIED")
            self.assertFalse(error["retryable"])
            self.assertEqual(browser.calls, 1)
            # An automatic recovery must honor the first worker's decision. An explicitly started run checks again.
            fetcher.html = priced(SIBLING)
            retried = crawler.run(job_id="sizes", sources=[ASIN], write_export=False,
                                  trace_contexts={ASIN: {"unverifiedOfferAsins": [SIBLING]}})
            self.assertEqual(retried["errors"][0]["unverifiedOfferAsins"], [SIBLING])
            recovered = crawler.run(job_id="new-crawl", sources=[ASIN], write_export=False)
            self.assertEqual(recovered["errors"], [])
            self.assertEqual(recovered["completedAsins"], sorted([ASIN, SIBLING, other_color]))


class SellerDrawerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from playwright.async_api import async_playwright, Error
        self.runtime = await async_playwright().start()
        self.addAsyncCleanup(self.runtime.stop)
        try:
            self.browser = await self.runtime.chromium.launch()
        except Error as error:
            if "Executable doesn't exist" in str(error):
                self.skipTest("Chromium is not installed")
            raise
        self.addAsyncCleanup(self.browser.close)
        self.page = await self.browser.new_page()
        await self.page.route("**/*", lambda route: route.abort())

    async def read(self, content, *, page=PAGE):
        from engine.amazon_buying_options import read_buying_options
        # The test drawer opens only via the real product-page action.
        drawer = '<div id="aod-container" hidden><div id="aod-offer-list">' + content + '</div></div>'
        await self.page.set_content(page.replace("</body>", drawer + "</body>"))
        await self.page.evaluate("""() => {
            document.querySelector('#buybox-see-all-buying-choices').onclick =
                () => document.querySelector('#aod-container').hidden=false;
        }""")
        return await read_buying_options(self.page, ASIN, "90001", timeout_ms=2200)

    @staticmethod
    def card(price, action, *, condition="New"):
        return f'''<div id="aod-offer"><div id="aod-offer-heading">{condition}</div>
        <div id="aod-offer-price"><span class="apex-pricetopay-accessibility-label">{price}</span></div>
        <div id="aod_ship_charge_row">$7.98 delivery</div>{action}</div>'''

    async def test_price_and_customization_come_from_the_same_new_offer(self):
        from engine.amazon_buying_options import OfferUnconfirmed
        add = '<button>Add to Cart</button>'
        custom = f'<a href="{FORM}">Customize now</a>'
        offer = await self.read(self.card("$4.00", add, condition="Used - Good") +
                                self.card("$19.99", add) + self.card("$25.00", custom.replace(ASIN, SIBLING)) +
                                self.card("$84.99", custom))
        self.assertEqual((offer.price, offer.shipping, offer.form_url), ("$84.99", "$7.98", FORM))
        with self.assertRaises(OfferUnconfirmed):
            await self.read(self.card("$84.99", custom.replace(ASIN, SIBLING)))

    async def test_unloaded_drawer_wrong_zip_or_missing_price_are_unconfirmed(self):
        from engine.amazon_buying_options import OfferUnconfirmed
        for content, page in [("", PAGE), (self.card("", "<button>Customize now</button>"), PAGE),
                              (self.card("$39.99", "<button>Add to Cart</button>"), PAGE.replace("90001", "10001")),
                              (self.card("$39.99", "<button>Add to Cart</button>"), PAGE.replace(ASIN, SIBLING))]:
            with self.subTest(content=content, page=page), self.assertRaises(OfferUnconfirmed):
                await self.read(content, page=page)

    async def test_confirmed_empty_and_ordinary_purchasable_offer(self):
        from engine.retry_policy import FetchFailure
        for message in ("There are no offers available for this item.", "No offers available."):
            with self.subTest(message=message), self.assertRaises(FetchFailure) as caught:
                await self.read(f'<div id="aod-no-offers">{message}</div>')
            self.assertEqual(caught.exception.reason, "product_unavailable")
            self.assertFalse(caught.exception.retryable)
        ordinary = PAGE.replace("Personalized handbag", "Canvas bag")
        offer = await self.read(self.card("$27.50", "<button>Add to Cart</button>"), page=ordinary)
        self.assertEqual((offer.price, offer.form_url), ("$27.50", None))
