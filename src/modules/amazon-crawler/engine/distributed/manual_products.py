"""Operator uploads enter the product pipeline after collection."""
import hashlib
import io
import json
import re
import time
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse
from PIL import Image, ImageOps
from sqlalchemy import select
from starlette.concurrency import run_in_threadpool

from .coordinator_models import CoordinatorState, CrawlJob, CrawlProductItem, CrawlTask, utc_now


ROOT = Path(__file__).resolve().parents[5] / ".runtime" / "manual-products"
MAX_BYTES = 20 * 1024 * 1024


def folder(store_id, request_id):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", store_id) or not re.fullmatch("[a-f0-9]{32}", request_id):
        raise HTTPException(422, "Mã store hoặc lần nhập không hợp lệ.")
    return ROOT / store_id / request_id


def prepare_image(content):
    try:
        with Image.open(io.BytesIO(content), formats=["JPEG", "PNG", "WEBP"]) as image:
            if image.width * image.height > 50000000 or getattr(image, "is_animated", False):
                raise ValueError()
            image.load()
            if len(content) <= 8 * 1024 * 1024 and image.getexif().get(274, 1) == 1:
                return content, {"JPEG": "jpg", "PNG": "png", "WEBP": "webp"}[image.format]
            photo = ImageOps.exif_transpose(image)
            photo.thumbnail((4096, 4096))
            output = io.BytesIO()
            photo.save(output, "WEBP", quality=94)
            if output.tell() <= 8 * 1024 * 1024:
                return output.getvalue(), "webp"
    except (ValueError, OSError, Image.DecompressionBombError, SyntaxError):
        pass
    raise HTTPException(422, "Ảnh lỗi hoặc quá lớn. Hãy dùng JPG, PNG hoặc WebP tĩnh.")


def install_manual_products(app, store):
    prefix = "/api/v1/manual-products/{store_id}/{request_id}"

    def save(store_id, request_id, content):
        directory = folder(store_id, request_id)
        photo, extension = prepare_image(content)
        name = hashlib.sha256(photo).hexdigest() + "." + extension
        with store._job_creation_lock:
            directory.mkdir(parents=True, exist_ok=True)
            target = directory / name
            if not target.exists():
                if (directory / "submitted").exists() or len(list(directory.iterdir())) >= 40:
                    raise HTTPException(409, "Lần nhập đã đóng hoặc đã đầy. Hãy tạo lần nhập mới.")
                temporary = directory / (uuid4().hex + ".tmp")
                temporary.write_bytes(photo)
                temporary.replace(target)
        return {"name": name}

    @app.post(prefix + "/images")
    async def upload_manual_image(store_id: str, request_id: str, request: Request):
        content = bytearray()
        async for chunk in request.stream():
            if len(content) + len(chunk) > MAX_BYTES:
                raise HTTPException(413, "Ảnh vượt quá 20 MB.")
            content.extend(chunk)
        return await run_in_threadpool(save, store_id, request_id, bytes(content))

    @app.get(prefix + "/images/{name}")
    def manual_image(store_id: str, request_id: str, name: str):
        directory = folder(store_id, request_id)
        if not re.fullmatch(r"[a-f0-9]{64}\.(jpg|png|webp)", name) or not (directory / name).is_file():
            raise HTTPException(404)
        return FileResponse(directory / name, headers={"Cache-Control": "private, no-store"})

    @app.post(prefix)
    def submit_manual_product(store_id: str, request_id: str, payload: dict):
        directory = folder(store_id, request_id)
        names = payload.get("images")
        brief = payload.get("designBrief")
        preset = payload.get("profileKey")
        if not isinstance(brief, str) or not 1 <= len(brief.strip()) <= 4000 or not isinstance(preset, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", preset):
            raise HTTPException(422, "Chọn hồ sơ và nhập mô tả từ 1 đến 4000 ký tự.")
        if not isinstance(names, list) or not 1 <= len(names) <= 20 or not all(
                isinstance(n, str) and re.fullmatch(r"[a-f0-9]{64}\.(jpg|png|webp)", n) for n in names
        ) or len(set(names)) != len(names):
            raise HTTPException(422, "Cần 1 đến 20 ảnh khác nhau.")
        key = "manual:" + request_id
        product = {
            "sourceKey": key, "sourcePlatform": "manual", "id": request_id,
            "title": brief.strip()[:150], "designBrief": brief.strip(), "preset": preset,
            "productProfileResolution": "pending_ai", "customizerAuditStatus": "verified_static",
            "media": [{"id": n.split(".")[0], "kind": "image",
                       "url": f"https://manual.ffp.invalid/{store_id}/{request_id}/{n}"} for n in names],
        }
        checksum = hashlib.sha256(json.dumps(product, sort_keys=True).encode()).hexdigest()
        auto_sync = payload.get("autoSyncAfterSeo") is True
        with store._job_creation_lock, store.sessions.begin() as session:
            existing = session.scalar(select(CrawlJob).where(CrawlJob.external_request_id == key))
            if existing:
                if existing.settings.get("manualChecksum") != checksum or existing.settings.get("autoSyncAfterSeo") != auto_sync:
                    raise HTTPException(409, "Lần nhập này đã được gửi. Hãy tạo lần nhập mới.")
                return {"sourceKey": key}
            if any(not (directory / n).is_file() for n in names):
                raise HTTPException(422, "Ảnh chưa tải xong hoặc đã hết hạn.")
            record = session.get(CoordinatorState, store._store_vendor_key(store_id))
            config = json.loads(record.value) if record else {}
            if not config.get("vendor"):
                raise HTTPException(422, "Hãy lưu Vendor trong cấu hình store trước.")
            settings = {**(config.get("defaults") or {}), "storeId": store_id,
                        "vendor": config["vendor"], "vendorPolicyVersion": 1, "channel": "manual", "sourcePlatform": "manual",
                        "manualChecksum": checksum, "classificationMode": "automatic",
                        "useProductProfiles": True, "autoSyncAfterSeo": auto_sync}
            job = CrawlJob(id=uuid4().hex, external_request_id=key, settings=settings, status="completed",
                           requested_inputs=1, accepted_inputs=1, completed_at=utc_now())
            task = CrawlTask(id=uuid4().hex, job_id=job.id, ordinal=0, source=key, source_platform="manual",
                             source_product_id=request_id, canonical_url=key, status="completed")
            session.add(job)
            session.flush()
            session.add(task)
            session.flush()
            session.add(CrawlProductItem(id=uuid4().hex, job_id=job.id, task_id=task.id, source_key=key,
                                         product_id=request_id, client_id="manual", lease_id=request_id,
                                         checksum=checksum, raw_payload=product, status="received"))
            session.flush()
            (directory / "submitted").touch()
        return {"sourceKey": key}


def clean_manual_uploads():
    from shutil import rmtree
    for path in ROOT.glob("*/*"):
        if path.is_dir() and not path.is_symlink() and not (path / "submitted").exists() and path.stat().st_mtime < time.time() - 86400:
            rmtree(path, ignore_errors=True)
