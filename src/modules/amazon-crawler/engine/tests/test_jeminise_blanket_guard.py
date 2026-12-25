import unittest

from engine.variant_presets import (
    BLANKET_PRESET_ID,
    build_jeminise_preset_variants,
    detect_jeminise_excluded_blanket_signal,
)


class JeminiseBlanketGuardTests(unittest.TestCase):
    def test_blocks_picnic_and_camping_mats_even_when_product_type_is_blanket(self):
        cases = [
            (
                "Personalized Camping Picnic Blanket Waterproof Foldable Outdoor Mat with Carry Bag",
                [],
                [],
            ),
            (
                "Couple Camping Teardrop Camper Blanket",
                ["Outdoor Blankets"],
                ["3-layer waterproof backing and folds into a zippered carry bag"],
            ),
            (
                "Oversized Sandproof Beach Blanket for Family",
                [],
                [],
            ),
            (
                "USB Heated Blanket Electric Throw",
                [],
                [],
            ),
        ]
        for title, categories, bullets in cases:
            signal = detect_jeminise_excluded_blanket_signal(
                title=title,
                categories=categories,
                bullets=bullets,
            )
            self.assertIsNotNone(signal, f"Expected excluded signal for: {title}")
            variants, preset = build_jeminise_preset_variants(
                "B0TESTCAMP1",
                product_type="Blanket",
                title=title,
                categories=categories,
                bullets=bullets,
            )
            self.assertEqual(variants, [])
            self.assertIsNone(preset)

    def test_allows_indoor_camping_themed_fleece_throw_blanket(self):
        title = "Personalized Camping Forest Bear Fleece Throw Blanket"
        bullets = ["Ultra-soft cozy fleece artwork for couch or bedroom decor."]
        self.assertIsNone(detect_jeminise_excluded_blanket_signal(title=title, bullets=bullets))
        variants, preset = build_jeminise_preset_variants(
            "B0TESTCAMP2",
            product_type="Blanket",
            title=title,
            bullets=bullets,
        )
        self.assertEqual(preset, BLANKET_PRESET_ID)
        self.assertEqual(len(variants), 8)


if __name__ == "__main__":
    unittest.main()
