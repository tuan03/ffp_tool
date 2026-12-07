import asyncio
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import AsyncMock, patch

from engine.crawler_core import AmazonCrawler, CrawlSettings
from engine.distributed.retry_taxonomy import classify_task_error
from engine.playwright_pool import PlaywrightPool
from engine.retry_policy import AmazonAccessCooldown, AmazonAccessGate, response_failure
from engine.tests.test_playwright_pool import ReadyPage
from engine.tests.test_product_unavailable import PageBrowser, product_html


ROOT, SIZE, OTHER = "B012345678", "B012345679", "B012345680"
URL = "https://www.amazon.com/dp/" + ROOT
CHECKPOINT = "https://www.amazon.com/checkpoint/continue"
MATRIX = '''<script>var variationDisplayLabels={"color_name":"Color","size_name":"Size"};
var variationValues={"color_name":["Red","Blue"],"size_name":["Small","Large"]};
var dimensions=["color_name","size_name"];
var dimensionToAsinMap={"0_0":"B012345678","0_1":"B012345679","1_0":"B012345680"};
var dimensionValuesDisplayData={"B012345678":["Red","Small"],"B012345679":["Red","Large"],"B012345680":["Blue","Small"]};</script>'''


class AccessCooldownTests(unittest.TestCase):
    def test_only_checkpoint_navigation_or_a_verification_form_identifies_a_checkpoint(self):
        for url, html in [(CHECKPOINT, ""), (URL, '<form action="/checkpoint/continue"></form>')]:
            with self.subTest(url=url):
                failure = response_failure(200, html, url=url)
                self.assertIsInstance(failure, AmazonAccessCooldown)
                self.assertTrue(failure.retryable)
        for url, html in [(URL + "?ref=/checkpoint/continue", ""),
                          ("https://www.amazon.com.example.org/checkpoint/continue", ""),
                          (URL, '<a href="/checkpoint/continue">More</a>'),
                          (URL, product_html(extra='<form action="/checkpoint/continue"></form>'))]:
            with self.subTest(url=url):
                self.assertIsNone(response_failure(200, html, url=url))
        self.assertGreaterEqual(response_failure(429, "", {"Retry-After": "180"}, url=CHECKPOINT).delay, 180)

    def test_cooldown_reads_do_not_extend_or_restart_the_timer(self):
        gate = AmazonAccessGate()
        with patch("engine.retry_policy.time.monotonic", return_value=100):
            gate.observe(AmazonAccessCooldown(30))
        with patch("engine.retry_policy.time.monotonic", return_value=120):
            with self.assertRaises(AmazonAccessCooldown) as caught:
                gate.check()
            self.assertEqual(caught.exception.delay, 10)
            gate.observe(caught.exception)
        with patch("engine.retry_policy.time.monotonic", return_value=130):
            gate.check()

    def test_retry_only_unread_size_then_publish_group_or_report_persistent_verification(self):
        for persistent in (False, True):
            with self.subTest(persistent=persistent), tempfile.TemporaryDirectory() as directory:
                calls = Counter()
                class FamilyFetcher:
                    def fetch(self, url):
                        asin = url.rsplit("/", 1)[-1]
                        calls[asin] += 1
                        if asin == SIZE and (calls[asin] == 1 or persistent):
                            raise AmazonAccessCooldown(30)
                        return product_html(asin, availability="In Stock", price='<span class="a-offscreen">$28.95</span>', extra=MATRIX), 1

                browser = PageBrowser("")
                crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), fetcher=FamilyFetcher(), browser_pool=browser)
                def run(context=None):
                    return crawler.run(job_id="family", sources=[ROOT], trace_contexts={ROOT: context or {}}, write_export=False)

                first = run()
                error = first["errors"][0]
                self.assertEqual(error["deferredAccessAsins"], [SIZE])
                self.assertEqual(error["retryableAsins"], [SIZE])
                self.assertEqual(error["reason"], "access_cooldown")
                self.assertTrue(error["retryAfter"])
                self.assertEqual([p["splitContext"]["sourceAsins"] for p in first["products"]], [[OTHER]])
                recovery = run(classify_task_error(error))
                self.assertEqual(calls, {ROOT: 1, SIZE: 2, OTHER: 1})
                self.assertEqual(browser.calls, 0)
                if persistent:
                    final = recovery["errors"][0]
                    self.assertEqual(final["reason"], "access_recheck_exhausted")
                    self.assertFalse(final["retryable"])
                    self.assertEqual(final["unresolvedAccessAsins"], [SIZE])
                    self.assertNotIn("unverifiedOfferAsins", final)
                    run(classify_task_error(final, previous=error))
                    self.assertEqual(calls[SIZE], 2)
                    run()  # A separate manual attempt can check Amazon again.
                    self.assertEqual(calls[SIZE], 3)
                else:
                    self.assertEqual(recovery["errors"], [])
                    self.assertCountEqual(recovery["completedAsins"], [ROOT, SIZE, OTHER])
                    self.assertIn([ROOT, SIZE], [p["splitContext"]["sourceAsins"] for p in recovery["products"]])

    def test_cached_timeout_of_pasted_child_does_not_block_resume_of_saved_family(self):
        calls = Counter()
        class FamilyFetcher:
            def fetch(self, url):
                asin = url.rsplit("/", 1)[-1]
                calls[asin] += 1
                if asin == SIZE and calls[asin] == 1:
                    raise AmazonAccessCooldown(30)
                return product_html(asin, availability="In Stock", price='<span class="a-offscreen">$28.95</span>', extra=MATRIX), 1

        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), fetcher=FamilyFetcher(), browser_pool=PageBrowser(""))
            first = crawler.run(job_id="resume", sources=[ROOT], write_export=False)
            crawler.cache.save_failure(f"{ROOT}:90001:us-v1", status="network_error", reason="timeout",
                                       retry_after_seconds=30, details={"stage": "child"})
            resumed = crawler.run(job_id="resume", sources=[ROOT], write_export=False,
                                  trace_contexts={ROOT: first["errors"][0]})
            self.assertEqual(resumed["errors"], [])
            self.assertCountEqual(resumed["completedAsins"], [ROOT, SIZE, OTHER])
            self.assertEqual(calls, {ROOT: 1, SIZE: 2, OTHER: 1})

    def test_checkpoint_on_seed_has_one_recheck_and_no_global_negative_cache(self):
        class BlockedFetcher:
            def fetch(self, url):
                raise AmazonAccessCooldown(30)
        with tempfile.TemporaryDirectory() as directory:
            crawler = AmazonCrawler(root=Path(directory), settings=CrawlSettings(), fetcher=BlockedFetcher(), browser_pool=PageBrowser(""))
            def run(context=None):
                return crawler.run(job_id="seed", sources=[ROOT], trace_contexts={ROOT: context or {}}, write_export=False)["errors"][0]
            first = run()
            self.assertEqual(first["deferredAccessAsins"], [ROOT])
            self.assertFalse(run(first)["retryable"])
            self.assertTrue(run()["retryable"])
            self.assertIsNone(crawler.cache.load_failure(f"{ROOT}:90001:us-v1"))


