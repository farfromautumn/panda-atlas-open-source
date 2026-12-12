import json
import os
import urllib.parse
from collections import Counter
from collections.abc import Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from functools import partial
from hashlib import sha256
from logging import getLogger
from math import isfinite
from pathlib import Path
from time import perf_counter
from typing import Literal

import httpx
from dotenv import dotenv_values
from fastapi import BackgroundTasks, Depends, FastAPI, File, Form, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse, Response
from langchain.chat_models import init_chat_model
from langgraph.checkpoint.sqlite import SqliteSaver
from pydantic import HttpUrl, TypeAdapter, ValidationError

from .active_research import ActiveResearch, router as research_router
from .db_health import router as db_health_router
from .operations_center import router as operations_router
from .ai_service import AIConfigInput, AIEnvDefaults, AISaveInput, AIService, find_codebuddy_cli
from .auth import Account, Actor, Auth, Login, LoginResult, guest_can_read
from .demo import DEMO_SOURCES, DEMO_TITLE, demo_domain
from .demo_seed import restore_demo_seed
from .domain import DomainBatch, TIER_RULE_STATUS, TierRules, TrustedSource, VerifyOptions
from .guest_collection import PREFIX as GUEST_COLLECTION_PATH
from .guest_collection import CollectionCORS, GuestCollection, GuestConfig, router as guest_collection_router
from .home_carousel import init_home_banner_tables
from .home_carousel_routes import router as home_carousel_router
from .intake_demo import IntakeDemo, IntakeReview
from .learning import (
    Experience, ExperienceDecision, ExperienceInput, LearningStore, PersonNote, QualityEvent, QualityInput,
)
from .miniprogram_compat import router as miniprogram_router
from .public_wiki_api import router as public_wiki_router
from .public_good import ensure_tables as ensure_public_good_tables
from .public_good_routes import router as public_good_router
from .public_interactions import ensure_interaction_tables
from .public_interaction_routes import router as public_interaction_router
from .mirror import authorize as authorize_mirror_import
from .mirror import import_snapshot
from .models import (
    Batch, BatchInput, CandidateEvent, CandidateInput, ConfirmInput, DatasetScope, Entry, EntryDetail,
    EntryInput, Job, Profile, Review, ReviewInput,
)
from .search import HttpSearchProvider, SearchProvider
from .research_web import ResearchWeb, resolve_addresses
from .research_experiences import init_experience_tables, router as experiences_router
from .store import JobPlan, Store, StoreError
from .v4 import V4Store, domain_binding, run_domain_job
from .v6 import (
    AssistantInput, AssistantTurn, ReviewAssistant, SourceReliability, Timeline,
    entity_timeline, experience_evidence, latest_runs, scoped_experiences, source_reliability, workload_metrics,
)
from .verification import BudgetExhausted, Verifier
from .workbooks import MAX_UPLOAD, WorkbookImport, adapt_workbook, build_export, preview, read_workbook


ROOT = Path(__file__).resolve().parents[1]
LOG = getLogger(__name__)
LOCAL_ORIGINS = ("http://localhost:5173", "http://127.0.0.1:5173")
LOCAL_HOSTS = ("127.0.0.1", "localhost", "[::1]")
MIRROR_WRITE_ALLOWLIST = frozenset({
    ("POST", "/api/v1/auth/login"),
    ("POST", "/api/v1/auth/logout"),
    ("POST", "/api/v1/mirror/import"),
    ("POST", "/api/v1/research/copilot/chat"),
})


