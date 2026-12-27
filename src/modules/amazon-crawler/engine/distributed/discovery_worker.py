import asyncio
import re
from urllib.parse import urlencode, urlsplit
from bs4 import BeautifulSoup
from ..playwright_pool import CaptchaTimeout, PlaywrightPool
from ..retry_policy import AmazonAccessCooldown, FetchFailure
from .discovery_ai import ask


def result_title(card, asin, image):
    # A card may contain a brand heading before the linked product title.
    headings = card.select("h2")
    linked = []
    for heading in headings:
        link = heading.find_parent("a", href=True) or heading.find("a", href=True)
        if link and re.search(r"/(?:dp|gp/product)/" + asin + r"(?:[/?#]|$)", link["href"], re.I):
            linked.extend([heading.get_text(" ", strip=True), heading.get("aria-label", "")])
    alternatives = [h.get_text(" ", strip=True) or h.get("aria-label", "") for h in headings]
    if image:
        alternatives.append(image.get("alt", ""))
    best = max(linked, key=len, default="")
    if len(best.split()) < 4:
        best = max([best, *alternatives], key=len)
    return best.strip()


def parse_results(html):
    soup = BeautifulSoup(html, "html.parser")
    rows = {}
    for card in soup.select('[data-component-type="s-search-result"][data-asin]'):
        asin = card.get("data-asin", "").upper()
        if not re.fullmatch(r"[A-Z0-9]{10}", asin):
            continue
        image = card.select_one("img.s-image")
        title = result_title(card, asin, image)
        if not title:
            title = asin
        source = image.get("src", "") if image else ""
        rows[asin] = {"asin": asin, "title": title[:600],
                      "image": source if urlsplit(source).scheme == "https" else ""}
    if not rows and not re.search(r"\bno results for\b|\bdid not match any products\b",
                                  soup.get_text(" ", strip=True), re.I):
        raise ValueError("Amazon chưa trả danh sách sản phẩm có thể đọc. Đã giữ trang để thử lại.")
    return list(rows.values()), bool(soup.select_one("a.s-pagination-next[href]:not(.s-pagination-disabled)"))


def needs_photo(work, title, verdict):
    if not isinstance(verdict, dict):
        return False
    if verdict.get("fit") == "visual":
        return True
    intent = work.get("seed") or work.get("seedTitle") or (work.get("niche", "") + " " + work.get("request", ""))
    if (verdict.get("fit") == "match" and re.search(r"\b(?:NIV|New International Version)\b", intent, re.I)
            and re.search(r"\bbibles?\b", intent, re.I)
            and not re.search(r"\bbible\s+(?:covers?|cases?|bags?|sleeves?)\b", intent, re.I)
            and re.search(r"\b(?:covers?|cases?|journals?|notebooks?|sleeves?)\b", title, re.I)):
        return True
    # Marketplace titles sometimes advertise two incompatible silhouettes for the same bag.
    return (verdict.get("fit") == "match" and re.search(r"\bhand\s?bags?\b", intent, re.I) is not None
            and re.search(r"\b(tote|briefcase|backpack)s?\b", title, re.I) is not None
            and not re.search(r"\b(tote|briefcase|backpack)s?\b", intent, re.I))


def browser_pool(config, *, on_captcha=None, on_verified=None):
    captcha_timeout = 30 if config.limits.headless else 180
    return PlaywrightPool(profile_root=config.data_directory / "discovery-browser", profiles=1,
                          tabs_per_profile=1, headless=config.limits.headless, captcha_timeout=captcha_timeout,
                          zip_code="90001", on_captcha=on_captcha, on_verified=on_verified)


def _is_captcha_error(error):
    return isinstance(error, (CaptchaTimeout, AmazonAccessCooldown)) or (
        isinstance(error, FetchFailure) and error.reason in ("captcha", "captcha_skipped")
    )


