import asyncio
import uuid
from typing import Literal
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from .asin_discovery import Candidate, Run, locked
from .discovery_models import DiscoveryProfile


class NicheProfile(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    niche: str = Field(min_length=1, max_length=200)


class DiscoveryRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    mode: Literal["keyword_expand", "keyword_only", "similar_from_seeds"] | None = None
    keyword: str | None = Field(default=None, min_length=1, max_length=160)
    niche: str | None = Field(default=None, min_length=1, max_length=200)
    agent: str | None = Field(default=None, min_length=1, max_length=64)
    runner: Literal["codex", "agy"] | None = None
    model: str | None = Field(default=None, min_length=1, max_length=128)
    effort: str | None = Field(default=None, pattern=r"^[a-z][a-z0-9_-]{0,23}$")
    request: str = Field(default="", max_length=2000)
    target: int | None = Field(default=None, ge=1)
    maxSearchPages: int | None = Field(default=None, ge=1, le=10)
    maxCarouselPages: int | None = Field(default=None, ge=1, le=12)
    seedSource: Literal["shopify", "manual"] | None = None
    sourcePlatform: Literal["amazon", "etsy"] = "amazon"
    seedListingIds: list[str] = Field(default_factory=list, max_length=50)
    seedAsins: list[str] = Field(default_factory=list, max_length=50)
    seedFilter: str = Field(default="", max_length=200)
    seedCollection: str = Field(default="", max_length=128)
    seedStatus: Literal["ACTIVE", "ALL"] = "ALL"
    seedLimit: int | None = Field(default=None, ge=1, le=500)
    includePreviouslyExpanded: bool = False


class ReviewAction(BaseModel):
    action: Literal[
        "stop", "resume", "retry", "select", "clear", "exported", "dismissed",
        "approve_review", "remove_results", "delete_run",
    ]
    asins: list[str] = Field(default_factory=list)
    agent: str | None = Field(default=None, min_length=1, max_length=64)
    runner: Literal["codex", "agy"] | None = None
    model: str | None = None
    effort: str | None = Field(default=None, pattern=r"^[a-z][a-z0-9_-]{0,23}$")


def install_discovery(app, discovery, send_to_client, require_actor):
    router = APIRouter(dependencies=[Depends(require_actor)])

    async def report_progress(agent, run_id):
        frame = await asyncio.to_thread(discovery.activity, run_id)
        if frame and frame["agent"] == agent:
            await send_to_client(agent, frame)

    @router.get("/api/v1/asin-discovery/{store}/shopify-seeds")
    def shopify_seeds(
        store: str,
        collectionId: str = "",
        query: str = "",
        status: Literal["ACTIVE", "ALL"] = "ALL",
        limit: int = 20,
        includeExpanded: bool = False,
        sourcePlatform: Literal["amazon", "etsy"] = "amazon",
    ):
        try:
            return discovery.shopify_seeds(
                store,
                collection_id=collectionId,
                query=query,
                status=status,
                limit=max(1, min(50, limit)),
                include_expanded=includeExpanded,
                source=sourcePlatform,
            )
        except (ValueError, KeyError, TypeError) as error:
            raise HTTPException(502, "Chưa tải được danh sách ASIN mẫu từ Shopify. Hãy thử lại.") from error

    @router.get("/api/v1/asin-discovery/{store}")
    def read(store: str, runId: str = "", sourcePlatform: Literal["amazon", "etsy"] = "amazon"):
        return discovery.snapshot(store, runId, sourcePlatform)

    @router.post("/api/v1/asin-discovery/{store}")
    def start(store: str, body: DiscoveryRequest, background: BackgroundTasks):
        run_id = discovery.start(store, body)
        background.add_task(send_to_client, discovery.assigned_agent(run_id), {"type": "work_available"})
        return {"id": run_id}

    @router.post("/api/v1/asin-discovery/{store}/profile")
    def save_profile(store: str, body: NicheProfile):
        with discovery.sessions.begin() as session:
            session.merge(DiscoveryProfile(store=store, niche=body.niche))
        return {"niche": body.niche}

    @router.post("/api/v1/asin-discovery/{store}/{run_id}")
    def update(store: str, run_id: str, body: ReviewAction, background: BackgroundTasks):
        verified_matches, verified_activity = {}, {}
        if body.action == "approve_review":
            approve_asins = list(dict.fromkeys(body.asins))
            with discovery.sessions() as session:
                existing_run = session.get(Run, run_id)
                source = existing_run.state.get("sourcePlatform", "amazon") if existing_run else "amazon"
                unknown_asins = list(session.scalars(select(Candidate.asin).where(
                    Candidate.run_id == run_id,
                    Candidate.store == store,
                    Candidate.decision != "removed",
                    Candidate.asin.in_(approve_asins),
                    Candidate.details["fit"].as_string() == "review",
                    Candidate.details["status"].as_string() == "unknown",
                ))) if approve_asins else []
            if unknown_asins:
                try:
                    verified_matches, verified_activity = discovery.resolve_unknown_statuses(store, unknown_asins, source)
                except Exception as error:
                    raise HTTPException(502, "Chưa đối chiếu được Shopify cho ASIN này. Thử lại sau.") from error
        with discovery.fleet.lock, discovery.sessions.begin() as session:
            run = locked(session, run_id)
            if run.store != store:
                raise HTTPException(404, "Sai store của lượt tìm.")
            if run.status == "deleted" and body.action != "delete_run":
                raise HTTPException(404, "Lượt tìm đã được xóa.")
            if body.action == "delete_run" or (body.action == "stop" and run.status not in ("done", "paused")):
                if run.lease and run.status == "running":
                    background.add_task(send_to_client, run.agent, {"type": "discovery_cancel", "lease": run.lease})
                run.status, run.lease = ("deleted" if body.action == "delete_run" else "paused"), ""
                run.state = {**run.state, "reason": "Bạn đã dừng lượt tìm."}
                background.add_task(send_to_client, run.agent, discovery.activity_frame(run))
            elif body.action in ("resume", "retry"):
                if run.status != "paused":
                    raise HTTPException(409, "Trạng thái lượt tìm đã thay đổi.")
                managed = run.state.get("managedCli") or run.agent in discovery.fleet.machines
                if not managed and body.agent and body.agent not in discovery.fleet.machines and body.runner and body.model:
                    same_model = (run.agent, run.state["runner"], run.state["model"]) == (body.agent, body.runner, body.model)
                    effort = run.state.get("effort") if same_model and "effort" not in body.model_fields_set else body.effort
                    if not discovery.supports(body.agent, body.runner, body.model, effort):
                        raise HTTPException(409, "Agent, model hoặc mức suy luận đã chọn chưa khả dụng.")
                    run.agent = body.agent
                    run.state = {**run.state, "runner": body.runner, "model": body.model, "effort": effort}
                elif managed or body.agent:
                    if body.agent != run.agent or body.runner or not discovery.can_resume_with_saved_cli(run):
                        pinned = body.agent or (run.agent if run.state.get("agentPinned") else None)
                        preferred_runner = body.runner or (None if body.agent and body.agent != run.agent else run.state["runner"])
                        require_similar = run.state.get("mode") in ("similar_from_seeds", "keyword_expand")
                        run.agent, execution = discovery.choose_machine(
                            session,
                            agent=pinned,
                            runner=preferred_runner,
                            require_similar=require_similar,
                            require_etsy=run.state.get("sourcePlatform") == "etsy",
                        )
                        run.state = {**run.state, **execution}
                run.state = {**run.state, "reason": ""}
                run.status, run.lease = "checking", uuid.uuid4().hex
                background.add_task(discovery.verify, run.id, True, run.lease)
                background.add_task(send_to_client, run.agent, {"type": "work_available"})
            elif body.action in ("clear", "select", "dismissed", "exported", "approve_review", "remove_results"):
                asins = list(dict.fromkeys(body.asins))
                promoted = False
                for offset in range(0, len(asins), 500):
                    rows = session.scalars(select(Candidate).where(Candidate.run_id == run_id,
                        Candidate.asin.in_(asins[offset:offset + 500])).with_for_update())
                    for row in rows:
                        if body.action == "remove_results":
                            row.decision = "removed"
                            continue
                        if row.decision == "removed":
                            continue
                        if body.action == "approve_review":
                            if row.details.get("fit") == "review":
                                details = {**row.details, "fit": "match"}
                                if details.get("status") == "unknown" and row.asin in verified_activity:
                                    match = verified_matches.get(row.asin)
                                    details.update({
                                        "status": "existing" if match or (source == "etsy" and verified_activity[row.asin] != "available") else "missing",
                                        "shopify": match,
                                        "activity": verified_activity[row.asin],
                                    })
                                row.details = details
                                promoted = True
                            continue
                        if row.details["status"] != "missing" or (run.state.get("screening") and row.details.get("fit") != "match"):
                            continue
                        if body.action in ("exported", "dismissed"):
                            history = sorted(set(row.details.get("reviewHistory", [])) | {body.action})
                            row.details = {**row.details, "reviewHistory": history}
                        row.decision = {"select": "selected", "clear": ""}.get(body.action, body.action)
                if promoted or body.action == "remove_results":
                    session.flush()
                    matched_query = select(func.count()).select_from(Candidate).where(
                        Candidate.run_id == run_id,
                        Candidate.decision != "removed",
                        Candidate.details["status"].as_string() == "missing",
                    )
                    if run.state.get("screening"):
                        matched_query = matched_query.where(Candidate.details["fit"].as_string() == "match")
                    run.state = {**run.state, "matched": session.scalar(matched_query) or 0}
        if run.agent in discovery.fleet.machines and body.action in ("stop", "delete_run", "resume", "retry"):
            background.add_task(report_progress, run.agent, run_id)
        return {"id": run_id}

    app.include_router(router)
