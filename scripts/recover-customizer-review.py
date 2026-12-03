"""Audited, opt-in recovery of source-backed Customizer reviews.

Run inside the coordinator container. Defaults to a read-only assessment; explicit
--apply and --ids are required for writes. Never touches Shopify directly or resets
an existing sync operation. The normal coordinator sync worker owns all writes.
"""
import argparse
from collections import Counter
from copy import deepcopy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys

from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

engine_root = Path('/app/src/modules/amazon-crawler')
if not engine_root.exists():
    engine_root = Path(__file__).resolve().parents[1] / 'src/modules/amazon-crawler'
sys.path.insert(0, str(engine_root))
from engine.distributed.coordinator_models import CrawlJob, CrawlProductItem, ShopifyProductLink, ShopifyOperationIdempotency
from engine.distributed.coordinator_store import CoordinatorStore
from engine.distributed.protocol import utc_now, utc_iso
from engine.customizer_repair import CUSTOMIZER_REPAIR_BLOCKERS, repair_handbag_customizer

spec = importlib.util.spec_from_file_location('validation', Path(__file__).with_name('customizer-recovery-validation.py'))
validation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validation)

FAULTY_REASON = 'Authoritative placement and font choices are unavailable in current and source JSON.'
BLOCKER = 'Trường cá nhân hóa bắt buộc chưa ánh xạ được sang Customizer; đã chặn tự động sync.'