@dataclass(frozen=True)
class Settings:
    path: Path
    profile: Profile | None = None
    export_enabled: bool = False
    job_call_limit: int = 100
    model_id: str | None = None
    model_base: str | None = None
    model_key: str | None = field(default=None, repr=False)
    ai_master_key: str | None = field(default=None, repr=False)
    ai_workload_approved: bool = False
    verification_version: Literal["v1", "v2"] = "v2"
    experience_memory: bool = False
    adaptive_scoring: bool = False
    quality_alpha: float = 2
    quality_beta: float = 2
    auth_required: bool = True
    allow_guest_demo: bool = False
    auth_secret: str | None = field(default=None, repr=False)
    accounts: dict[str, Account] = field(default_factory=dict, repr=False)
    cors_origins: tuple[str, ...] = LOCAL_ORIGINS
    allowed_hosts: tuple[str, ...] = LOCAL_HOSTS
    trusted_sources: tuple[TrustedSource, ...] = ()
    tier_rules: TierRules = field(default_factory=TierRules)
    search_endpoint: HttpUrl | None = None
    search_key: str | None = field(default=None, repr=False)
    seed_demo: bool = False
    intake_demo_enabled: bool = False
    xlsx_enabled: bool = True
    token_cost_per_1000: float | None = None
    mirror_read_only: bool = False
    mirror_token: str | None = field(default=None, repr=False)
    demo_open_readonly: bool = False
    demo_full_experience: bool = False
    guest_collection: GuestConfig = field(default_factory=GuestConfig)
    ai_env: AIEnvDefaults | None = field(default=None, repr=False)
    demo_seed_url: str | None = None
    demo_seed_sha256: str | None = None
    demo_seed_force: bool = False

    @classmethod
    def load(cls):
        config = {**dotenv_values(ROOT / "backend/.env", interpolate=False), **dotenv_values(ROOT / ".env", interpolate=False),
                  **os.environ}
        profile_path = config.get("ENCYCLOPEDIA_PROFILE")
        profile = Profile.model_validate_json((ROOT / profile_path).read_text(encoding="utf-8-sig")) if profile_path else None
        job_limit = int(config.get("ENCYCLOPEDIA_JOB_CALL_LIMIT") or 100)
        if not 3 <= job_limit <= 100:
            raise ValueError("ENCYCLOPEDIA_JOB_CALL_LIMIT must be between 3 and 100")
        version = config.get("ENCYCLOPEDIA_VERIFICATION_VERSION") or "v2"
        if version not in {"v1", "v2"}:
            raise ValueError("ENCYCLOPEDIA_VERIFICATION_VERSION must be v1 or v2")
        alpha = float(config.get("ENCYCLOPEDIA_QUALITY_ALPHA") or 2)
        beta = float(config.get("ENCYCLOPEDIA_QUALITY_BETA") or 2)
        if not (isfinite(alpha) and isfinite(beta) and alpha > 0 and beta > 0 and isfinite(alpha + beta)):
            raise ValueError("Beta prior parameters must be positive finite numbers")
        model_id = model_base = model_key = None
        ai_master_key = config.get("PANDA_AI_ENCRYPTION_KEY") or None
        model_approved = config.get("ENCYCLOPEDIA_MODEL_DATA_APPROVED") == "true"
        if model_approved and not ai_master_key:
            model_id = config.get("ENCYCLOPEDIA_MODEL_ID")
            model_base = config.get("ENCYCLOPEDIA_MODEL_BASE_URL")
            model_key = config.get("ENCYCLOPEDIA_MODEL_API_KEY")
            if not (model_id and model_base and model_key):
                raise ValueError("Approved model access requires model ID, base URL and API key")
            endpoint = httpx.URL(model_base)
            local = endpoint.host in {"localhost", "127.0.0.1", "::1"}
            if (not endpoint.host or endpoint.username or endpoint.password or endpoint.query
                    or endpoint.fragment or (endpoint.scheme != "https" and not (local and endpoint.scheme == "http"))):
                raise ValueError("Model endpoint requires HTTPS or loopback HTTP")
        search_key = config.get("PANDA_SEARCH_API_KEY") if config.get("PANDA_SEARCH_APPROVED") == "true" else None
        search_endpoint = config.get("PANDA_SEARCH_ENDPOINT") if search_key else None
        token_cost = float(config["PANDA_MODEL_TOKEN_COST_PER_1K"]) if config.get("PANDA_MODEL_TOKEN_COST_PER_1K") else None
        if token_cost is not None and (not isfinite(token_cost) or token_cost < 0):
            raise ValueError("PANDA_MODEL_TOKEN_COST_PER_1K must be finite and nonnegative")
        ai_env = AIEnvDefaults.from_config(config)
        demo_seed_url = (config.get("PANDA_DEMO_SEED_URL") or "").strip()
        if demo_seed_url:
            seed_parts = urllib.parse.urlsplit(demo_seed_url)
            if seed_parts.scheme.lower() != "https" or not seed_parts.hostname:
                raise ValueError("PANDA_DEMO_SEED_URL must be an absolute https URL")
        demo_seed_sha256 = (config.get("PANDA_DEMO_SEED_SHA256") or "").strip().lower() or None
        if demo_seed_sha256 and (len(demo_seed_sha256) != 64
                                 or any(char not in "0123456789abcdef" for char in demo_seed_sha256)):
            raise ValueError("PANDA_DEMO_SEED_SHA256 must be a 64-character hex digest")
        allow_guest_demo = config.get("PANDA_ALLOW_GUEST_DEMO") == "true"
        demo_full_experience = allow_guest_demo and (
            config.get("PANDA_DEMO_OPEN_FULL") == "true"
            or config.get("PANDA_DEMO_FULL_EXPERIENCE") == "true"
        )
        return cls(
            path=ROOT / (config.get("ENCYCLOPEDIA_DB") or "data/encyclopedia.sqlite3"),
            profile=profile,
            export_enabled=config.get("ENCYCLOPEDIA_EXPORT_APPROVED") == "true",
            job_call_limit=job_limit,
            model_id=model_id, model_base=model_base, model_key=model_key,
            ai_master_key=ai_master_key, ai_workload_approved=model_approved,
            verification_version=version, quality_alpha=alpha, quality_beta=beta,
            experience_memory=config.get("ENCYCLOPEDIA_EXPERIENCE_MEMORY") == "true",
            adaptive_scoring=config.get("ENCYCLOPEDIA_ADAPTIVE_SCORING") == "true",
            auth_required=config.get("PANDA_AUTH_REQUIRED") != "false",
            allow_guest_demo=allow_guest_demo,
            auth_secret=config.get("PANDA_AUTH_SECRET"),
            accounts=TypeAdapter(dict[str, Account]).validate_json(config.get("PANDA_DEMO_USERS_JSON") or "{}"),
            cors_origins=tuple((config.get("PANDA_CORS_ORIGINS") or ",".join(LOCAL_ORIGINS)).split(",")),
            allowed_hosts=tuple((config.get("PANDA_ALLOWED_HOSTS") or ",".join(LOCAL_HOSTS)).split(",")),
            trusted_sources=tuple(TypeAdapter(list[TrustedSource]).validate_json(config.get("PANDA_TRUSTED_SOURCES_JSON") or "[]")),
            tier_rules=TierRules.model_validate_json(config.get("PANDA_TIER_RULES_JSON") or "{}"),
            search_endpoint=HttpUrl(search_endpoint) if search_endpoint else None,
            search_key=search_key,
            intake_demo_enabled=config.get("PANDA_INTAKE_DEMO_ENABLED") == "true",
            seed_demo=config.get("PANDA_SEED_DEMO") == "true",
            xlsx_enabled=config.get("PANDA_XLSX_EXPORT_ENABLED") != "false",
            token_cost_per_1000=token_cost,
            mirror_read_only=config.get("PANDA_MIRROR_READ_ONLY") == "true",
            mirror_token=config.get("PANDA_MIRROR_TOKEN") or None,
            demo_open_readonly=config.get("PANDA_DEMO_OPEN_READONLY") == "true",
            demo_full_experience=demo_full_experience,
            guest_collection=GuestConfig.load(config),
            ai_env=ai_env,
            demo_seed_url=demo_seed_url or None,
            demo_seed_sha256=demo_seed_sha256,
            demo_seed_force=config.get("PANDA_DEMO_SEED_FORCE") == "true",
        )


