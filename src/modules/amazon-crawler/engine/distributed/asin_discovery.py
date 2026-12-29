"""Durable, store-scoped discovery cursor. Only the holder of a page lease may advance it."""
import re
import time
import uuid
from sqlalchemy import delete, func, select
from fastapi import HTTPException
from .discovery_models import DiscoveryCandidate as Candidate, DiscoveryProfile, DiscoveryRun as Run
from .discovery_shopify import collections, exact_index, shopify_seed_candidates
from .shopify_family_verification import GatewayReadUnavailable
from .cli_fleet import CliFleet
from .etsy_discovery import parse_seeds

ASIN = re.compile(r"[A-Z0-9]{10}")
ASIN_IN_URL = re.compile(r"/(?:dp|gp/product)/([A-Z0-9]{10})(?:[/?#]|$)", re.I)
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}")
VALID_MODES = ("keyword_expand", "keyword_only", "similar_from_seeds")
DEFAULT_MAX_SEARCH_PAGES = 3
DEFAULT_MAX_CAROUSEL_PAGES = 10
DEFAULT_MAX_SEEDS_PER_QUERY = 6
DEFAULT_MAX_EXPAND_DEPTH = 1


class VerificationError(ValueError):
    """Operator-safe reason to keep the current discovery page pending."""


def parse_seed_asins(values, *, max_count=50):
    seen = []
    for raw in values or []:
        if not isinstance(raw, str):
            continue
        for chunk in re.split(r"[\s,;]+", raw.strip()):
            if not chunk:
                continue
            url_match = ASIN_IN_URL.search(chunk)
            if url_match:
                asin = url_match.group(1).upper()
            elif chunk.lower().startswith(("http://", "https://")):
                continue
            elif ASIN.fullmatch(chunk.upper()):
                asin = chunk.upper()
            else:
                continue
            if asin not in seen:
                seen.append(asin)
                if len(seen) >= max_count:
                    return seen
    return seen


def catalog(value):
    if not isinstance(value, dict):
        return {}
    return {cli: [m for m in models[:128] if isinstance(m, str) and MODEL.fullmatch(m)]
            for cli, models in value.items() if cli in ("codex", "agy") and isinstance(models, list)}