def assess(session, item, store_id, *, repair_foreign_selector=False):
    job = session.get(CrawlJob, item.job_id)
    if not job or job.settings.get('storeId') != store_id:
        return None, 'STORE_MISMATCH'
    result = item.shopify_result or {}; review = result.get('review') or {}
    blocker_messages = [BLOCKER]
    if repair_foreign_selector:
        blocker_messages.extend(CUSTOMIZER_REPAIR_BLOCKERS.values())
    if (item.status != 'waiting_review'
            or validation.has_active_claim(item.claimed_by, item.claim_expires_at, utc_now())
            or review.get('archivedAt') or review.get('syncStatus') != 'failed'
            or review.get('syncBlockers') not in [[message] for message in blocker_messages]
            or (item.normalized_payload or {}).get('customizerAuditStatus') != 'error'):
        return None, 'NOT_TARGET_BLOCKER'
    if result.get('productId') or result.get('success'):
        return None, 'EXISTING_SHOPIFY_RESULT'
    linked = session.scalar(select(ShopifyProductLink.id).where(
        ShopifyProductLink.store_id == store_id, ShopifyProductLink.source_key == item.source_key))
    request_id = 'product-sync:' + hashlib.sha256(item.source_key.encode()).hexdigest()
    operation = session.scalar(select(ShopifyOperationIdempotency.id).where(
        ShopifyOperationIdempotency.store_id == store_id, ShopifyOperationIdempotency.request_id == request_id))
    if linked or operation:
        return None, 'EXISTING_LINK_OR_OPERATION_REQUIRES_RECONCILIATION'
    gpt_id = (result.get('externalSeo') or {}).get('jobId')
    payload = session.execute(text("SELECT payload FROM gpt_jobs WHERE id=:id AND store_id=:store AND status='REVIEW_READY'"),
                              {'id': gpt_id, 'store': store_id}).scalar()
    payload = json.loads(payload) if isinstance(payload, str) else payload or {}
    audit = (payload.get('checkpoints') or {}).get('submission', {}).get('customizerAudit', {})
    if audit.get('action') != 'mark_error' or (not repair_foreign_selector and audit.get('reason') != FAULTY_REASON):
        return None, 'AUDIT_NOT_GENERATED_BY_FAULTY_BRANCH'
    if not validation.has_visual_customization_evidence(audit):
        return None, 'VISUAL_CUSTOMIZATION_EVIDENCE_REQUIRED'
    if (result.get('seo') or {}).get('status') != 'completed':
        return None, 'SEO_NOT_COMPLETE'
    classification = review.get('classification') or {}
    if job.settings.get('classificationMode') == 'automatic' and classification.get('status') != 'ready':
        return None, 'CLASSIFICATION_REQUIRED'
    if repair_foreign_selector:
        repaired, reason = repair_handbag_customizer(item.normalized_payload, payload)
        return (repaired, None) if repaired else (None, reason or 'FOREIGN_SELECTOR_NOT_FOUND')
    original = (payload.get('execution') or {}).get('originalSnapshot') or {}
    restored, reason = validation.validate_preserved_customizer(
        original.get('customization'), original.get('customizationAuditSource'))
    if reason:
        return None, reason
    return {**item.normalized_payload, 'customization': restored, 'customizerAuditStatus': 'verified_custom'}, None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--store', required=True)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--ids', nargs='+')
    parser.add_argument('--repair-foreign-selector', action='store_true',
                        help='Repair the paid selector mismatch with verified base and option prices.')
    parser.add_argument('--report', required=True, type=Path)
    parser.add_argument('--backup-dir', type=Path)
    args = parser.parse_args()
    if args.apply and (not args.ids or not args.backup_dir):
        parser.error('--apply needs explicit --ids and --backup-dir')
    db = create_engine(os.environ['AMAZON_COORDINATOR_DATABASE_URL'])
    sessions = sessionmaker(db, expire_on_commit=False)
    with sessions() as session:
        session.execute(text('SET TRANSACTION READ ONLY'))
        ids = args.ids or list(session.scalars(select(CrawlProductItem.id).join(CrawlJob).where(
            CrawlJob.settings['storeId'].as_string() == args.store,
            CrawlProductItem.normalized_payload['customizerAuditStatus'].as_string() == 'error')))
    report = []; counts = Counter()
    store = object.__new__(CoordinatorStore); store.sessions = sessions
    for item_id in ids:
        with sessions.begin() as session:
            if not args.apply:
                session.execute(text('SET TRANSACTION READ ONLY'))
            query = select(CrawlProductItem).where(CrawlProductItem.id == item_id)
            item = session.scalar(query.with_for_update() if args.apply else query)
            if item is None:
                counts['MISSING'] += 1; continue
            restored, reason = assess(session, item, args.store, repair_foreign_selector=args.repair_foreign_selector)
            status = reason or 'eligible'
            if args.apply and restored is not None:
                args.backup_dir.mkdir(parents=True, exist_ok=True)
                backup = args.backup_dir / (item_id + '.json')
                with backup.open('x', encoding='utf-8') as out:
                    json.dump({'id':item.id, 'status':item.status, 'checksum':item.checksum,
                               'normalizedPayload':item.normalized_payload,'shopifyResult':item.shopify_result,
                               'updatedAt':str(item.updated_at), 'claimedBy':item.claimed_by,
                               'claimExpiresAt':str(item.claim_expires_at)}, out, ensure_ascii=False)
                    out.flush(); os.fsync(out.fileno())
                result = deepcopy(item.shopify_result); review = result['review']
                review.update({'syncBlockers':[], 'syncError':None, 'syncStatus':'idle',
                    'decision':'approved', 'approvalSource':'operator_source_form_recovery',
                    'version':int(review.get('version') or 1)+1,'updatedAt':utc_iso(utc_now())})
                classification = review.get('classification') or {}
                if classification.get('seoTagProfile'):
                    classification['seoTagProfile']['isPersonalized'] = True
                    if not args.repair_foreign_selector:
                        tags = classification.get('derivedSeoTags') or []
                        classification['derivedSeoTags'] = list(dict.fromkeys([*tags,'personalized']))
                result['customizerRecovery'] = {'version':1,'at':utc_iso(utc_now()),
                    'reason':('Remove an unrelated paid selector using verified source choices and prices'
                              if args.repair_foreign_selector
                              else 'Restore unchanged source-backed controls after classification-driven false audit error'),
                    'backup':str(backup),'originalAuditPreservedInGptCheckpoint':True}
                item.normalized_payload = restored; item.shopify_result = result
                item.claim_expires_at = None
                item.updated_at = utc_now()
                item.checksum = hashlib.sha256(json.dumps(restored,sort_keys=True).encode()).hexdigest()
                CoordinatorStore._event(session,item.job_id,'customizer_source_form_recovered',{'productItemId':item.id,'storeId':args.store})
                status = 'restored'
            counts[status] += 1
            report.append({'id':item_id,'sourceKey':item.source_key,'status':status})
        if args.apply and status == 'restored':
            result = store.queue_product_review_sync(item_id)
            if not result or result.get('syncStatus') != 'queued':
                raise RuntimeError('Recovered review was not queued: ' + item_id)
    args.report.parent.mkdir(parents=True,exist_ok=True)
    args.report.write_text(json.dumps(report,indent=2),encoding='utf-8')
    print(json.dumps({'counts':dict(counts),'report':str(args.report)}))


if __name__ == '__main__':
    main()
