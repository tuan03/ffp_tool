from __future__ import annotations

import base64
import json
import os
import tempfile
import unittest
import urllib.error
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from engine.image_processing import ImageProcessingService, ImageProfileStore, _download_image, process_image_bytes


def image_bytes(size: tuple[int, int] = (400, 200), color: str = "#336699") -> bytes:
    output = BytesIO()
    Image.new("RGB", size, color).save(output, format="PNG")
    return output.getvalue()


class ImageProcessingTests(unittest.TestCase):
    def test_removes_mark_before_store_branding_and_separates_cached_files(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            service = ImageProcessingService(Path(directory))
            self.addCleanup(service.close)
            url = "https://example.test/marked.png"
            product = {"media": [{"url": url}], "customization": {"assets": [{"url": url}]}}
            source = Image.new("RGB", (400, 400), "white")
            source.paste("black", (330, 15, 385, 70))
            source.paste("blue", (150, 150, 250, 250))
            original = BytesIO()
            source.save(original, "PNG")
            profile = {"slug": "clean", "enabled": True, "randomPixels": 0,
                       "output": {"width": 400, "height": 400},
                       "logo": {"enabled": True, "position": "top-right", "padding": 20}}
            service.profiles.save(profile, "clean")
            plan = {url: {"tiled": False, "regions": [
                {"shape": "rectangle", "left": 820, "top": 32, "right": 970, "bottom": 180},
            ]}}
            with patch("engine.image_processing._download_image", return_value=original.getvalue()) as download:
                before = service.process_product(product, "clean")["product"]["media"][0]
                after = service.process_product(product, "clean", overlays=plan)["product"]
                service.process_product(product, "clean", overlays=plan)
            self.assertEqual(download.call_count, 2)
            self.assertEqual(after["customization"], product["customization"])
            token = after["media"][0]["processedFileToken"]
            self.assertNotEqual(before["processedFileToken"], token)
            with Image.open(service.file_path(token)) as cleaned:
                self.assertGreater(cleaned.getpixel((350, 40))[0], 230)
                self.assertGreater(cleaned.getpixel((200, 200))[2], 230)
            branded = process_image_bytes(original.getvalue(), profile, overlays=plan[url],
                                          logo_content=image_bytes((40, 40), "red"))
            with Image.open(BytesIO(branded)) as image:
                self.assertLess(image.getpixel((355, 45))[1], 30)
                self.assertGreater(image.getpixel((355, 45))[0], 230)

    def test_disabled_branding_still_cleans_only_detected_media(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            service = ImageProcessingService(Path(directory))
            self.addCleanup(service.close)
            url = "https://example.test/b.jpg"
            product = {"media": [{"url": "https://example.test/a.jpg"}, {"url": url}]}
            plan = {url: {"tiled": False, "regions": [
                {"shape": "ellipse", "left": 0, "top": 0, "right": 125, "bottom": 125},
            ]}}
            with patch("engine.image_processing._download_image", return_value=image_bytes()) as download:
                result = service.process_product(product, "default", overlays=plan)
            self.assertEqual(download.call_count, 1)
            self.assertEqual(result["processed"], 1)
            first, second = result["product"]["media"]
            self.assertEqual(first, product["media"][0])
            with Image.open(service.file_path(second["processedFileToken"])) as cleaned:
                self.assertEqual(cleaned.size, (400, 200))

    def test_invalid_or_unresolved_masks_do_not_silently_pass_the_original(self) -> None:
        for plan in [{"tiled": True, "regions": []}, {"tiled": False, "regions": [
            {"shape": "rectangle", "left": 0, "top": 0, "right": 1000, "bottom": 1000},
        ]}]:
            with self.assertRaisesRegex(ValueError, "OVERLAY"):
                process_image_bytes(image_bytes(), {"enabled": True}, overlays=plan)

    def test_large_source_keeps_original_pixels_outside_the_mask(self) -> None:
        from engine.gallery_cleanup import remove_overlays

        source = Image.new("RGB", (3000, 800), "white")
        source.putpixel((100, 100), (33, 55, 77))
        source.paste("black", (2800, 42, 2900, 130))
        cleaned = remove_overlays(source, {"tiled": False, "regions": [
            {"shape": "rectangle", "left": 930, "top": 50, "right": 970, "bottom": 170},
        ]})
        self.assertEqual(cleaned.size, source.size)
        self.assertEqual(cleaned.getpixel((100, 100)), (33, 55, 77))
        self.assertGreater(cleaned.getpixel((2840, 50))[0], 235)
        self.assertEqual(source.getpixel((2840, 50)), (0, 0, 0))

    def test_tiled_overlay_is_estimated_from_repetitions_without_erasing_the_subject(self) -> None:
        import numpy as np
        from PIL import ImageDraw
        from engine.gallery_cleanup import remove_overlays

        source = Image.new("RGB", (640, 480), "#dfdfdf")
        draw = ImageDraw.Draw(source)
        draw.ellipse((145, 110, 455, 360), fill="#995533")
        for y in range(0, 480, 53):
            draw.line((0, y, 640, y), fill="black", width=2)
        marked = source.copy()
        draw = ImageDraw.Draw(marked, "RGBA")
        for y in range(0, 480, 48):
            for x in range(0, 640, 80):
                draw.text((x + 5, y + 10), "SAMPLE", fill=(0, 0, 0, 55))
        cleaned = remove_overlays(marked, {"tiled": True, "regions": []})
        def difference(photo: Image.Image) -> float:
            return float(np.abs(np.asarray(photo, dtype=float) - np.asarray(source)).mean())
        self.assertLess(difference(cleaned), difference(marked) * 0.6)
        self.assertEqual(cleaned.getpixel((300, 240)), source.getpixel((300, 240)))

    def test_image_download_retries_transient_connection_reset(self) -> None:
        class ImageResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def read(self, _size: int) -> bytes:
                return b"image-content"

        with (
            patch(
                "engine.image_processing.urllib.request.urlopen",
                side_effect=[urllib.error.URLError(ConnectionResetError(10054, "reset")), ImageResponse()],
            ) as urlopen,
            patch("engine.image_processing.time.sleep") as sleep,
        ):
            content = _download_image("https://example.test/image.jpg")

        self.assertEqual(content, b"image-content")
        self.assertEqual(urlopen.call_count, 2)
        sleep.assert_called_once()

    def test_amazon_image_download_sends_origin_headers(self) -> None:
        class ImageResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def read(self, _size: int) -> bytes:
                return b"image-content"

        diagnostics: dict[str, object] = {}
        with patch("engine.image_processing.urllib.request.urlopen", return_value=ImageResponse()) as urlopen:
            _download_image("https://m.media-amazon.com/images/I/example.jpg", diagnostics=diagnostics)

        request = urlopen.call_args.args[0]
        self.assertEqual(request.get_header("Referer"), "https://www.amazon.com/")
        self.assertEqual(request.get_header("Connection"), "close")
        self.assertEqual(diagnostics["downloadedUrl"], "https://m.media-amazon.com/images/I/example._SL1500_.jpg")

    def test_processes_to_configured_jpeg_canvas_deterministically(self) -> None:
        profile = {
            "slug": "test", "enabled": True, "randomPixels": 25,
            "output": {"width": 300, "height": 300, "fit": "contain", "background": "#ffffff"},
        }

        first = process_image_bytes(image_bytes(), profile, seed="same")
        second = process_image_bytes(image_bytes(), profile, seed="same")

        self.assertEqual(first, second)
        with Image.open(BytesIO(first)) as image:
            self.assertEqual(image.format, "JPEG")
            self.assertEqual(image.size, (300, 300))

    def test_upscale_fills_canvas_for_smaller_square_source(self) -> None:
        profile = {
            "slug": "test", "enabled": True, "randomPixels": 0,
            "output": {"width": 300, "height": 300, "fit": "contain", "upscale": True, "background": "#ffffff"},
        }

        processed = process_image_bytes(image_bytes((100, 100), "#336699"), profile)

        with Image.open(BytesIO(processed)) as image:
            self.assertEqual(image.size, (300, 300))
            self.assertLess(image.getpixel((0, 0))[0], 100)
            self.assertGreater(image.getpixel((0, 0))[2], 120)

    def test_profile_logo_is_stored_outside_json_and_changes_revision(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            store = ImageProfileStore(Path(directory))
            before = store.save({"slug": "brand", "name": "Brand", "enabled": True})
            data_url = "data:image/png;base64," + base64.b64encode(image_bytes((20, 20))).decode("ascii")

            after = store.save_logo("brand", data_url)

            self.assertNotEqual(before["revision"], after["revision"])
            raw = json.loads((Path(directory) / "profiles" / "brand.json").read_text(encoding="utf-8"))
            self.assertNotIn("dataUrl", json.dumps(raw))

    def test_saving_a_loaded_profile_keeps_the_same_revision(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            store = ImageProfileStore(Path(directory))
            first = store.save({"slug": "stable", "name": "Stable", "enabled": True})

            second = store.save(first, "stable")

            self.assertEqual(second["revision"], first["revision"])
            raw = json.loads((Path(directory) / "profiles" / "stable.json").read_text(encoding="utf-8"))
            self.assertNotIn("revision", raw)
            self.assertNotIn("hasLogo", raw)

    def test_disabled_profile_drops_video_without_modifying_customize_assets(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            service = ImageProcessingService(Path(directory), workers=2)
            product = {
                "media": [
                    {"url": "https://example.test/image.jpg", "kind": "image"},
                    {"url": "https://example.test/video.mp4", "kind": "video"},
                ],
                "customization": {"assets": [{"url": "https://example.test/custom.png"}]},
            }

            result = service.process_product(product, "default")["product"]

            self.assertEqual(len(result["media"]), 1)
            self.assertEqual(result["customization"], product["customization"])
            service.close()

    def test_enabled_profile_deduplicates_visually_identical_images(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            service = ImageProcessingService(Path(directory), workers=2)
            service.profiles.save({"slug": "enabled", "name": "Enabled", "enabled": True}, "enabled")
            product = {
                "media": [
                    {"url": "https://example.test/one.jpg", "kind": "image"},
                    {"url": "https://example.test/two.jpg", "kind": "image"},
                ],
                "customization": {"assets": [{"url": "https://example.test/custom.png"}]},
            }

            with patch("engine.image_processing._download_image", return_value=image_bytes()):
                result = service.process_product(product, "enabled")

            self.assertEqual(result["processed"], 1)
            self.assertEqual(result["product"]["customization"], product["customization"])
            service.close()

    def test_cache_records_source_size_and_added_padding_for_debugging(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            service = ImageProcessingService(Path(directory))
            service.profiles.save({"slug": "debug", "enabled": True, "randomPixels": 0}, "debug")
            media = {"url": "https://example.test/photo.jpg", "kind": "image"}

            with patch("engine.image_processing._download_image", return_value=image_bytes((100, 50))):
                processed = service.process_product({"media": [media]}, "debug")["product"]["media"][0]

            token = processed["processedFileToken"]
            metadata = json.loads((service.cache_root / f"{token}.json").read_text(encoding="utf-8"))
            self.assertEqual(metadata["diagnostics"]["sourceSize"], [100, 50])
            self.assertEqual(metadata["diagnostics"]["resizedSize"], [1500, 750])
            self.assertEqual(metadata["diagnostics"]["canvasPadding"], [0, 375, 0, 375])
            service.close()

    def test_expired_cache_keeps_images_referenced_by_pending_reviews(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            service = ImageProcessingService(Path(directory), cache_ttl_minutes=1)
            protected_token = "a" * 64
            expired_token = "b" * 64
            protected_path = service.cache_root / f"{protected_token}.jpg"
            expired_path = service.cache_root / f"{expired_token}.jpg"
            protected_path.write_bytes(b"protected")
            expired_path.write_bytes(b"expired")
            old_timestamp = 1
            os.utime(protected_path, (old_timestamp, old_timestamp))
            os.utime(expired_path, (old_timestamp, old_timestamp))

            removed = service.clear_expired({protected_token})

            self.assertEqual(removed, 1)
            self.assertTrue(protected_path.exists())
            self.assertFalse(expired_path.exists())
            cleared = service.clear_cache({protected_token})
            self.assertEqual(cleared["removedFiles"], 0)
            self.assertTrue(protected_path.exists())
            service.close()


if __name__ == "__main__":
    unittest.main()