def run_job(
    store: Store, verifier: Verifier, job: Job, entries: list[Entry], limit: int,
    learning: LearningStore | None = None, settings: Settings | None = None,
):
    if not store.mark_running(job.id):
        return
    try:
        previous = store.saved_runs(job.id)
        limit -= sum(run.model_calls for run in previous.values())
        knowledge = None
        if learning and settings and verifier.version == "v2" and (settings.experience_memory or settings.adaptive_scoring):
            knowledge = learning.snapshot(
                verifier.profile.entry_type, job.source_kind, job.created_at,
                alpha=settings.quality_alpha, beta=settings.quality_beta,
                memory=settings.experience_memory, scoring=settings.adaptive_scoring,
            )
        for entry in entries:
            if entry.id in previous:
                continue
            if limit < 3 and verifier.profile.sources.get(entry.code):
                raise BudgetExhausted
            adaptation = knowledge.for_entry(
                entry, verifier.profile.sources.get(entry.code, []), settings.experience_memory, settings.adaptive_scoring,
            ) if knowledge and settings else None
            started = perf_counter()
            state = verifier.run(entry, limit, f"{job.id}:{entry.id}", adaptation=adaptation)
            visited_sources = [source for source in state["catalog"] if source.key in state["visited"]]
            run = store.save_run(
                job, entry, state["results"], state["calls"], state["errors"], visited_sources,
                audit_feedback=state["feedback"], termination_reason=state["termination_reason"],
                model_tokens=None if state["missing_usage"] else state["model_tokens"],
                applied_experiences=state.get("applied_experiences"),
                elapsed_seconds=perf_counter() - started, page_visits=len(visited_sources),
            )
            limit -= run.model_calls
    except BudgetExhausted:
        store.finish_job(job.id, error="model_call_budget_exhausted")
    except Exception as exc:
        LOG.warning("Verification %s failed (%s)", job.id, type(exc).__name__)
        store.finish_job(job.id, error="verification_failed")
    else:
        store.finish_job(job.id)


def validate_entries(profile: Profile | None, entry_type: str, entries: list[Entry] | list[EntryInput]):
    if profile is None:
        raise StoreError(503, "entry_profile_not_configured")
    if entry_type != profile.entry_type:
        raise StoreError(422, "entry_type_does_not_match_profile")
    if any(entry.fields.keys() != profile.fields.keys() for entry in entries):
        raise StoreError(422, "entry_fields_do_not_match_profile")