class CheckpointNavigationTests(unittest.IsolatedAsyncioTestCase):
    async def test_local_chromium_detects_delayed_checkpoint_before_product_selector_deadline(self):
        from playwright.async_api import Error, async_playwright
        async with async_playwright() as runtime:
            try:
                browser = await runtime.chromium.launch()
            except Error as error:
                if "Executable doesn't exist" in str(error):
                    self.skipTest("Chromium is not installed")
                raise
            try:
                for redirect in (False, True):
                    with self.subTest(redirect=redirect):
                        page = await browser.new_page()
                        async def serve(route):
                            if "/checkpoint/" in route.request.url:
                                await route.fulfill(status=200, headers={"Retry-After": "180"},
                                                    content_type="text/html", body="<body>Verify</body>")
                            else:
                                action = ("location.replace('/checkpoint/continue')" if redirect else
                                          """document.body.innerHTML='<form action="/checkpoint/continue">Verify</form>'""")
                                await route.fulfill(content_type="text/html", body=f"<body><script>setTimeout(() => {{{action}}}, 60)</script></body>")
                        await page.route("**/*", serve)
                        with self.assertRaises(AmazonAccessCooldown) as caught:
                            await asyncio.wait_for(PlaywrightPool._load_product_page(page, URL, selector_timeout=15), timeout=5)
                        if redirect:
                            self.assertGreaterEqual(caught.exception.delay, 180)
                        await page.close()
            finally:
                await browser.close()

    async def test_late_main_frame_redirect_interrupts_selector_wait(self):
        class RedirectingPage(ReadyPage):
            def __init__(self):
                self.url = URL
                self.main_frame = self
                self.listeners = {}

            def on(self, name, callback):
                self.listeners[name] = callback

            def remove_listener(self, name, callback):
                del self.listeners[name]

            async def content(self):
                return "<html><body></body></html>"

            async def wait_for_selector(self, *args, **kwargs):
                self.url = CHECKPOINT
                self.listeners["framenavigated"](self)
                await asyncio.Future()

        page = RedirectingPage()
        with self.assertRaises(AmazonAccessCooldown):
            await asyncio.wait_for(PlaywrightPool._load_product_page(page, URL), 2)
        self.assertEqual(page.listeners, {})

    async def test_cooling_browser_does_not_try_another_route(self):
        from engine.proxy_profiles import ProxyAssignment
        with tempfile.TemporaryDirectory() as directory:
            pool = PlaywrightPool(profile_root=Path(directory), profiles=1, tabs_per_profile=1,
                                  headless=True, captcha_timeout=1, zip_code="90001",
                                  proxy_assignments=[ProxyAssignment(0, "test", "http://localhost:9999")])
            pool._fetch_once = AsyncMock(side_effect=AmazonAccessCooldown(30))
            with self.assertRaises(AmazonAccessCooldown):
                await pool._fetch_with_retries(URL, None)
            self.assertEqual(pool._fetch_once.await_count, 1)

    async def test_confirmed_missing_child_leaves_the_profile_available_to_others(self):
        with tempfile.TemporaryDirectory() as directory:
            pool = PlaywrightPool(profile_root=Path(directory), profiles=1, tabs_per_profile=1,
                                  headless=True, captcha_timeout=1, zip_code="90001")
            missing = response_failure(404, "<p>Sorry! We couldn't find that page.</p>", verified=True)
            missing.browser_profile_index = 0
            pool._fetch_once = AsyncMock(side_effect=missing)
            with self.assertRaises(type(missing)):
                await pool._fetch_with_retries(URL, None)
            self.assertEqual(pool._blocked_until, {})
