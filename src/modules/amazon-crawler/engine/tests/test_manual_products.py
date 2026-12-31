import io
import unittest
from pathlib import Path
from unittest.mock import patch
from tempfile import TemporaryDirectory

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from engine.distributed import manual_products
from engine.tests import test_distributed


class ManualTests(unittest.TestCase):
    def test_manual_handoff(self):
        fixture = test_distributed.CoordinatorStoreTests()
        fixture.setUp()
        self.addCleanup(fixture.tearDown)
        store = fixture.store
        store.save_store_vendor("sample", "Sample")
        app = FastAPI()
        manual_products.install_manual_products(app, store)
        url = "/api/v1/manual-products/sample/" + "a" * 32
        with TemporaryDirectory() as root, patch.object(manual_products, "ROOT", Path(root)), TestClient(app) as client:
            self.assertEqual(client.post(url + "/images", content=b"invalid").status_code, 422)
            names = []
            for color in ["blue", "green"]:
                buf = io.BytesIO()
                Image.new("RGB", (10, 10), color).save(buf, "PNG")
                names.append(client.post(url + "/images", content=buf.getvalue()).json()["name"])
            payload = dict(profileKey="blanket", designBrief="Blue", autoSyncAfterSeo=True, images=names[::-1])
            self.assertEqual(client.post(url.replace("sample", "other"), json=payload).status_code, 422)
            self.assertEqual(client.post(url, json=dict(payload, images=names*2)).status_code, 422)
            for _ in range(2):
                response = client.post(url, json=payload)
                self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(client.post(url, json=dict(payload, designBrief="other")).status_code, 409)
            claim, = store.claim_product_items(worker_id="test", store_id="sample", limit=5)
            self.assertEqual(claim["sourcePlatform"], "manual")
            self.assertTrue(claim["product"]["media"][0]["url"].endswith(names[-1]))
            self.assertTrue(claim["settings"]["autoSyncAfterSeo"])
            self.assertFalse(store.skip_existing_seo_product(claim["id"], worker_id="test"))
            args = {"worker_id": "test", "normalized_payload": claim["product"]}
            self.assertTrue(store.mark_product_seo(claim["id"], **args, seo_summary={"status": "running"}))
            images = {"status": "completed", "profileSlug": "manual", "processedImages": 2}
            self.assertTrue(store.mark_product_image_processing(claim["id"], **args, image_summary=images))
            self.assertTrue(store.mark_product_review_ready(
                claim["id"], **args, image_summary=images,
                seo_summary={"status": "completed", "engine": "codex_mcp"},
                review_summary={"classification": {"status": "ready"}}))
            sync, = store.claim_product_items(worker_id="sync", store_id="sample", limit=2)
            self.assertEqual(sync["stage"], "sync")
            self.assertEqual(sync["sourceKey"], claim["sourceKey"])