async def perform(work, config, *, on_captcha=None, on_verified=None):
    etsy = work.get("sourcePlatform") == "etsy"
    if etsy and work.get("etsySeed"):
        from .discovery_images import evidence_sheet
        seed = work["etsySeed"]
        sheet, _ = await asyncio.to_thread(evidence_sheet, [seed])
        queries = (await ask(work, image_sheet=sheet)).get("queries")
        if not isinstance(queries, list) or not queries or not isinstance(queries[0], str) or not queries[0].strip():
            raise ValueError("Chưa tạo được từ khóa từ listing mẫu.")
        return {"etsyKeyword": queries[0].strip()[:160]}
    if work.get("products"):
        rows = [dict(row) for row in work["products"]]
        resolved = {}
        for row in rows:
            if etsy or len(row["title"].split()) >= 4:
                continue
            pool = browser_pool(config, on_captcha=on_captcha, on_verified=on_verified)
            try:
                html = await asyncio.wait_for(pool.read_discovery_page("https://www.amazon.com/dp/" + row["asin"]), 240)
            except (CaptchaTimeout, AmazonAccessCooldown, FetchFailure):
                break
            except (TimeoutError, RuntimeError):
                continue
            detail = BeautifulSoup(html, "html.parser").select_one("#productTitle")
            if detail and detail.get_text(" ", strip=True):
                row["title"] = resolved[row["asin"]] = detail.get_text(" ", strip=True)[:600]
        assessments = (await ask(work, rows)).get("assessments")
        if not isinstance(assessments, dict):
            raise ValueError("Model chưa trả đánh giá phù hợp cho sản phẩm.")
        visual = [row for row in rows if needs_photo(work, row["title"], assessments.get(row["asin"]))]
        if visual:
            from .discovery_images import evidence_sheet
            sheet, pictured = await asyncio.to_thread(evidence_sheet, visual)
            for row in visual:
                assessments[row["asin"]].update(fit="review", reason="Chưa đủ bằng chứng để xác định từ tiêu đề và ảnh.")
            if pictured:
                updated = (await ask(work, [row for row in visual if row["asin"] in pictured], sheet)).get("assessments")
                if not isinstance(updated, dict) or set(updated) != set(pictured):
                    raise ValueError("Model chưa đánh giá đủ ảnh sản phẩm.")
                assessments.update(updated)
        for asin, title in resolved.items():
            if isinstance(assessments.get(asin), dict):
                assessments[asin]["resolvedTitle"] = title
        return {"assessments": assessments}
    if etsy and (work.get("expandAsin") or work.get("keyword")):
        raise ValueError("Thiếu dữ liệu trang Etsy từ server.")
    if work.get("expandAsin"):
        seed_asin = str(work["expandAsin"]).strip().upper()
        pool = browser_pool(config, on_captcha=on_captcha, on_verified=on_verified)
        try:
            expanded = await asyncio.wait_for(
                pool.read_discovery_similar_items(
                    seed_asin,
                    max_carousel_pages=int(work.get("maxCarouselPages") or 10),
                ),
                300,
            )
        except Exception as error:
            if _is_captcha_error(error):
                raise ValueError("Hết thời gian chờ xác minh CAPTCHA trên máy Windows (3 phút). Hãy hoàn tất xác minh trên trình duyệt rồi bấm Tiếp tục.") from error
            detail = str(error).strip()[:160]
            suffix = f" ({detail})" if detail else ""
            raise ValueError(f"Chưa đọc được sản phẩm tương tự từ {seed_asin}{suffix}.") from error
        return {
            "expandedAsin": seed_asin,
            "seedTitle": str(expanded.get("seedTitle") or "")[:600],
            "rows": expanded.get("rows") or [],
            "carouselsRead": int(expanded.get("carouselsRead") or 0),
            "more": False,
        }
    if work["keyword"] is None:
        plan = await ask(work)
        return {"queries": plan.get("queries"), "requestedCount": plan.get("requestedCount")}
    pool = browser_pool(config, on_captcha=on_captcha, on_verified=on_verified)
    url = "https://www.amazon.com/s?" + urlencode({"k": work["keyword"], "page": work["page"],
                                                    "language": "en_US", "currency": "USD"})
    try:
        html = await asyncio.wait_for(pool.read_discovery_page(url), 300)
    except Exception as error:
        if _is_captcha_error(error):
            raise ValueError("Hết thời gian chờ xác minh CAPTCHA trên máy Windows (3 phút). Hãy hoàn tất xác minh trên trình duyệt rồi bấm Tiếp tục.") from error
        raise ValueError("Chưa mở được trang Amazon hoặc chưa xác nhận được ZIP Mỹ 90001.") from error
    rows, more = parse_results(html)
    return {"rows": rows, "more": more}
