import importlib.util
from pathlib import Path
from datetime import datetime, timedelta, timezone
import unittest

spec = importlib.util.spec_from_file_location('recovery', Path(__file__).with_name('customizer-recovery-validation.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RecoveryValidationTests(unittest.TestCase):
    def test_expired_unowned_claim_does_not_block_recovery(self):
        now = datetime(2026, 11, 8, tzinfo=timezone.utc)
        self.assertFalse(module.has_active_claim(None, now - timedelta(seconds=1), now))
        self.assertTrue(module.has_active_claim('worker', now - timedelta(seconds=1), now))
        self.assertTrue(module.has_active_claim(None, now + timedelta(seconds=1), now))

    def test_recovery_requires_explicit_visual_customization_evidence(self):
        self.assertFalse(module.has_visual_customization_evidence({}))
        self.assertFalse(module.has_visual_customization_evidence({'hasVisibleCustomizationEvidence': False}))
        self.assertTrue(module.has_visual_customization_evidence({'hasVisibleCustomizationEvidence': True}))

    def fixture(self):
        return {'schemaVersion': 1, 'textInputs': [{'id':'name','type':'TextInputComponent','label':'Name','required':False}],
                'imageInputs':[], 'optionGroups':[], 'fontGroups':[], 'colorGroups':[], 'placements':[],
                'controlOrder':[{'id':'name','type':'text'}], 'componentTypes':{'name':'TextInputComponent'}, 'componentParent':{}}

    def test_empty_optional_font_and_preview_do_not_block_a_source_backed_form(self):
        original = self.fixture()
        restored, reason = module.validate_preserved_customizer(original, original)
        self.assertIsNone(reason)
        self.assertEqual(restored, original)
        self.assertIsNot(restored, original)

    def test_actual_missing_reference_is_blocked(self):
        original = self.fixture()
        original['textInputs'][0]['placementId']='missing'
        self.assertEqual(module.validate_preserved_customizer(original, original)[1], 'MISSING_REFERENCED_PLACEMENT')

    def test_control_not_in_source_is_not_approved(self):
        original = self.fixture(); source = self.fixture(); source['textInputs']=[]
        self.assertEqual(module.validate_preserved_customizer(original, source)[1], 'CONTROL_NOT_IN_SOURCE:textInputs')

    def test_empty_form_is_not_assumed_to_be_static_artwork(self):
        original = self.fixture(); original['textInputs']=[]
        self.assertEqual(module.validate_preserved_customizer(original, original)[1], 'VISUAL_REVIEW_REQUIRED_NO_CONTROLS')
