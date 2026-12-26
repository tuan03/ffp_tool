import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path

from fastapi.testclient import TestClient

from engine.distributed.coordinator_server import create_coordinator_app
from engine.distributed.coordinator_models import CrawlJob
from engine.distributed.operator_authorization import OperatorCredentials


class StoreCrawlSettingsTests(unittest.TestCase):
    def test_defaults_are_durable_isolated_and_snapshotted_for_new_jobs(self):
        with tempfile.TemporaryDirectory() as directory:
            url = f"sqlite:///{(Path(directory) / 'settings.sqlite3').as_posix()}"
            path = '/api/v1/store-vendors/store-a/crawl-settings'
            with TestClient(create_coordinator_app(database_url=url, operator_auth_disabled=True)) as client:
                client.put('/api/v1/store-vendors/store-a', json={'vendor': 'Existing Brand'})
                initial = client.get(path).json()
                self.assertEqual(initial['vendor'], 'Existing Brand')
                self.assertIsNone(initial['defaults'])
                config = client.put(path, json={
                    'vendor': ' Brand A ', 'profileSlug': 'jeminise',
                    'imageProfileSlug': 'default', 'applyJeminisePreset': True,
                }).json()
                self.assertEqual(config['vendor'], 'Brand A')
                self.assertIsNone(client.get('/api/v1/store-vendors/store-b/crawl-settings').json()['defaults'])
                job = client.post('/api/v1/crawl-jobs', json={
                    'urls': ['B0FR4MSS2H'], 'storeId': 'store-a', 'profileSlug': 'default',
                    'storeCrawlSettingsUpdatedAt': config['updatedAt'], 'priceAddition': 6.95,
                }).json()
                self.assertEqual(job['settings']['profileSlug'], 'jeminise')
                self.assertTrue(job['settings']['applyJeminisePreset'])
                self.assertEqual(job['settings']['vendor'], 'Brand A')
                self.assertEqual(job['settings']['priceAddition'], 6.95)
                client.put('/api/v1/store-vendors/store-a', json={'vendor': 'Changed Brand'})
                self.assertEqual(client.get(path).json()['defaults'], config['defaults'])
                stale = client.post('/api/v1/crawl-jobs', json={
                    'urls': ['B0FR4MSS2H'], 'storeId': 'store-a',
                    'storeCrawlSettingsUpdatedAt': config['updatedAt'],
                })
                self.assertEqual(stale.status_code, 422)
                with self.assertRaisesRegex(ValueError, 'STORE_CRAWL_SETTINGS_CHANGED'):
                    client.app.state.store.create_job({
                        'urls': ['B0FR4MSS2H'], 'storeId': 'store-a',
                        'storeCrawlSettingsUpdatedAt': config['updatedAt'],
                    }, require_store_vendor=True)
                with client.app.state.store.sessions.begin() as session:
                    session.get(CrawlJob, job['id']).status = 'completed'
                replacement = client.post(f"/api/v1/crawl-jobs/{job['id']}/replace", json={
                    'urls': ['B0FR4MSS2H'], 'storeId': 'store-a', 'profileSlug': 'default',
                }).json()['replacementJob']
                self.assertEqual(replacement['settings']['profileSlug'], 'jeminise')
                self.assertEqual(replacement['settings']['vendor'], 'Changed Brand')
                self.assertEqual(client.get(f"/api/v1/crawl-jobs/{job['id']}").json()['settings']['vendor'], 'Brand A')
            with TestClient(create_coordinator_app(database_url=url, operator_auth_disabled=True)) as client:
                self.assertEqual(client.get(path).json()['defaults'], config['defaults'])

    def test_invalid_or_missing_profiles_cannot_be_saved_and_auth_is_required(self):
        with tempfile.TemporaryDirectory() as directory:
            url = f"sqlite:///{(Path(directory) / 'settings.sqlite3').as_posix()}"
            app = create_coordinator_app(database_url=url, operator_credentials=OperatorCredentials('operator', 'fixture-secret'))
            with TestClient(app) as client:
                path = '/api/v1/store-vendors/store-a/crawl-settings'
                valid = {'vendor': 'Brand', 'profileSlug': 'default', 'imageProfileSlug': 'default', 'applyJeminisePreset': False}
                auth = ('operator', 'fixture-secret')
                self.assertEqual(client.get(path).status_code, 401)
                self.assertEqual(client.put(path, json=valid).status_code, 401)
                self.assertEqual(client.put(path, json=valid, auth=auth, headers={'Origin': 'https://untrusted.invalid'}).status_code, 403)
                for patch in ({'vendor': ''}, {'profileSlug': 'unknown'}, {'imageProfileSlug': 'missing-profile'},
                              {'applyJeminisePreset': 'false'}, {'applyJeminisePreset': True}):
                    self.assertEqual(client.put(path, json={**valid, **patch}, auth=auth).status_code, 422)
                self.assertIsNone(client.get(path, auth=auth).json()['defaults'])
                self.assertEqual(client.put(path, json=valid, auth=auth).status_code, 200)
                chillgen_valid = {**valid, 'profileSlug': 'chillgen', 'applyJeminisePreset': False}
                self.assertEqual(client.put(path, json=chillgen_valid, auth=auth).status_code, 200)
                self.assertEqual(client.put(path, json={**chillgen_valid, 'applyJeminisePreset': True}, auth=auth).status_code, 422)

    def test_deleted_image_profile_blocks_new_jobs_without_falling_back(self):
        with tempfile.TemporaryDirectory() as directory:
            url = f"sqlite:///{(Path(directory) / 'settings.sqlite3').as_posix()}"
            with TestClient(create_coordinator_app(database_url=url, operator_auth_disabled=True)) as client:
                image_path = '/api/v1/image-profiles/store-settings-test-logo'
                self.assertEqual(client.put(image_path, json={'name': 'Test Logo', 'enabled': False}).status_code, 200)
                path = '/api/v1/store-vendors/store-a/crawl-settings'
                config = client.put(path, json={'vendor': 'Brand', 'profileSlug': 'default',
                    'imageProfileSlug': 'store-settings-test-logo', 'applyJeminisePreset': False}).json()
                self.assertEqual(client.delete(image_path).status_code, 200)
                rejected = client.post('/api/v1/crawl-jobs', json={'urls': ['B0FR4MSS2H'], 'storeId': 'store-a',
                    'imageProfileSlug': 'default', 'storeCrawlSettingsUpdatedAt': config['updatedAt']})
                self.assertEqual(rejected.status_code, 422)
                self.assertIn('Unknown image profile', rejected.json()['detail'])

    def test_target_client_id_pins_job_to_selected_agent_even_when_peer_is_idle(self):
        from sqlalchemy import create_engine
        from engine.distributed.coordinator_models import Base, create_session_factory
        from engine.distributed.coordinator_store import CoordinatorStore
        from engine.distributed.global_admission_gate import GLOBAL_ADMISSION_GATE_ID, GlobalAdmissionGate
        with tempfile.TemporaryDirectory() as directory, ExitStack() as cleanup:
            url = f"sqlite:///{(Path(directory) / 'targeted.sqlite3').as_posix()}"
            engine = create_engine(url)
            cleanup.callback(engine.dispose)
            Base.metadata.create_all(engine)
            sessions = create_session_factory(engine)
            with sessions.begin() as session:
                session.add(GlobalAdmissionGate(id=GLOBAL_ADMISSION_GATE_ID, state='OPEN', revision=0))
            store = CoordinatorStore(sessions)
            store.save_store_crawl_settings('store-a', {
                'vendor': 'Brand A', 'profileSlug': 'default', 'imageProfileSlug': 'default', 'applyJeminisePreset': False,
            })
            store.register_client({
                'clientId': 'agent-idle', 'displayName': 'Idle PC', 'agentVersion': '5.3.28',
                'maxConcurrentInputs': 3, 'capabilities': {'amazon': True, 'etsy': False},
            })
            store.register_client({
                'clientId': 'agent-busy', 'displayName': 'Busy PC', 'agentVersion': '5.3.28',
                'maxConcurrentInputs': 3, 'capabilities': {'amazon': True, 'etsy': True},
            })
            # Unknown or offline client must be rejected
            with self.assertRaises(ValueError):
                store.create_job({'urls': ['B0CHILL001'], 'storeId': 'store-a', 'targetClientId': 'agent-missing'}, require_store_vendor=True)
            # Agent without Etsy capability must be rejected for Etsy jobs
            with self.assertRaises(ValueError):
                store.create_job({'urls': ['1876543210'], 'storeId': 'store-a', 'sourcePlatform': 'etsy', 'targetClientId': 'agent-idle'}, require_store_vendor=True)

            # Create a 2-ASIN job targeted at agent-busy while agent-idle is completely idle
            pinned = store.create_job({'urls': ['B0CHILL001', 'B0CHILL002'], 'storeId': 'store-a', 'targetClientId': 'agent-busy'}, require_store_vendor=True)
            self.assertEqual(pinned['settings']['targetClientId'], 'agent-busy')
            self.assertEqual(pinned['settings']['targetClientName'], 'Busy PC')
            self.assertEqual(store.lease_tasks('agent-idle', available_slots=1), [])
            first_claimed = store.lease_tasks('agent-busy', available_slots=1)
            self.assertEqual(len(first_claimed), 1)
            # Now agent-busy has higher load ratio (1/3) than agent-idle (0/3), yet must still claim its 2nd targeted task
            self.assertEqual(store.lease_tasks('agent-idle', available_slots=1), [])
            second_claimed = store.lease_tasks('agent-busy', available_slots=1)
            self.assertEqual(len(second_claimed), 1)
            self.assertEqual(second_claimed[0]['jobId'], pinned['id'])
            self.assertNotEqual(second_claimed[0]['taskId'], first_claimed[0]['taskId'])

    def test_preaureum_accepts_gallery_agents_and_converts_legacy_handbag_tables_before_seo(self):
        from engine.distributed.coordinator_store import CoordinatorStore
        from engine.distributed.coordinator_models import Base, create_session_factory
        from engine.distributed.global_admission_gate import GLOBAL_ADMISSION_GATE_ID, GlobalAdmissionGate
        from sqlalchemy import create_engine
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        sessions = create_session_factory(engine)
        with sessions.begin() as session:
            session.add(GlobalAdmissionGate(id=GLOBAL_ADMISSION_GATE_ID, state='OPEN', revision=0))
        store = CoordinatorStore(sessions)
        for key, supported in (("old", False), ("new", True)):
            store.register_client({"clientId": key, "displayName": key, "agentVersion": "5.3.38",
                                   "maxConcurrentInputs": 3, "capabilities": {"amazon": True, "preaureumProfilesV1": supported}})
        job = {"urls": ["B0FXGTZHC7"], "storeId": "preaureum", "profileSlug": "preaurem", "useProductProfiles": True}
        with self.assertRaisesRegex(ValueError, "Windows Agent"):
            store.create_job({**job, "targetClientId": "old"})
        created = store.create_job({**job, "urls": ["B0FXGTZHC7", "B0FXGTZHC8"]})
        self.assertTrue(created["settings"]["requiresPreaureumGallery"])
        self.assertFalse(store.lease_tasks("old", available_slots=1))
        self.assertEqual(store.lease_tasks("new", available_slots=1)[0]["jobId"], created["id"])

        store.register_client({"clientId": "gallery", "displayName": "Gallery", "agentVersion": "5.3.38",
                               "maxConcurrentInputs": 3, "capabilities": {"amazon": True, "mediaGalleryV2": True}})
        task = store.lease_tasks("gallery", available_slots=1)[0]
        raw = {"asin": "B0FXGTZHC8", "parentAsin": "B0FXGTZHC8", "sourceKey": "amazon:B0FXGTZHC8:color:blue",
               "id": "blue", "media": [{"url": "https://example.test/image.jpg"}],
               "sourceVariants": [{"asin": "B0FXGTZHC8", "price": {"amount": 2}}],
               "customization": {"textInputs": [{"id": "name"}]},
               "customizationAuditSource": {"textInputs": [{"id": "name"}], "optionGroups": [{"id": "a", "label": "Strap"}]},
               "variantMatrix": {"complete": True}, "preset": "preaureum_handbag_v1",
               "variants": [{"options": {"Size": "Bag size"}}]}
        store.accept_product(task["taskId"], "gallery", task["leaseId"], raw["id"], "checksum",
                             {"jobId": created["id"], "product": raw})
        converted = store.claim_product_items(worker_id="pipeline", store_id="preaureum", limit=1)[0]["product"]
        self.assertEqual(converted["productProfileResolution"], "pending_ai")
        self.assertIsNone(converted["preset"])
        self.assertEqual(converted["variants"], [])
        self.assertEqual(converted["sourceVariants"], raw["sourceVariants"])
        self.assertEqual(converted["customizationAuditSource"], raw["customizationAuditSource"])
        self.assertEqual(converted["coverCustomization"]["textInputs"], [{"id": "name"}])
        self.assertFalse(converted["coverCustomization"].get("optionGroups"))