def create_app(
    settings: Settings | None = None, test_verifier: Verifier | None = None, *,
    test_search_provider: SearchProvider | None = None, test_source_transport: httpx.BaseTransport | None = None,
    test_ai_transport: httpx.BaseTransport | None = None,
    test_research_transport: httpx.BaseTransport | None = None,
    test_research_resolver: Callable[[str, int], list[str]] = resolve_addresses,
) -> FastAPI:
    config = settings or Settings.load()
    auth_required = config.auth_required or not config.allow_guest_demo
    demo_full_experience = config.demo_full_experience and config.allow_guest_demo
    effective_mirror_read_only = config.mirror_read_only and not demo_full_experience
    local_cli_enabled = (
        not config.mirror_read_only
        and not config.demo_open_readonly
        and not config.demo_full_experience
        and os.environ.get("PANDA_DISABLE_LOCAL_CLI") != "true"
        and find_codebuddy_cli() is not None
    )
    intake_demo_enabled = config.allow_guest_demo and config.intake_demo_enabled
    learning_policy = (config.experience_memory, config.adaptive_scoring, config.quality_alpha, config.quality_beta)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        store = Store(config.path)
        store.setup()
        ensure_public_good_tables(store)
        ensure_interaction_tables(store)
        init_experience_tables(config.path)
        init_home_banner_tables(config.path)
        learning = LearningStore(store)
        learning.setup()
        assistant = ReviewAssistant(store)
        assistant.setup()
        app.state.store = store
        app.state.ai_service = AIService(store, config.ai_master_key, allow_workload=config.ai_workload_approved,
                                        transport=test_ai_transport, env_defaults=config.ai_env,
                                        local_cli_enabled=local_cli_enabled)
        app.state.research = ActiveResearch(store, app.state.ai_service,
                                            ResearchWeb(transport=test_research_transport, resolver=test_research_resolver))
        app.state.guest_collection = (
            GuestCollection(config.guest_collection, web=app.state.research.web)
            if config.guest_collection.enabled and config.demo_open_readonly and config.mirror_read_only else None
        )
        app.state.learning = learning
        app.state.assistant = assistant
        app.state.v4 = V4Store(store)
        app.state.auth = Auth(store, config.auth_secret, config.accounts,
                              allow_guest_demo=config.allow_guest_demo,
                              demo_open_readonly=config.demo_open_readonly,
                              demo_full_experience=demo_full_experience)
        app.state.settings = config
        app.state.intake_demo = IntakeDemo(config.path.with_name(config.path.name + '.intake-demo.sqlite3')) if intake_demo_enabled else None
        app.state.kind = "test_fixture" if test_verifier else "live"
        if config.demo_seed_url:
            restore_demo_seed(config.path, url=config.demo_seed_url, sha256_hex=config.demo_seed_sha256,
                              force=config.demo_seed_force)
        with httpx.Client(
            timeout=8, follow_redirects=False, trust_env=False, transport=test_source_transport,
            headers={"User-Agent": "EncyclopediaVerification/0.1", "Accept-Encoding": "identity"},
        ) as client, SqliteSaver.from_conn_string(str(config.path)) as saver:
            verifier = test_verifier
            model = None
            if config.model_id:
                model = init_chat_model(
                    config.model_id, model_provider="openai", base_url=config.model_base,
                    api_key=config.model_key, timeout=20, max_retries=0, max_tokens=900,
                    use_responses_api=False,
                )
            if verifier is None and config.profile is not None and model:
                durable = config.verification_version == "v2"
                verifier = Verifier(config.profile, model, client, version=config.verification_version,
                                    saver=saver if durable else None, store=store if durable else None)
            app.state.model = model
            app.state.web_client = client
            app.state.search = test_search_provider or (
                HttpSearchProvider(client, config.search_endpoint, config.search_key)
                if config.search_endpoint and config.search_key else None
            )
            allowed = {source.domain: source for source in config.trusted_sources if source.dataset_scope == "institution_official"}
            if config.profile:
                for records in config.profile.sources.values():
                    for source in records:
                        if source.url.host:
                            try:
                                known = TrustedSource(domain=source.url.host, name=source.name, authorized=True)
                            except ValidationError:
                                continue
                            allowed.setdefault(known.domain, known)
            app.state.sources = list(allowed.values())
            app.state.verifier = verifier
            if verifier:
                binding = [config.model_id, config.model_base, verifier.version, verifier.profile.model_dump(mode="json")]
                if verifier.version == "v2" and (config.experience_memory or config.adaptive_scoring):
                    binding.extend([config.experience_memory, config.adaptive_scoring, config.quality_alpha, config.quality_beta])
                app.state.verification_binding = sha256(repr(binding).encode("utf-8")).hexdigest()
            if config.allow_guest_demo and config.seed_demo and not any(
                batch.title == DEMO_TITLE and batch.is_mock_sample for batch in store.batches()
            ):
                domain = demo_domain()
                batch = app.state.v4.import_batch(DEMO_TITLE, domain)
                plan = JobPlan(entry_ids=[entry.id for entry in batch.entries], limit=config.job_call_limit,
                               configuration=domain_binding("test_fixture", DEMO_SOURCES, config.tier_rules, None, None),
                               retrieval_mode="test_fixture")
                demo_job = store.start_job(batch.id, len(batch.entries), "test_fixture", plan)
                run_domain_job(store, demo_job, batch.entries, domain, plan, client, [], config.tier_rules, None)
            yield

    app = FastAPI(title="百科核验与人工审核", version="0.4.0", lifespan=lifespan)

    @app.middleware("http")
    async def identify_actor(request: Request, call_next):
        path = request.scope["path"].rstrip("/")
        method = request.method
        if path == GUEST_COLLECTION_PATH and method in {"GET", "POST"} and app.state.guest_collection is not None:
            return await call_next(request)
        if (effective_mirror_read_only and path.startswith("/api/v1/") and method in {"POST", "PUT", "PATCH", "DELETE"}
                and (method, path) not in MIRROR_WRITE_ALLOWLIST):
            return JSONResponse({"detail": "mirror_read_only"}, status_code=403)
        search_admin_path = path == "/api/v1/search-service" or path.startswith("/api/v1/search-service/")
        crawl_admin_path = path == "/api/v1/crawl-service" or path.startswith("/api/v1/crawl-service/")
        ai_admin_path = path == "/api/v1/ai-service" or path.startswith("/api/v1/ai-service/")
        if (not path.startswith("/api/v1/") or path in {"/api/v1/auth/login", "/api/v1/mirror/import"}
                or path.startswith("/api/v1/public/") or method == "OPTIONS"):
            return await call_next(request)
        try:
            header = request.headers.get("Authorization")
            named_only = path in {"/api/v1/watched-sites", "/api/v1/publish-queue"} or path.startswith((
                "/api/v1/watched-sites/", "/api/v1/library/", "/api/v1/research/", "/api/v1/publish-queue/",
            ))
            if demo_full_experience or auth_required or header or named_only or search_admin_path or crawl_admin_path:
                actor, session = app.state.auth.identify(header)
            else:
                actor, session = Actor(username="local_developer", role="admin"), {}
            request.state.actor, request.state.session = actor, session
            if search_admin_path and (actor.role != "admin" or (not session and not demo_full_experience)):
                raise StoreError(403, "search_admin_required")
            if crawl_admin_path and (actor.role != "admin" or (not session and not demo_full_experience)):
                raise StoreError(403, "crawl_admin_required")
            if actor.role == "viewer":
                if ai_admin_path:
                    raise StoreError(403, "ai_admin_required")
                readonly_posts = {("POST", "/api/v1/auth/logout"), ("POST", "/api/v1/research/copilot/chat")}
                if method not in {"GET", "HEAD"} and (method, path) not in readonly_posts:
                    raise StoreError(403, "viewer_read_only")
            if actor.role == "guest_demo" and path not in {"/api/v1/auth/me", "/api/v1/auth/logout"}:
                if method not in {"GET", "HEAD"} or not guest_can_read(app.state.store, path):
                    raise StoreError(403, "guest_demo_scope_forbidden")
        except StoreError as error:
            headers = {"WWW-Authenticate": "Bearer"} if error.status == 401 else {}
            return JSONResponse({"detail": error.detail}, status_code=error.status, headers=headers)
        if method == "HEAD":
            request.scope["method"] = "GET"
        return await call_next(request)

    app.add_middleware(CollectionCORS, guest_origin=config.guest_collection.origin,
                       allow_origins=[origin.strip() for origin in config.cors_origins],
                       allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
                       allow_headers=["Content-Type", "Authorization"],
                       expose_headers=["Content-Disposition", "X-AI-Upstream-Status",
                                       "X-AI-Diagnostic", "X-AI-Finish-Reason"])
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=[host.strip() for host in config.allowed_hosts])

    @app.middleware("http")
    async def private_settings_responses(request: Request, call_next):
        response = await call_next(request)
        if request.url.path in {"/api/v1/ai-service", "/api/v1/search-service", "/api/v1/crawl-service"} or request.url.path.startswith(
            ("/api/v1/ai-service/", "/api/v1/search-service/", "/api/v1/crawl-service/"),
        ):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(StoreError)
    def handle_store_error(_request: Request, exc: StoreError) -> JSONResponse:
        return JSONResponse({"detail": exc.detail}, status_code=exc.status, headers=exc.headers)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, exc: RequestValidationError):
        if request.url.path.startswith("/api/v1/search-service/"):
            return JSONResponse({"detail": "search_invalid_settings"}, status_code=422)
        if request.url.path.startswith("/api/v1/crawl-service/"):
            return JSONResponse({"detail": "crawl_invalid_settings"}, status_code=422)
        if request.url.path.startswith("/api/v1/ai-service/"):
            return JSONResponse({"detail": "ai_invalid_settings"}, status_code=422)
        return await request_validation_exception_handler(request, exc)

    @app.get("/health")
    def health() -> dict:
        provider, search_ready = app.state.research.search.status()
        ai_config = app.state.ai_service.public_config() or {}
        return {
            "ready": True,
            "profile_configured": app.state.settings.profile is not None,
            "verification_mode": app.state.kind if app.state.verifier else "disabled",
            "export_enabled": app.state.settings.export_enabled,
            "auth_enabled": auth_required,
            "ai_service_status": ("ready" if app.state.model and not config.ai_master_key
                                  else app.state.ai_service.status()),
            "ai_provider": ai_config.get("provider"),
            "ai_model": ai_config.get("model"),
            "ai_has_key": bool(ai_config.get("has_key")),
            "intake_demo_enabled": intake_demo_enabled,
            "retrieval_modes": ["fixed_sources", "dynamic_search", "test_fixture"],
            "search_provider_configured": search_ready,
            "excel_export_enabled": config.xlsx_enabled,
            "tier_rule_status": TIER_RULE_STATUS,
            "workspace_mode": "legacy_dual" if config.allow_guest_demo else "production",
            "guest_demo_enabled": config.allow_guest_demo,
            "active_research_enabled": True,
            "search_provider": provider,
            "mirror_read_only": effective_mirror_read_only,
            "demo_open_readonly": config.demo_open_readonly and not demo_full_experience,
            "demo_full_experience": demo_full_experience,
            "demo_collection_enabled": app.state.guest_collection is not None,
        }

    @app.post("/api/v1/auth/login")
    def login(data: Login) -> LoginResult:
        return app.state.auth.login(data)

    @app.post("/api/v1/auth/logout", status_code=204)
    def logout(request: Request) -> Response:
        app.state.auth.logout(request.state.session)
        return Response(status_code=204)

    @app.get("/api/v1/auth/me")
    def me(request: Request) -> Actor:
        return request.state.actor

    def mirror_guard(request: Request) -> None:
        authorize_mirror_import(
            supplied_token=request.headers.get("X-Mirror-Token"),
            expected_token=config.mirror_token,
            client=request.client.host if request.client else "",
        )

    @app.post("/api/v1/mirror/import", dependencies=[Depends(mirror_guard)])
    def mirror_import(file: UploadFile = File(...)) -> dict:
        return import_snapshot(config.path, file)

    def get_intake_demo(request: Request) -> IntakeDemo:
        if request.state.actor.role not in {"viewer", "reviewer", "admin"}:
            raise StoreError(403, "guest_demo_scope_forbidden")
        if app.state.intake_demo is None:
            raise StoreError(404, "intake_demo_disabled")
        return app.state.intake_demo

    @app.get("/api/v1/intake/demo")
    def get_intake(request: Request) -> dict:
        return get_intake_demo(request).snapshot()

    @app.post("/api/v1/intake/demo/scan")
    def scan_intake(request: Request) -> dict:
        return get_intake_demo(request).scan(request.state.actor.username)

    @app.post("/api/v1/intake/demo/decisions/{decision_id}/review")
    def review_intake(decision_id: int, data: IntakeReview, request: Request) -> dict:
        return get_intake_demo(request).review(decision_id, data, request.state.actor.username)

    def admin_ai_service(request: Request) -> AIService:
        if request.state.actor.role != "admin" or (not auth_required and not demo_full_experience):
            raise StoreError(403, "ai_admin_required")
        return app.state.ai_service

    @app.get("/api/v1/ai-service/settings")
    def ai_settings(request: Request) -> dict:
        return admin_ai_service(request).settings()

    @app.post("/api/v1/ai-service/test")
    def test_ai(data: AIConfigInput, request: Request) -> dict:
        return admin_ai_service(request).test(data, request.state.actor.username)

    @app.post("/api/v1/ai-service/settings")
    def save_ai(data: AISaveInput, request: Request) -> dict:
        return admin_ai_service(request).save(data, request.state.actor.username)

    @app.get("/api/v1/sources")
    def sources(request: Request) -> list[TrustedSource]:
        return DEMO_SOURCES if request.state.actor.role == "guest_demo" else [*app.state.sources, *DEMO_SOURCES]

    def visible_scope(request: Request, dataset_scope: DatasetScope | None) -> DatasetScope | None:
        if request.state.actor.role == "guest_demo":
            if dataset_scope == "institution_official":
                raise StoreError(403, "guest_demo_scope_forbidden")
            return "public_demo"
        return dataset_scope

    @app.get("/api/v1/sources/reliability")
    def reliability(request: Request, dataset_scope: DatasetScope = "public_demo") -> list[SourceReliability]:
        scope = visible_scope(request, dataset_scope)
        catalog = DEMO_SOURCES if scope == "public_demo" else app.state.sources
        return source_reliability(app.state.learning, scope, catalog, config.quality_alpha, config.quality_beta)

    @app.post("/api/v1/batches/preview-excel")
    def preview_excel(file: UploadFile = File(...), header_row: int | None = Form(None)) -> dict:
        return preview(read_workbook(file.filename or "", file.file.read(MAX_UPLOAD + 1), header_row=header_row))

    @app.post("/api/v1/batches/import-excel", status_code=201)
    def import_excel(
        file: UploadFile = File(...), title: str = Form(...), dataset_scope: DatasetScope = Form("institution_official"),
        is_mock_sample: bool = Form(False), column_mapping: str = Form("{}"), sheet_name: str | None = Form(None),
        header_row: int | None = Form(None),
    ) -> Batch:
        try:
            options = WorkbookImport(title=title, dataset_scope=dataset_scope, column_mapping=json.loads(column_mapping),
                                     is_mock_sample=is_mock_sample, sheet_name=sheet_name, header_row=header_row)
            sheets = read_workbook(file.filename or "", file.file.read(MAX_UPLOAD + 1), header_row=options.header_row)
            return app.state.v4.import_batch(options.title, adapt_workbook(sheets, options))
        except (json.JSONDecodeError, ValidationError) as error:
            raise StoreError(422, "invalid_workbook_mapping_or_rows") from error

    @app.post("/api/v1/batches/demo", status_code=201)
    def import_demo() -> Batch:
        if not config.allow_guest_demo:
            raise StoreError(403, "guest_demo_disabled")
        return app.state.v4.import_batch(DEMO_TITLE, demo_domain())

    @app.post("/api/v1/batches", status_code=201)
    def import_batch(payload: BatchInput) -> Batch:
        validate_entries(app.state.settings.profile, payload.entry_type, payload.entries)
        return app.state.store.import_batch(payload)

    @app.get("/api/v1/batches")
    def get_batches(request: Request, dataset_scope: DatasetScope | None = None) -> list[Batch]:
        batches = app.state.store.batches()
        if request.state.actor.role == "guest_demo":
            if dataset_scope == "institution_official":
                raise StoreError(403, "guest_demo_scope_forbidden")
            dataset_scope = "public_demo"
        return [batch for batch in batches if dataset_scope is None or batch.dataset_scope == dataset_scope]

    @app.get("/api/v1/batches/{batch_id}")
    def get_batch(batch_id: str) -> Batch:
        return app.state.store.batch(batch_id)

    @app.get("/api/v1/batches/{batch_id}/domain")
    def get_domain(batch_id: str) -> DomainBatch:
        domain = app.state.v4.batch_domain(batch_id)
        if domain is None:
            raise StoreError(404, "domain_batch_not_found")
        return domain

    @app.get("/api/v1/batches/{batch_id}/entities/{entity_key}/timeline")
    def get_timeline(batch_id: str, entity_key: str) -> Timeline:
        return entity_timeline(get_domain(batch_id), app.state.store.export(batch_id), entity_key)

    @app.get("/api/v1/entries/{entry_id}")
    def get_entry(entry_id: str) -> EntryDetail:
        entry = app.state.store.entry(entry_id)
        domain = app.state.v4.batch_domain(entry.batch_id)
        statement = next((item for item in domain.statements if item.id == entry.code), None) if domain else None
        if statement:
            entry.entity_key = statement.entity_id
            entry.source_row_index = statement.source_row_index
        return entry

    def prepare_verification(batch: Batch, entries: list[Entry], options: VerifyOptions):
        mode = options.retrieval_mode
        if mode == "dynamic_search" and app.state.search is None:
            raise StoreError(503, "search_provider_unconfigured")
        domain = app.state.v4.batch_domain(batch.id)
        if domain:
            if domain.is_mock_sample:
                if mode == "dynamic_search" or options.model_decomposition:
                    raise StoreError(403, "public_demo_external_access_forbidden")
                mode = "test_fixture"
            elif mode == "test_fixture":
                raise StoreError(422, "test_fixture_requires_public_demo")
            revision = None if domain.is_mock_sample else app.state.ai_service.managed_revision()
            use_model = options.model_decomposition or revision is not None
            if use_model and revision is None and not app.state.model:
                raise StoreError(503, "model_decomposition_unconfigured")
            search_endpoint = str(config.search_endpoint) if mode == "dynamic_search" else None
            binding = domain_binding(
                mode, DEMO_SOURCES if domain.is_mock_sample else app.state.sources, config.tier_rules,
                (f"managed:{revision}" if revision is not None else
                 f"{config.model_id}:{config.model_base}") if use_model else None, search_endpoint,
                None if domain.is_mock_sample else learning_policy,
            )
            kind = "test_fixture" if domain.is_mock_sample or test_source_transport else "live"
            plan = JobPlan(entry_ids=[entry.id for entry in entries], limit=config.job_call_limit, configuration=binding,
                           retrieval_mode=mode, model_decomposition=use_model, managed_ai_revision=revision)
            return plan, kind, domain
        if mode != "fixed_sources" or options.model_decomposition:
            raise StoreError(422, "retrieval_options_require_domain_batch")
        if app.state.verifier is None:
            raise StoreError(503, "verification_not_configured")
        validate_entries(config.profile, batch.entry_type, entries)
        return JobPlan(entry_ids=[entry.id for entry in entries], limit=config.job_call_limit,
                       configuration=app.state.verification_binding), app.state.kind, None

    def schedule(job, entries, plan, domain, background):
        if domain:
            background.add_task(
                run_domain_job, app.state.store, job, entries, domain, plan, app.state.web_client,
                app.state.sources, config.tier_rules, app.state.search, app.state.model,
                None if domain.is_mock_sample else learning_policy,
                managed_decomposer=(partial(app.state.ai_service.decompose, revision=plan.managed_ai_revision)
                                    if plan.managed_ai_revision is not None else None),
            )
        else:
            background.add_task(
                run_job, app.state.store, app.state.verifier, job, entries, plan.limit,
                app.state.learning, config,
            )

    def queue_verification(batch: Batch, entries: list[Entry], background: BackgroundTasks, options: VerifyOptions) -> Job:
        plan, kind, domain = prepare_verification(batch, entries, options)
        job = app.state.store.start_job(batch.id, len(entries), kind, plan)
        schedule(job, entries, plan, domain, background)
        return job

    @app.post("/api/v1/batches/{batch_id}/verify", status_code=202)
    def verify_batch(batch_id: str, background: BackgroundTasks, options: VerifyOptions | None = None) -> Job:
        batch = app.state.store.batch(batch_id)
        return queue_verification(batch, batch.entries, background, options or VerifyOptions())

    @app.post("/api/v1/entries/{entry_id}/verify", status_code=202)
    def verify_entry(entry_id: str, background: BackgroundTasks, options: VerifyOptions | None = None) -> Job:
        entry = app.state.store.entry(entry_id)
        batch = app.state.store.batch(entry.batch_id)
        return queue_verification(batch, [entry], background, options or VerifyOptions())

    @app.get("/api/v1/jobs/{job_id}")
    def get_job(job_id: str) -> Job:
        return app.state.store.job(job_id)

    @app.post("/api/v1/jobs/{job_id}/resume", status_code=202)
    def resume_job(job_id: str, background: BackgroundTasks) -> Job:
        store = app.state.store
        job = store.job(job_id)
        if job.status in {"queued", "running", "completed"}:
            return job
        if job.status != "interrupted":
            raise StoreError(409, "job_is_not_interrupted")
        plan = store.job_plan(job_id)
        batch = store.batch(job.batch_id)
        entries = {entry.id: entry for entry in batch.entries}
        targets = [entries[entry_id] for entry_id in plan.entry_ids]
        current, kind, domain = prepare_verification(batch, targets, VerifyOptions(
            retrieval_mode=plan.retrieval_mode or "fixed_sources", model_decomposition=plan.model_decomposition,
        ))
        if not domain and app.state.verifier.saver is None:
            raise StoreError(409, "verification_strategy_has_no_checkpointer")
        if plan.configuration != current.configuration or job.source_kind != kind:
            raise StoreError(409, "verification_configuration_changed")
        job = store.requeue(job_id)
        schedule(job, targets, plan, domain, background)
        return job

    @app.get("/api/v1/batches/{batch_id}/jobs")
    def get_batch_jobs(batch_id: str) -> list[Job]:
        return app.state.store.batch_jobs(batch_id)

    @app.get("/api/v1/batches/{batch_id}/metrics")
    def metrics(batch_id: str) -> dict:
        export = app.state.store.export(batch_id)
        current = latest_runs(export)
        fields = [field for run in current.values() for field in run.fields]
        pending = sum(len(entry.fields) for entry in export.batch.entries if entry.id not in current)
        states = Counter(field.verdict for field in fields)
        tiers = Counter(field.evidence_tier for field in fields)
        reviews = Counter(field.review_status for field in fields)
        states["insufficient"] += pending
        tiers["C_unverified"] += pending
        reviews["pending"] += pending
        workload = workload_metrics(export, config.token_cost_per_1000)
        tokens = workload["model_tokens"]
        elapsed = [run.elapsed_seconds for run in export.runs if run.elapsed_seconds is not None]
        return {
            "batch_id": batch_id, "total_entries": len(export.batch.entries),
            "verified_entries": len(current), "pending_entries": len(export.batch.entries) - len(current),
            "change_status_counts": {key: states[key] for key in ("unchanged", "update", "conflict", "insufficient")},
            "evidence_tier_counts": {key: tiers[key] for key in ("A_verified", "B_inferred", "C_unverified")},
            "review_status_counts": dict(reviews), "conflict_count": states["conflict"],
            "mandatory_human_review_count": sum(field.risk_level == "mandatory_human_review" for field in fields),
            **workload,
            "elapsed_seconds": sum(elapsed),
            "avg_elapsed_seconds": round(sum(elapsed) / len(elapsed), 3) if elapsed else None,
            "estimated_model_cost": tokens * config.token_cost_per_1000 / 1000
            if tokens is not None and config.token_cost_per_1000 is not None else None,
            "page_visits": sum(run.page_visits or 0 for run in export.runs),
        }

    assistant_path = "/api/v1/runs/{run_id}/fields/{field_key}/assistant"

    def assistant_actor(request: Request) -> Actor:
        if not request.state.session:
            raise StoreError(401, "bearer_token_required")
        if request.state.actor.role not in {"viewer", "reviewer", "admin"}:
            raise StoreError(403, "guest_demo_scope_forbidden")
        return request.state.actor

    @app.get(assistant_path)
    def assistant_history(run_id: str, field_key: str, request: Request) -> list[AssistantTurn]:
        assistant_actor(request)
        return app.state.assistant.history(app.state.learning, run_id, field_key)

    @app.post(assistant_path)
    def field_assistant(run_id: str, field_key: str, data: AssistantInput, request: Request,
                        background: BackgroundTasks) -> AssistantTurn:
        actor = assistant_actor(request)
        assistant = app.state.assistant
        if not data.requests_recheck():
            return assistant.suggest(run_id, field_key, data, actor.username)
        entry = app.state.v4.run_entry(run_id)
        batch = app.state.store.batch(entry.batch_id)
        if not app.state.v4.batch_domain(batch.id):
            raise StoreError(422, "assistant_recheck_requires_domain_batch")
        plan, kind, domain = prepare_verification(batch, [entry], VerifyOptions())
        turn = AssistantTurn(
            reviewer=actor.username, request=data, reply="已将当前陈述加入单条核验队列。",
            action_taken="recheck_queued",
        )

        def record_turn(db, event):
            turn.job_id = event.job_id
            assistant.append(db, run_id, field_key, turn)

        app.state.v4.record_candidate(
            run_id, field_key,
            CandidateInput(action="request_recheck", rationale=data.rationale or data.instruction, reviewer=actor.username),
            job_spec=(batch.id, kind, plan), on_record=record_turn,
        )
        schedule(app.state.store.job(turn.job_id), [entry], plan, domain, background)
        return turn

    @app.post("/api/v1/runs/{run_id}/fields/{field_key}/candidate-revision", status_code=201)
    def revise_candidate(run_id: str, field_key: str, data: CandidateInput, request: Request,
                         background: BackgroundTasks) -> CandidateEvent:
        data = data.model_copy(update={"reviewer": request.state.actor.username if auth_required else
                                       data.reviewer or request.state.actor.username})
        if data.action != "request_recheck":
            return app.state.v4.record_candidate(run_id, field_key, data)
        entry = app.state.v4.run_entry(run_id)
        batch = app.state.store.batch(entry.batch_id)
        latest = app.state.store.entry(entry.id).runs[0]
        plan, kind, domain = prepare_verification(batch, [entry], VerifyOptions(
            retrieval_mode=latest.retrieval_mode or "fixed_sources",
        ))
        event = app.state.v4.record_candidate(run_id, field_key, data, job_spec=(batch.id, kind, plan))
        schedule(app.state.store.job(event.job_id), [entry], plan, domain, background)
        return event

    @app.post("/api/v1/runs/{run_id}/fields/{field_key}/reviews", status_code=201)
    def review(run_id: str, field_key: str, data: ReviewInput, request: Request) -> Review:
        if auth_required:
            data = data.model_copy(update={"reviewer": request.state.actor.username})
        return app.state.store.review(run_id, field_key, data)

    @app.post("/api/v1/runs/{run_id}/confirm-unchanged", status_code=201)
    def confirm_unchanged(run_id: str, data: ConfirmInput, request: Request) -> list[Review]:
        if auth_required:
            data = data.model_copy(update={"reviewer": request.state.actor.username})
        return app.state.store.confirm_unchanged(run_id, data)

    feedback_path = "/api/v1/runs/{run_id}/fields/{field_key}/evidence/{evidence_id}/feedback"

    @app.get(feedback_path)
    def list_quality(run_id: str, field_key: str, evidence_id: str) -> list[QualityEvent]:
        return app.state.learning.history(run_id, field_key, evidence_id)

    @app.post(feedback_path, status_code=201)
    def record_quality(run_id: str, field_key: str, evidence_id: str, data: QualityInput, request: Request) -> QualityEvent:
        if auth_required:
            data = data.model_copy(update={"reviewer": request.state.actor.username})
        return app.state.learning.record(run_id, field_key, evidence_id, data)

    @app.post("/api/v1/evidence-feedback/{feedback_id}/revoke", status_code=201)
    def revoke_quality(feedback_id: str, data: PersonNote, request: Request) -> QualityEvent:
        if auth_required:
            data = data.model_copy(update={"reviewer": request.state.actor.username})
        return app.state.learning.revoke(feedback_id, data)

    @app.get("/api/v1/experiences")
    def list_experiences(request: Request, dataset_scope: DatasetScope | None = None) -> list[Experience]:
        return scoped_experiences(app.state.learning, visible_scope(request, dataset_scope))

    @app.get("/api/v1/experiences/{experience_id}")
    def experience_history(experience_id: str, request: Request,
                           dataset_scope: DatasetScope | None = None) -> list[Experience]:
        return scoped_experiences(app.state.learning, visible_scope(request, dataset_scope), experience_id)

    @app.get("/api/v1/experiences/{experience_id}/evidence")
    def get_experience_evidence(experience_id: str, request: Request, dataset_scope: DatasetScope | None = None):
        versions = experience_history(experience_id, request, dataset_scope)
        return experience_evidence(app.state.learning, versions[-1])

    @app.post("/api/v1/experiences", status_code=201)
    def propose_experience(data: ExperienceInput) -> Experience:
        return app.state.learning.propose(data)

    @app.post("/api/v1/experiences/{experience_id}/decisions", status_code=201)
    def decide_experience(experience_id: str, data: ExperienceDecision, request: Request) -> Experience:
        if auth_required:
            data = data.model_copy(update={"reviewer": request.state.actor.username})
        return app.state.learning.decide(experience_id, data)

    @app.get("/api/v1/batches/{batch_id}/export")
    def export_batch(batch_id: str, format: Literal["json", "xlsx"] = "json") -> Response:
        batch = app.state.store.batch(batch_id)
        if batch.dataset_scope == "institution_official" and not config.export_enabled:
            raise StoreError(403, "export_not_approved")
        export = app.state.store.export(batch_id)
        if format == "xlsx":
            if not config.xlsx_enabled:
                raise StoreError(403, "excel_export_disabled")
            content = build_export(export, app.state.v4.batch_domain(batch_id))
            return Response(content, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            headers={"Content-Disposition": f'attachment; filename="audit-{batch_id}.xlsx"'})
        return Response(export.model_dump_json(), media_type="application/json",
                        headers={"Content-Disposition": f'attachment; filename="audit-{export.batch.id}.json"'})

    app.include_router(research_router)
    app.include_router(guest_collection_router)
    app.include_router(experiences_router)
    app.include_router(db_health_router)
    app.include_router(operations_router)
    app.include_router(miniprogram_router)
    app.include_router(public_wiki_router)
    app.include_router(home_carousel_router)
    app.include_router(public_good_router)
    app.include_router(public_interaction_router)
    return app


app = create_app()
