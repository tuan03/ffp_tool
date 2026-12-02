"""Conservative validation for restoring an unchanged, source-backed custom form.

This does not infer controls from artwork, remove controls or synthesize choices.
Empty optional preview/font arrays are valid unless an actual control references them.
"""
from copy import deepcopy
from datetime import timezone


CONTROL_TYPES = {
    'textInputs': ('text', 'TextInputComponent'),
    'imageInputs': ('image', 'ImageInputComponent'),
    'optionGroups': ('option', 'OptionChooserComponent'),
    'fontGroups': ('font', 'FontChooserComponent'),
    'colorGroups': ('color', 'ColorChooserComponent'),
}


def has_active_claim(claimed_by, expires_at, now):
    if claimed_by:
        return True
    if expires_at is None:
        return False
    expiry = expires_at if expires_at.tzinfo else expires_at.replace(tzinfo=timezone.utc)
    return expiry > now


def has_visual_customization_evidence(audit):
    return isinstance(audit, dict) and audit.get('hasVisibleCustomizationEvidence') is True


def validate_preserved_customizer(current, source):
    if not isinstance(current, dict) or not isinstance(source, dict):
        return None, 'SOURCE_SNAPSHOT_REQUIRED'
    if current.get('schemaVersion') != 1:
        return None, 'UNSUPPORTED_SCHEMA'
    controls = {}
    for key, (kind, component) in CONTROL_TYPES.items():
        entries = current.get(key)
        if not isinstance(entries, list):
            return None, 'CONTROL_ARRAY_REQUIRED:' + key
        source_entries = source.get(key) or []
        for entry in entries:
            if (not isinstance(entry, dict) or not entry.get('id') or entry['id'] in controls
                    or entry.get('type') != component or not entry.get('label')
                    or not isinstance(entry.get('required'), bool)):
                return None, 'INVALID_CONTROL:' + key
            if entry not in source_entries:
                return None, 'CONTROL_NOT_IN_SOURCE:' + key
            controls[entry['id']] = kind
            if kind in ('option', 'font', 'color'):
                options = entry.get('options')
                if not isinstance(options, list) or not options:
                    return None, 'MISSING_CHOICES:' + key
                ids = [x.get('id') for x in options if isinstance(x, dict)]
                if len(ids) != len(options) or not all(ids) or len(set(ids)) != len(ids):
                    return None, 'INVALID_CHOICES:' + key
                if entry.get('defaultOptionId') and entry['defaultOptionId'] not in ids:
                    return None, 'UNKNOWN_DEFAULT:' + key
            if entry.get('placementId') and entry['placementId'] not in {
                    p.get('id') for p in current.get('placements', []) if isinstance(p, dict)}:
                return None, 'MISSING_REFERENCED_PLACEMENT'
            if entry.get('regexChoice') and entry['regexChoice'] not in (current.get('regexChoices') or {}):
                return None, 'MISSING_REFERENCED_REGEX'
    if not controls:
        return None, 'VISUAL_REVIEW_REQUIRED_NO_CONTROLS'
    order = current.get('controlOrder')
    if (not isinstance(order, list) or len(order) != len(controls)
            or any(not isinstance(e, dict) or controls.get(e.get('id')) != e.get('type') for e in order)
            or len({e['id'] for e in order}) != len(controls)):
        return None, 'INVALID_CONTROL_ORDER'
    component_types = current.get('componentTypes') or {}
    for key, (_, component) in CONTROL_TYPES.items():
        if any(component_types.get(e['id']) != component for e in current[key]):
            return None, 'INVALID_COMPONENT_TYPE'
    if any(k not in component_types or v not in component_types
           for k, v in (current.get('componentParent') or {}).items()):
        return None, 'UNKNOWN_COMPONENT_PARENT'
    for key in ('source', 'product', 'surfaces', 'placements', 'regexChoices'):
        if current.get(key) != source.get(key):
            return None, 'SOURCE_ENVELOPE_DIFFERS:' + key
    def source_assets(value):
        return [{k: v for k, v in asset.items() if k not in ('alt', 'friendlyFileName')}
                for asset in value.get('assets', []) if isinstance(asset, dict)]
    if source_assets(current) != source_assets(source):
        return None, 'SOURCE_ENVELOPE_DIFFERS:assets'
    return deepcopy(current), None
