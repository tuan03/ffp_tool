import unittest

from engine.distributed.discovery_similar import (
    classify_carousel_heading,
    parse_product_detail_similar_html,
    parse_similar_cards,
)


class DiscoverySimilarParserTests(unittest.TestCase):
    def test_classify_carousel_heading_keeps_only_organic_similar(self):
        self.assertEqual(
            classify_carousel_heading("Customers who viewed this item also viewed"),
            "also_viewed",
        )
        self.assertEqual(
            classify_carousel_heading("Customers who bought this item also bought"),
            "also_bought",
        )
        self.assertEqual(
            classify_carousel_heading("Compare with similar items"),
            "compare",
        )
        self.assertEqual(
            classify_carousel_heading("Similar items with fast delivery"),
            "similar",
        )
        self.assertEqual(
            classify_carousel_heading("4 stars and above"),
            "similar",
        )
        self.assertEqual(
            classify_carousel_heading("Similar affordable options"),
            "similar",
        )

    def test_classify_carousel_heading_rejects_sponsored_fbt_and_history(self):
        self.assertIsNone(classify_carousel_heading("Products related to this item"))
        self.assertIsNone(classify_carousel_heading("Sponsored products related to this item"))
        self.assertIsNone(
            classify_carousel_heading("Customers who viewed this item also viewed", is_sponsored=True)
        )
        self.assertIsNone(
            classify_carousel_heading("Customers who viewed this item also viewed", element_id="sp_detail")
        )
        self.assertIsNone(
            classify_carousel_heading("Similar items", element_id="sp_detail2")
        )
        self.assertIsNone(classify_carousel_heading("Frequently bought together"))
        self.assertIsNone(classify_carousel_heading("Your Browsing History"))
        self.assertIsNone(classify_carousel_heading("Brands related to your search"))
        self.assertIsNone(classify_carousel_heading("Similar brands on Amazon"))
        self.assertIsNone(classify_carousel_heading("Videos for this product"))

    def test_parse_similar_cards_skips_sponsored_and_seed_and_deduplicates(self):
        fragment = """
        <ol class="a-carousel">
          <li class="a-carousel-card">
            <a href="/Joymade-Leather-Handbag/dp/B09V1829G2/ref=pd_sim_1" title="Joymade Personalized Leather Handbags For Women">
              <img src="https://m.media-amazon.com/images/I/bag1.jpg" alt="Joymade Personalized Leather Handbags" />
              <span>Joymade Personalized...</span>
            </a>
          </li>
          <li class="a-carousel-card">
            <a href="/sspa/click?url=%2Fdp%2FB0SPONS001">Sponsored Ad Bag</a>
            <img src="https://m.media-amazon.com/images/I/ad.jpg" alt="Ad Bag" />
          </li>
          <li class="a-carousel-card" data-adfeedbackdetails="{}">
            <a href="/dp/B0SPONS002">Another Sponsored Bag</a>
          </li>
          <li class="a-carousel-card">
            <a href="/dp/B0SEED0001">Self Seed Product</a>
            <img src="https://m.media-amazon.com/images/I/seed.jpg" alt="Self Seed" />
          </li>
          <li class="a-carousel-card">
            <a href="/dp/B09V1829G2">Duplicate Bag</a>
          </li>
          <li class="a-carousel-card">
            <a href="/gp/product/B0DZ1T7KJF">
              <img src="https://m.media-amazon.com/images/I/bag2.jpg" alt="NAREDA Christian Leather Handbag For Women" />
            </a>
          </li>
        </ol>
        """
        rows = parse_similar_cards(fragment, seed_asin="B0SEED0001", carousel="also_viewed")
        self.assertEqual([r["asin"] for r in rows], ["B09V1829G2", "B0DZ1T7KJF"])
        self.assertEqual(rows[0]["title"], "Joymade Personalized Leather Handbags For Women")
        self.assertEqual(rows[0]["carousel"], "also_viewed")
        self.assertEqual(rows[0]["image"], "https://m.media-amazon.com/images/I/bag1.jpg")
        self.assertEqual(rows[1]["title"], "NAREDA Christian Leather Handbag For Women")

    def test_parse_product_detail_similar_html_excludes_sponsored_carousels(self):
        html = """
        <html>
          <body>
            <span id="productTitle">Christian Leather Handbag Seed</span>
            <div id="sp_detail" class="a-carousel-container">
              <h2>Products related to this item <span>Sponsored</span></h2>
              <ol class="a-carousel">
                <li class="a-carousel-card">
                  <a href="/dp/B0ADS00001" title="Sponsored Handbag">Sponsored Handbag</a>
                </li>
              </ol>
            </div>
            <div id="sims-consolidated-2_feature_div" class="a-carousel-container">
              <h2>Customers who viewed this item also viewed</h2>
              <ol class="a-carousel">
                <li class="a-carousel-card">
                  <a href="/dp/B0ORG00001" title="Organic Leather Handbag One">Organic Leather Handbag One</a>
                  <img src="https://m.media-amazon.com/images/I/org1.jpg" alt="Organic 1" />
                </li>
              </ol>
            </div>
            <table id="HLCXComparisonTable">
              <tr>
                <td><a href="/dp/B0CMP00002" title="Comparison Organic Handbag Two">Comparison Organic Handbag Two</a></td>
              </tr>
            </table>
          </body>
        </html>
        """
        seed_title, rows = parse_product_detail_similar_html(html, seed_asin="B0SEED0001")
        self.assertEqual(seed_title, "Christian Leather Handbag Seed")
        self.assertEqual(
            [(r["asin"], r["carousel"]) for r in rows],
            [("B0ORG00001", "also_viewed"), ("B0CMP00002", "compare")],
        )


if __name__ == "__main__":
    unittest.main()