def model_catalog(models, capabilities):
    models = catalog(models)
    capabilities = capabilities if isinstance(capabilities, dict) else {}
    details = {}
    for cli, names in models.items():
        offered = capabilities.get(cli)
        if not isinstance(offered, dict):
            continue
        details[cli] = {}
        for name in names:
            spec = offered.get(name)
            if not isinstance(spec, dict) or not isinstance(spec.get("levels"), list):
                continue
            levels = list(dict.fromkeys(level for level in spec["levels"][:16]
                                        if isinstance(level, str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,23}", level)))
            if levels:
                default = spec.get("default")
                details[cli][name] = {"levels": levels, "default": default if default in levels else None}
    return models, details


def apply_page(rows, page, keyword, *, found_via="search", seed_asin=None, etsy=False):
    for item in page:
        asin = item.get("asin")
        if not isinstance(asin, str) or not (re.fullmatch(r"[0-9]{6,20}", asin) if etsy else ASIN.fullmatch(asin)) or not isinstance(item.get("title"), str):
            raise ValueError("Dòng sản phẩm Amazon không hợp lệ.")
        if asin not in rows:
            entry = {"asin": asin, "title": item["title"][:600], "image": str(item.get("image") or "")[:1500],
                     "collection": "", "fit": "pending", "keywords": [], "status": "unknown"}
            if etsy:
                entry.update({key: item.get(key) for key in ("listingId", "priceUsd", "personalizable", "tags", "materials")})
            if found_via == "similar":
                entry["foundVia"] = "similar"
                if seed_asin:
                    entry["seedAsin"] = seed_asin
                carousel = item.get("carousel")
                if isinstance(carousel, str) and carousel:
                    entry["carousel"] = carousel[:40]
            rows[asin] = entry
        if keyword and keyword not in rows[asin]["keywords"]:
            rows[asin]["keywords"] = [*rows[asin]["keywords"], keyword]


def locked(session, run_id):
    run = session.scalar(select(Run).where(Run.id == run_id).with_for_update())
    if not run:
        raise HTTPException(404, "Không tìm thấy lượt tìm ASIN.")
    return run


class Discovery:
    def __init__(self, sessions, store, fleet=None):
        self.fleet = fleet or CliFleet()
        self.sessions = sessions
        self.store = store
        self.agents = {}
        self.efforts = {}
        self.agent_names = {}

    def register_models(self, agent, models, capabilities):
        self.agents[agent], self.efforts[agent] = model_catalog(models, capabilities)

    def supports(self, agent, runner, model, effort):
        return model in self.agents.get(agent, {}).get(runner, []) and (
            effort is None or effort in self.efforts.get(agent, {}).get(runner, {}).get(model, {}).get("levels", []))

    def can_resume_with_saved_cli(self, run):
        return (run.status == "paused" and not run.state.get("managedCli") and run.agent not in self.fleet.machines
                and self.supports(run.agent, run.state["runner"], run.state["model"], run.state.get("effort")))

    def choose_machine(self, db, *, agent, runner=None, require_similar=False, require_etsy=False):
        # A selected machine uses its local CLI configuration; an optional runner selects a specific CLI lane.
        chosen, execution = self.fleet.choose(db, "discovery", agent=agent, runner=runner, require_similar=require_similar, require_etsy=require_etsy)
        if agent:
            if not self.supports(chosen, execution["runner"], execution["model"], execution["effort"]):
                raise HTTPException(409, "Máy đã chọn chưa xác nhận cấu hình CLI cho tác vụ tìm ASIN.")
            execution["agentPinned"] = True
        execution["managedCli"] = True
        return chosen, execution

    def previously_expanded_asins(self, store, source="amazon"):
        expanded = set()
        with self.sessions() as session:
            for state in session.scalars(select(Run.state).where(Run.store == store, Run.status != "deleted")):
                if isinstance(state, dict) and state.get("sourcePlatform", "amazon") == source:
                    for asin in state.get("expandedSeeds") or []:
                        if isinstance(asin, str) and (source == "etsy" or ASIN.fullmatch(asin)):
                            expanded.add(asin)
        return expanded

    def shopify_seeds(self, store, *, collection_id="", query="", status="ALL", limit=None, include_expanded=False, shuffle=False, source="amazon"):
        excluded = () if include_expanded else self.previously_expanded_asins(store, source)
        return shopify_seed_candidates(
            store,
            collection_id=collection_id,
            title_query=query,
            status=status,
            limit=limit,
            exclude_asins=excluded,
            source=source,
            shuffle=shuffle,
        )

    def start(self, store, body):
        agent, runner, model = body.agent, body.runner, body.model
        source = getattr(body, "sourcePlatform", "amazon")
        require_etsy = source == "etsy"
        requested_mode = getattr(body, "mode", None)
        if requested_mode is not None and requested_mode not in VALID_MODES:
            raise HTTPException(422, "Chế độ tìm ASIN không hợp lệ.")
        if not agent and not runner:
            raise HTTPException(422, "Hãy chọn máy xử lý để bắt đầu tìm ASIN.")
        legacy = bool(agent and runner and model and agent not in self.fleet.machines)
        if legacy and require_etsy:
            raise HTTPException(409, "Cần Windows Agent hỗ trợ tìm Etsy.")
        mode = requested_mode or ("keyword_only" if legacy else "keyword_expand")
        if mode == "similar_from_seeds" and legacy:
            raise HTTPException(409, "Hãy cập nhật Windows Agent để mở rộng sản phẩm tương tự từ trang Amazon.")
        if mode != "similar_from_seeds" and not body.keyword and not body.niche:
            raise HTTPException(422, "Hãy nhập từ khóa muốn tìm.")
        if legacy and not self.supports(agent, runner, model, body.effort):
            raise HTTPException(409, "Agent, model hoặc mức suy luận đã chọn chưa khả dụng.")
        require_similar = mode == "similar_from_seeds"
        if not legacy:
            # Report unavailable machines before contacting Shopify. Recheck under lock when reserving.
            with self.sessions() as db:
                self.choose_machine(db, agent=agent, runner=runner, require_similar=require_similar, require_etsy=require_etsy)
        seed_queue = []
        request_label = body.keyword or body.request
        seed_context = body.keyword
        if mode == "similar_from_seeds":
            seed_source = getattr(body, "seedSource", None) or ("manual" if getattr(body, "seedAsins", None) else "shopify")
            seed_filter = (getattr(body, "seedFilter", None) or "").strip()
            if seed_source == "manual":
                asins = parse_seeds(body.seedListingIds or body.seedAsins) if require_etsy else parse_seed_asins(body.seedAsins)
                if not asins:
                    raise HTTPException(422, "Hãy nhập ít nhất 1 ASIN mẫu hợp lệ.")
                try:
                    titles = collections(store)
                except (ValueError, KeyError, TypeError) as error:
                    raise HTTPException(502, "Chưa tải được collection của store. Hãy thử lại.") from error
                seed_queue = [{"asin": asin, "title": "", "depth": 0, "keyword": ""} for asin in asins]
                request_label = seed_filter or f"Tương tự từ {len(asins)} ASIN mẫu ({asins[0]}{'...' if len(asins) > 1 else ''})"
                seed_context = seed_filter or None
            else:
                seed_collection = (getattr(body, "seedCollection", None) or "").strip()
                seed_status = (getattr(body, "seedStatus", None) or "ALL").strip().upper()
                raw_seed_limit = getattr(body, "seedLimit", None)
                seed_limit = max(1, min(500, int(raw_seed_limit))) if raw_seed_limit is not None else None
                include_expanded = bool(getattr(body, "includePreviouslyExpanded", False))
                try:
                    seed_data = self.shopify_seeds(
                        store,
                        collection_id=seed_collection,
                        query=seed_filter,
                        status=seed_status,
                        limit=seed_limit,
                        include_expanded=include_expanded,
                        shuffle=True,
                        source=source,
                    )
                except (ValueError, KeyError, TypeError) as error:
                    raise HTTPException(502, "Chưa tải được danh sách ASIN mẫu từ Shopify. Hãy thử lại.") from error
                titles = [entry["title"] for entry in seed_data["collections"]]
                seeds = seed_data["seeds"]
                if not seeds:
                    raise HTTPException(422, "Không có ASIN mẫu Shopify phù hợp (hoặc các ASIN đã được mở rộng trước đó).")
                col_title = next((c["title"] for c in seed_data["collections"] if c["id"] == seed_collection), "")
                parts = [part for part in (col_title, seed_filter) if part]
                request_label = (
                    f"Tương tự Shopify · {' · '.join(parts)}"
                    if parts
                    else (f"Tương tự Shopify ({len(seeds)} mẫu)" if seed_limit is not None else "Tương tự Shopify")
                )
                seed_queue = [{"asin": item["asin"], "title": item["title"], "depth": 0, "keyword": ""} for item in seeds]
                seed_context = seed_filter or col_title or None
        else:
            try:
                titles = collections(store)
            except (ValueError, KeyError, TypeError) as error:
                raise HTTPException(502, "Chưa tải được collection của store. Hãy thử lại.") from error
        max_carousel_pages = max(1, min(12, int(getattr(body, "maxCarouselPages", None) or DEFAULT_MAX_CAROUSEL_PAGES)))
        raw_max_pages = getattr(body, "maxSearchPages", None)
        with self.fleet.lock, self.sessions.begin() as session:
            execution = {"runner": runner, "model": model, "effort": body.effort}
            if not legacy:
                agent, execution = self.choose_machine(session, agent=body.agent, runner=runner, require_similar=require_similar, require_etsy=require_etsy)
            effective_mode = mode
            if effective_mode == "keyword_expand" and not require_etsy and not self.fleet.machines.get(agent, {}).get("similarDiscovery"):
                effective_mode = "keyword_only"
            if effective_mode == "keyword_expand":
                max_search_pages = max(1, min(10, int(raw_max_pages or DEFAULT_MAX_SEARCH_PAGES)))
            elif effective_mode == "keyword_only":
                max_search_pages = max(1, min(10, int(raw_max_pages))) if raw_max_pages else None
            else:
                max_search_pages = None
            state = {
                "sourcePlatform": source,
                "screening": True,
                "mode": effective_mode,
                "seed": seed_context,
                **execution,
                "niche": body.niche or "",
                "request": (request_label or "")[:2000].replace("ASIN mẫu", "listing mẫu") if require_etsy else (request_label or "")[:2000],
                "target": body.target,
                "collections": titles,
                "queries": [],
                "index": 0,
                "page": 1,
                "pages": 0,
                "dry": 0,
                "reason": "",
                "maxSearchPages": max_search_pages,
                "maxCarouselPages": max_carousel_pages,
                "maxSeedsPerQuery": DEFAULT_MAX_SEEDS_PER_QUERY if effective_mode == "keyword_expand" else 0,
                "maxExpandDepth": DEFAULT_MAX_EXPAND_DEPTH,
                "seedQueue": seed_queue,
                "expandedSeeds": [],
                "seedsExpanded": 0,
                "querySeedsQueued": 0,
                "querySearchDone": False,
                "expandingQuerySeeds": effective_mode == "similar_from_seeds",
                "lastSourceKind": "similar" if effective_mode == "similar_from_seeds" else "search",
                "lastSeedAsin": None,
                "lastSeedTitle": "",
            }
            run = Run(id=uuid.uuid4().hex, created=int(time.time()), store=store, agent=agent, status="queued", state=state)
            session.add(run)
            return run.id

    def assigned_agent(self, run_id):
        with self.sessions() as db:
            return db.scalar(select(Run.agent).where(Run.id == run_id))

    @staticmethod
    def activity_frame(run):
        s = run.state or {}
        expanding = bool(s.get("expandingQuerySeeds") and s.get("seedQueue"))
        current_seed = s["seedQueue"][0]["asin"] if expanding else s.get("lastSeedAsin")
        return {"type": "cli_activity", "kind": "discovery", "id": run.id, "store": run.store, "agent": run.agent,
                "sourcePlatform": s.get("sourcePlatform", "amazon"), "status": run.status, "reason": s.get("reason", ""), "runner": s.get("runner", ""),
                "model": s.get("model", ""), "matched": s.get("matched", 0), "target": s.get("target"),
                "keyword": (f"Tương tự {current_seed}" if expanding and current_seed else (s.get("lastKeyword") or s.get("seed"))),
                "displayPage": s.get("seedsExpanded", 0) + 1 if expanding else s.get("lastPage", s.get("page"))}

    def activity(self, run_id):
        with self.sessions() as db:
            run = db.get(Run, run_id)
            if run is None:
                return None
            return self.activity_frame(run)

    def claim(self, agent):
        return self.claim_and_report(agent)[0]

    def claim_and_report(self, agent, occupied=()):
        with self.sessions.begin() as session:
            run = session.scalar(select(Run).where(Run.agent == agent, Run.status == "queued")
                                 .order_by(Run.created, Run.id).limit(1).with_for_update(skip_locked=True))
            if not run:
                return None, None
            state = run.state
            if state.get("sourcePlatform") == "etsy" and not self.fleet.machines.get(agent, {}).get("etsyDiscovery"):
                run.status = "paused"
                run.state = {**state, "reason": "Máy chưa hỗ trợ tìm Etsy. Hãy cập nhật Windows Agent."}
                return None, run.id
            if state["runner"] in occupied:
                return None, None
            if not self.supports(agent, state["runner"], state["model"], state.get("effort")):
                run.status = "paused"
                run.state = {**state, "reason": "Model đã ngắt kết nối. Kiểm tra CLI trên máy Windows."}
                return None, run.id
            if state.get("pending") and "assessmentLimit" not in state:
                # Queued pages saved by older servers still need their Shopify precheck.
                run.status, run.lease = "checking", uuid.uuid4().hex
                run_id, lease = run.id, run.lease
            else:
                mode = state.get("mode", "keyword_only")
                run.status, run.lease = "running", uuid.uuid4().hex
                products = []
                keyword = None
                expand_asin = None
                seed_title = ""
                source_kind = state.get("lastSourceKind", "search")
                seed_asin = state.get("lastSeedAsin")
                if state.get("pending"):
                    records = session.scalars(select(Candidate).where(Candidate.run_id == run.id, Candidate.asin.in_(state["pending"][:state["assessmentLimit"]])).order_by(Candidate.asin))
                    products = [{k: r.details[k] for k in ("asin", "title", "image", "materials", "tags", "personalizable", "listingId")
                                 if k in r.details} for r in records]
                    keyword = state.get("lastKeyword")
                    seed_title = state.get("lastSeedTitle", "")
                elif mode != "similar_from_seeds" and not state["queries"]:
                    keyword = None
                elif state.get("expandingQuerySeeds") and state.get("seedQueue"):
                    current_seed = state["seedQueue"][0]
                    expand_asin = current_seed["asin"]
                    seed_title = current_seed.get("title", "")
                    keyword = current_seed.get("keyword") or state.get("lastKeyword")
                elif state["queries"] and state["index"] < len(state["queries"]):
                    keyword = state["queries"][state["index"]]
                else:
                    run.status, run.lease = "done", ""
                    run.state = {**state, "reason": "Đã hoàn tất tìm kiếm."}
                    return None, run.id
                assignment = {
                    "type": "discovery_assignment", "id": run.id, "lease": run.lease, "store": run.store,
                    "matched": state.get("matched", 0),
                    "sourcePlatform": state.get("sourcePlatform", "amazon"),
                    "displayPage": (
                        state.get("seedsExpanded", 0) + 1
                        if expand_asin
                        else (state.get("lastPage", state["page"]) if products else state["page"])
                    ),
                    "products": products,
                    **{k: state[k] for k in ("niche", "request", "target", "collections", "runner", "model", "page")},
                    "seed": state.get("seed"), "keyword": keyword, "effort": state.get("effort"),
                }
                if expand_asin:
                    assignment["expandAsin"] = expand_asin
                    assignment["seedTitle"] = seed_title
                    assignment["maxCarouselPages"] = state.get("maxCarouselPages", DEFAULT_MAX_CAROUSEL_PAGES)
                elif products:
                    assignment["sourceKind"] = source_kind
                    if seed_asin:
                        assignment["seedAsin"] = seed_asin
                    if seed_title:
                        assignment["seedTitle"] = seed_title
                return assignment, run.id
        self.verify(run_id, lease=lease)
        return None, run_id

    def set_captcha_waiting(self, agent, run_id, lease, waiting):
        with self.sessions.begin() as session:
            run = session.scalar(select(Run).where(Run.id == run_id).with_for_update())
            if not run or run.agent != agent or run.status != "running" or run.lease != lease:
                return False
            run.state = {**run.state, "waitingCaptcha": bool(waiting)}
            return True

    def disconnected(self, agent):
        with self.sessions.begin() as session:
            for run in session.scalars(select(Run).where(Run.agent == agent, Run.status.in_(["running", "queued"])).with_for_update()):
                run.lease, run.status = "", "paused"
                run.state = {**run.state, "waitingCaptcha": False, "reason": "Agent mất kết nối. Có thể tiếp tục từ trang đã lưu."}

    def receive(self, agent, msg):
        with self.sessions.begin() as session:
            run = locked(session, str(msg.get("id", "")))
            if run.agent != agent or run.status != "running" or run.lease != msg.get("lease"):
                return False
            state = dict(run.state)
            state["waitingCaptcha"] = False
            run.lease = ""
            mode = state.get("mode", "keyword_only")
            etsy = state.get("sourcePlatform") == "etsy"
            try:
                if msg.get("error"):
                    raise ValueError(str(msg["error"])[:300])
                if state.get("pending"):
                    batch = state["pending"][:state["assessmentLimit"]]
                    assessments = msg.get("assessments")
                    if not isinstance(assessments, dict) or set(assessments) != set(batch):
                        raise ValueError("Chưa nhận đủ đánh giá theo ASIN. Có thể tiếp tục từ nhóm đã lưu.")
                    for asin in batch:
                        verdict = assessments[asin]
                        if (not isinstance(verdict, dict) or verdict.get("fit") not in ("match", "reject", "review")
                                or not isinstance(verdict.get("reason"), str) or not verdict["reason"].strip()
                                or not isinstance(verdict.get("collection", ""), str)):
                            raise ValueError("Model trả đánh giá không hợp lệ.")
                    queued_seeds = list(state.get("seedQueue") or [])
                    expanded_set = set(state.get("expandedSeeds") or [])
                    queued_set = {item["asin"] for item in queued_seeds if isinstance(item, dict) and item.get("asin")}
                    max_seeds = int(state.get("maxSeedsPerQuery", DEFAULT_MAX_SEEDS_PER_QUERY))
                    seeds_queued = int(state.get("querySeedsQueued", 0))
                    can_enqueue_seeds = (
                        mode == "keyword_expand"
                        and state.get("lastSourceKind", "search") == "search"
                        and int(state.get("maxExpandDepth", DEFAULT_MAX_EXPAND_DEPTH)) >= 1
                    )
                    for row in session.scalars(select(Candidate).where(Candidate.run_id == run.id, Candidate.asin.in_(batch)).order_by(Candidate.asin)):
                        verdict = assessments[row.asin]
                        row.details = {**row.details, "fit": verdict["fit"], "reason": verdict["reason"].strip()[:350],
                                       "collection": verdict.get("collection", "").strip()[:200] if verdict["fit"] == "match" else ""}
                        title = verdict.get("resolvedTitle")
                        if isinstance(title, str) and title.strip():
                            row.details = {**row.details, "title": title.strip()[:600]}
                        if (can_enqueue_seeds and verdict["fit"] == "match" and seeds_queued < max_seeds
                                and row.asin not in expanded_set and row.asin not in queued_set):
                            queued_seeds.append({
                                "asin": row.asin,
                                "title": row.details.get("title", ""),
                                "depth": 0,
                                "keyword": state.get("lastKeyword") or "",
                            })
                            queued_set.add(row.asin)
                            seeds_queued += 1
                    if can_enqueue_seeds:
                        state["seedQueue"] = queued_seeds
                        state["querySeedsQueued"] = seeds_queued
                    state["pending"] = state["pending"][len(batch):]
                    self._advance_verified_page(session, run, state)
                elif mode != "similar_from_seeds" and not state["queries"]:
                    queries = msg.get("queries")
                    if not isinstance(queries, list):
                        raise ValueError("Model chưa trả từ khóa.")
                    state["queries"] = list(dict.fromkeys(q.strip() for q in queries[:8 if etsy else 100]
                                                           if isinstance(q, str) and 0 < len(q.strip()) <= 160))
                    if state.get("seed"):
                        seed = state["seed"]
                        state["queries"] = [seed, *(q for q in state["queries"] if q.casefold() != seed.casefold())]
                    if not state["queries"]:
                        raise ValueError("Model chưa trả từ khóa hợp lệ.")
                    count = msg.get("requestedCount")
                    if not state.get("seed") and state["target"] is None and type(count) is int and count > 0 and re.search(
                            rf"(?<!\d){count}(?!\d)", state["request"]):
                        state["target"] = count
                    run.status = "queued"
                elif msg.get("expandedAsin") or (state.get("expandingQuerySeeds") and state.get("seedQueue")):
                    seed_queue = list(state.get("seedQueue") or [])
                    if not seed_queue:
                        raise ValueError("Không còn ASIN mẫu cần mở rộng.")
                    expected_seed = seed_queue[0]
                    expanded_asin = str(msg.get("expandedAsin") or "").strip().upper()
                    if expanded_asin != expected_seed["asin"]:
                        raise ValueError("Kết quả mở rộng không khớp ASIN mẫu đang chờ.")
                    items = msg.get("rows")
                    if not isinstance(items, list) or len(items) > 250:
                        raise ValueError("Danh sách sản phẩm tương tự Amazon không hợp lệ.")
                    label_keyword = msg.get("etsyKeyword") or expected_seed.get("keyword") or f"similar:{expanded_asin}"
                    candidates = {}
                    apply_page(candidates, items, label_keyword, found_via="similar", seed_asin=expanded_asin, etsy=etsy)
                    stored = {r.asin: r for r in session.scalars(select(Candidate).where(
                        Candidate.run_id == run.id, Candidate.asin.in_(candidates)))} if candidates else {}
                    for asin, details in candidates.items():
                        record = stored.get(asin)
                        if record:
                            record.details = {**record.details, "keywords": list(dict.fromkeys(record.details["keywords"] + details["keywords"]))}
                        else:
                            session.add(Candidate(run_id=run.id, store=run.store, asin=asin, details=details))
                    state["seedQueue"] = seed_queue[1:]
                    expanded_seeds = list(state.get("expandedSeeds") or [])
                    if expanded_asin not in expanded_seeds:
                        expanded_seeds.append(expanded_asin)
                    state["expandedSeeds"] = expanded_seeds
                    state["seedsExpanded"] = int(state.get("seedsExpanded", 0)) + 1
                    state["pending"] = [a for a in candidates if a not in stored]
                    state["lastSourceKind"] = "similar"
                    state["lastSeedAsin"] = expanded_asin
                    state["lastSeedTitle"] = str(msg.get("seedTitle") or expected_seed.get("title") or "")[:600]
                    state["lastKeyword"] = label_keyword
                    state["pages"] = int(state.get("pages", 0)) + 1
                    run.status, run.lease = "checking", uuid.uuid4().hex
                else:
                    items = msg.get("rows")
                    if not isinstance(items, list) or len(items) > 150 or not isinstance(msg.get("more"), bool):
                        raise ValueError("Kết quả trang Amazon không hợp lệ.")
                    candidates = {}
                    apply_page(candidates, items, state["queries"][state["index"]], etsy=etsy)
                    added = 0
                    stored = {r.asin: r for r in session.scalars(select(Candidate).where(
                        Candidate.run_id == run.id, Candidate.asin.in_(candidates)))}
                    for asin, details in candidates.items():
                        record = stored.get(asin)
                        if record:
                            details = {**record.details, "keywords": list(dict.fromkeys(record.details["keywords"] + details["keywords"]))}
                            record.details = details
                        else:
                            session.add(Candidate(run_id=run.id, store=run.store, asin=asin, details=details))
                            added += 1
                    state["pending"] = [a for a in candidates if a not in stored]
                    state["lastSourceKind"] = "search"
                    state["lastSeedAsin"] = None
                    state["lastSeedTitle"] = ""
                    state["lastPage"] = state["page"]
                    state["lastKeyword"] = state["queries"][state["index"]]
                    state["pages"] += 1
                    state["dry"] = 0 if added else state["dry"] + 1
                    max_pages = state.get("maxSearchPages")
                    reached_page_cap = bool(max_pages and state["page"] >= max_pages)
                    if msg["more"] and state["dry"] < 3 and not reached_page_cap:
                        state["page"] += 1
                    elif mode == "keyword_expand":
                        state["querySearchDone"] = True
                    else:
                        state.update(index=state["index"] + 1, page=1, dry=0)
                    run.status, run.lease = "checking", uuid.uuid4().hex
            except (TypeError, AttributeError, ValueError) as error:
                run.status, state["reason"] = "paused", str(error)[:300]
            run.state = state
            return run.lease if run.status == "checking" else None

    def resolve_unknown_statuses(self, store, asins, source="amazon", fresh=False):
        if not asins:
            return {}, {}
        try:
            matches = (exact_index(store, fresh, key="etsy_listing_id") if source == "etsy"
                       else exact_index(store, fresh))
        except GatewayReadUnavailable as error:
            raise VerificationError("Không đọc được Shopify. Kiểm tra kết nối, proxy và quyền của store rồi thử lại.") from error
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise VerificationError("Shopify trả dữ liệu sản phẩm không hợp lệ hoặc thiếu trang. Chưa thể đối chiếu mã.") from error
        except Exception as error:
            raise VerificationError("Chưa tải được danh sách sản phẩm Shopify. Thử lại sau.") from error
        try:
            activity = {}
            for offset in range(0, len(asins), 200):
                batch = asins[offset:offset + 200]
                if source == "etsy":
                    entries = self.store.filter_etsy_activity(store, batch)["activity"]
                    activity.update({entry["listingId"]: entry["status"] for entry in entries})
                else:
                    entries = self.store.filter_asin_activity(store, batch)["entries"]
                    activity.update({entry["asin"]: entry["status"] for entry in entries})
            if set(asins) != activity.keys():
                raise ValueError("Incomplete queue verification")
        except Exception as error:
            raise VerificationError("Đã đọc Shopify nhưng chưa đối chiếu đủ mã trong Queue. Thử kiểm tra lại.") from error
        return matches, activity

    def verify(self, run_id, fresh=False, lease=None):
        with self.sessions() as session:
            run = session.get(Run, run_id)
            store = run.store
            source = run.state.get("sourcePlatform", "amazon")
            if run.status != "checking" or run.lease != lease:
                return
            unknown = select(Candidate.asin).where(Candidate.run_id == run_id, Candidate.decision != "removed",
                Candidate.details["status"].as_string() == "unknown")
            asins = list(session.scalars(unknown))
        try:
            matches, activity = self.resolve_unknown_statuses(store, asins, source, fresh)
        except VerificationError as error:
            with self.sessions.begin() as session:
                run = locked(session, run_id)
                if run.status == "checking" and run.lease == lease:
                    run.status, run.lease = "paused", ""
                    run.state = {**run.state, "reason": str(error)}
            return
        with self.sessions.begin() as session:
            run = locked(session, run_id)
            if run.status != "checking" or run.lease != lease:
                return
            run.lease = ""
            active = (Candidate.run_id == run_id, Candidate.decision != "removed")
            for row in session.scalars(select(Candidate).where(*active, Candidate.asin.in_(asins))):
                match = matches.get(row.asin)
                blocked = source == "etsy" and activity[row.asin] != "available"
                row.details = {**row.details, "status": "existing" if match or blocked else "missing",
                               "shopify": match, "activity": activity[row.asin]}
            state = dict(run.state)
            self._advance_verified_page(session, run, state)
            run.state = state

    def _advance_verified_page(self, session, run, state):
        active = (Candidate.run_id == run.id, Candidate.decision != "removed")
        session.flush()
        missing = (*active, Candidate.details["status"].as_string() == "missing")
        matched = select(func.count()).select_from(Candidate).where(*missing)
        if state.get("screening"):
            matched = matched.where(Candidate.details["fit"].as_string() == "match")
        count = session.scalar(matched)
        state["matched"] = count
        pending = state.get("pending", [])
        eligible = set(session.scalars(select(Candidate.asin).where(*missing, Candidate.asin.in_(pending))))
        state["pending"] = [asin for asin in pending if asin in eligible]
        state["assessmentLimit"] = min(12, max(0, state["target"] - count)) if state["target"] else 12
        mode = state.get("mode", "keyword_only")
        if state["target"] and count >= state["target"]:
            session.execute(delete(Candidate).where(*missing, Candidate.asin.in_(state["pending"]),
                Candidate.details["fit"].as_string() == "pending"))
            state["pending"] = []
            state["reason"], run.status = "Đã đạt số sản phẩm theo yêu cầu.", "done"
            return
        if not state["pending"]:
            if mode == "keyword_expand":
                if state.get("querySearchDone"):
                    state["querySearchDone"] = False
                    if state.get("seedQueue"):
                        state["expandingQuerySeeds"] = True
                    else:
                        state.update(index=state["index"] + 1, page=1, dry=0, querySeedsQueued=0,
                                     expandingQuerySeeds=False, lastSourceKind="search", lastSeedAsin=None, lastSeedTitle="")
                elif state.get("expandingQuerySeeds") and not state.get("seedQueue"):
                    state.update(index=state["index"] + 1, page=1, dry=0, querySeedsQueued=0,
                                 expandingQuerySeeds=False, lastSourceKind="search", lastSeedAsin=None, lastSeedTitle="")
        if mode == "similar_from_seeds" and not state["pending"] and not state.get("seedQueue"):
            run.status = "done"
            expanded_count = int(state.get("seedsExpanded", 0))
            state["reason"] = (
                f"Đã mở rộng xong {expanded_count} ASIN mẫu, đạt {count}/{state['target']} ASIN phù hợp chưa có."
                if state["target"]
                else f"Đã mở rộng xong {expanded_count} ASIN mẫu, tìm thấy {count} ASIN phù hợp chưa có."
            )
        elif (mode != "similar_from_seeds" and not state["pending"] and not state.get("expandingQuerySeeds")
              and state["queries"] and state["index"] >= len(state["queries"])):
            run.status = "done"
            state["reason"] = (f"Đã tìm hết từ khóa, đạt {count}/{state['target']} ASIN phù hợp chưa có."
                               if state["target"] else "Đã tìm hết các từ khóa và trang còn kết quả mới.")
        elif run.agent not in self.agents:
            state["reason"], run.status = "Agent đã ngắt kết nối. Chọn máy để tiếp tục.", "paused"
        else:
            state["reason"], run.status = "", "queued"

    def snapshot(self, store, requested, source="amazon"):
        source_filter = func.coalesce(Run.state["sourcePlatform"].as_string(), "amazon") == source
        with self.sessions() as session:
            profile = session.get(DiscoveryProfile, store)
            runs = session.execute(select(Run.id, Run.created, Run.state["request"].as_string().label("request"))
                                   .where(Run.store == store, Run.status != "deleted", source_filter).order_by(Run.created.desc(), Run.id.desc())).mappings().all()
            current = requested or (runs[0]["id"] if runs else None)
            run = session.scalar(select(Run).where(Run.store == store, Run.id == current, source_filter)) if current else None
            if requested and not run:
                raise HTTPException(404, "Không tìm thấy lượt tìm của store.")
            if run and run.status == "deleted":
                run = session.get(Run, runs[0]["id"]) if runs else None
            rows = []
            if run:
                records = list(session.scalars(select(Candidate).where(Candidate.run_id == run.id, Candidate.decision != "removed").order_by(Candidate.asin)))
                prior = {}
                if records:
                    # A selection may change after exporting; keep the audit label independently.
                    statement = select(Candidate.asin, Candidate.details["reviewHistory"]).where(
                        Candidate.store == store, Candidate.run_id.in_(select(Run.id).where(source_filter)),
                        Candidate.asin.in_(select(Candidate.asin).where(Candidate.run_id == run.id)))
                    for asin, history in session.execute(statement):
                        if history:
                            prior.setdefault(asin, set()).update(history)
                    prior = {asin: sorted(labels) for asin, labels in prior.items()}
                rows = [{**r.details, "decision": r.decision, "history": prior.get(r.asin, [])} for r in records]
            agents_snapshot = self.agents.copy()
            agent_names_snapshot = self.agent_names.copy()
            efforts_snapshot = self.efforts.copy()
            machines = self.fleet.discovery_machines(session, self.supports)
            machine_ids = {machine["id"] for machine in machines}
            for agent in agents_snapshot:
                if agent not in machine_ids:
                    machines.append({"id": agent, "name": agent_names_snapshot.get(agent, agent),
                                     "runner": None, "model": "", "effort": None, "similarDiscovery": False,
                                     "reason": "Cập nhật Windows Agent để bắt đầu lượt tìm mới trên máy này."})
            if source == "etsy":
                machines = [m for m in machines if m.get("etsyDiscovery")]
            run_payload = None
            if run:
                run_seed_queue = run.state.get("seedQueue") or []
                current_seed_asin = (
                    run_seed_queue[0]["asin"]
                    if run.state.get("expandingQuerySeeds") and run_seed_queue and isinstance(run_seed_queue[0], dict)
                    else None
                )
                run_payload = {
                    "id": run.id, "agent": run.agent, "status": run.status, **run.state,
                    "seedQueueCount": len(run_seed_queue),
                    "currentSeedAsin": current_seed_asin,
                    "canResumeWithSavedCli": self.can_resume_with_saved_cli(run),
                }
            return {"niche": profile.niche if profile else "", "machines": machines,
                    "agents": agents_snapshot, "agentNames": agent_names_snapshot,
                    "efforts": efforts_snapshot, "runs": [dict(r) for r in runs],
                    "run": run_payload,
                    "rows": rows}
