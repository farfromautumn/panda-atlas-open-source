import hmac
import importlib.util
import json
import re
import sqlite3
from collections import deque
from contextlib import nullcontext
from dataclasses import dataclass, field, replace
from datetime import date
from hashlib import sha256
from io import BytesIO
from logging import getLogger
from threading import Event, Lock
from typing import Annotated, Literal
from urllib.parse import urljoin
from uuid import uuid4

import httpx
from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, BackgroundTasks, Query, Request
from fastapi.responses import Response
from openpyxl import Workbook
from pydantic import Field, SecretStr, StringConstraints, ValidationError, model_validator

from .ai_service import AIService
from .domain import normalized, normalized_name, risk_flags
from .institution_directory import BEIJING_ZOO_URL, CHENGDU_BASE_URL
from .institution_import import extract_sanitized_pandas_from_sql
from .models import Input, ShortText
from .public_wiki_derive import photo_urls_by_legacy
from .research_copilot import ConflictRecheckInput, CopilotChatInput, ResearchCopilot
from .research_experiences import recall_relevant_experiences, record_experience_recalls
from .research_web import BING_URL, ResearchWeb, SearchResult, WebPage, normalize_url, public_url, site_contains
from .research_agent_graph import (
    DEFAULT_SUPPLEMENTAL_POOL, MAX_RETRIEVAL_ATTEMPTS_PER_CASE, MAX_SUPPLEMENTAL_PAGES,
    ResearchAgentGraph, SupplementalPool, apply_agent_groups, build_agent_cases, summarize_agent_result,
)
from .research_triage import (
    classify_facts, deterministic_facts_from_records, extract_facts,
    domain_family, field_comparison, identified_panda, identity_reason, normalized_value,
    panda_names, publication_fields, quote_text, split_alias_values, supports_studbook, timeline_event,
)
from .store import Store, StoreError, now


Provider = Literal["builtin_public", "deepseek_search", "bocha", "tavily", "serper", "custom_http"]
CrawlProvider = Literal["local_playwright", "firecrawl", "disabled"]
MAX_CORROBORATIONS = 3
UrlText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2048)]
Studbook = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=24)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]
Summary = Annotated[str, StringConstraints(strip_whitespace=True, max_length=4000)]
TrustTier = Literal["A_official", "B_media", "C_community"]
MODE = Literal["keyword_search", "site_crawl", "hybrid"]
PROVIDERS = {
    "builtin_public": ("内置公开网页搜索（免 Key）", BING_URL),
    "deepseek_search": ("DeepSeek Search（复用已保存 DeepSeek Key）", "https://api.deepseek.com"),
    "bocha": ("博查 Bocha AI Search", "https://api.bochaai.com/v1/web-search"),
    "tavily": ("Tavily Search", "https://api.tavily.com/search"),
    "serper": ("Serper (Google Search)", "https://google.serper.dev/search"),
    "custom_http": ("自定义搜索 HTTP API", ""),
}
RECOMMENDED_SITES = (
    ("site_chengdu_base", "成都大熊猫繁育研究基地官网", CHENGDU_BASE_URL, "A_official", 100),
    ("site_panda_center", "中国大熊猫保护研究中心", "https://www.chinapanda.org.cn/", "A_official", 90),
    ("site_xinhua", "新华网", "https://www.news.cn/", "B_media", 80),
    ("site_pandastudbook", "PandaStudbook 民间谱系库", "https://pandastudbook.com/places", "C_community", 60),
    ("site_panda_fr", "Panda.fr 法国大熊猫名录", "https://www.panda.fr/ou-voir-des-pandas.html", "C_community", 55),
    ("site_panda_forest", "Panda Forest", "https://pandaforest.org/", "C_community", 50),
    ("site_giant_panda_global", "Giant Panda Global", "https://www.giantpandaglobal.com/en/", "C_community", 45),
    ("site_forestry_gov", "国家林草局大熊猫动态", "https://www.forestry.gov.cn/c/dxm/xxdt.jhtml", "A_official", 95),
    ("site_cwca", "中国野生动物保护协会", "https://www.cwca.org.cn/", "A_official", 88),
    ("site_cqzoo", "重庆动物园", "https://www.cqzoo.com/", "A_official", 86),
    ("site_pandaworld", "福州熊猫世界（海峡大熊猫研究交流中心）", "https://www.pandaworld.cn/", "A_official", 84),
    ("site_beijingzoo", "北京动物园", BEIJING_ZOO_URL, "A_official", 82),
)
COUNTS = {key: 0 for key in ("discovered", "fetched", "fetch_failed", "facts_extracted", "publish_queued",
                              "auto_updated", "dedupe_skipped", "conflicts", "needs_verification", "unchanged",
                              "new_panda_candidates")}
NON_PRODUCTION = "本工作簿用于隔离资料库与人工发布审核，未连接生产数据库或小程序发布接口。"
router = APIRouter(prefix="/api/v1")
LOG = getLogger(__name__)
_CANCEL_EVENTS: dict[str, Event] = {}
_CANCEL_LOCK = Lock()


def stamp() -> str:
    return now().isoformat().replace("+00:00", "Z")


def identifier(prefix: str) -> str:
    return f"{prefix}_{uuid4().hex}"


def dump(value) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


class AgentSearchBudget:
    """Fair, per-case search allowance with a generous run-level safety ceiling.

    Replaces the legacy whole-run agent-search counter (a fixed 6) that starved
    later complex cases once early cases consumed the run budget. Each case gets
    its own adaptive room (``per_case``); the run ceiling is only a safety net so
    a single case can never exhaust the allowance for its siblings.
    """

    def __init__(self, per_case: int, total: int):
        self.per_case = max(1, int(per_case))
        self.total = max(self.per_case, int(total))
        self.used_total = 0
        self.per_case_used: dict[str, int] = {}
        self.current_case: str | None = None

    def begin_case(self, case_id: str | None) -> None:
        self.current_case = case_id

    def case_used(self, case_id: str | None) -> int:
        return self.per_case_used.get(case_id or "", 0)

    def allowance(self) -> bool:
        if self.used_total >= self.total:
            return False
        if self.current_case is not None and self.case_used(self.current_case) >= self.per_case:
            return False
        return True

    def consume(self) -> bool:
        if not self.allowance():
            return False
        self.used_total += 1
        if self.current_case is not None:
            self.per_case_used[self.current_case] = self.case_used(self.current_case) + 1
        return True

    def status(self) -> dict:
        return {
            "per_case": self.per_case,
            "total": self.total,
            "used_total": self.used_total,
            "per_case_used": dict(self.per_case_used),
        }


def load_rows(rows) -> list[dict]:
    return [json.loads(row[0]) for row in rows]


def require_row(row, error: str) -> dict:
    if row is None:
        raise StoreError(404, error)
    return json.loads(row[0])


def _unique_studbook_index(db) -> str | None:
    for index in db.execute("PRAGMA index_list('research_pandas')").fetchall():
        if not index["unique"]:
            continue
        columns = [row["name"] for row in db.execute(f"PRAGMA index_info('{index['name']}')").fetchall()]
        if columns == ["studbook"]:
            return index["name"]
    return None


def ensure_pandas_schema(db) -> bool:
    """Allow multiple individuals to share a name or a studbook id.

    Earlier releases declared ``studbook TEXT UNIQUE``. Legacy databases are
    rebuilt in place so the 904 institutional rows stay one-to-one with
    ``legacy_panda_id`` even when studbooks repeat (for example 福宝/和叶).
    """
    table = db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='research_pandas'").fetchone()
    if table is None:
        return False
    migrated = False
    if _unique_studbook_index(db) is not None or (
            "UNIQUE" in (table["sql"] or "").upper() and "studbook" in (table["sql"] or "").lower()):
        db.execute("ALTER TABLE research_pandas RENAME TO research_pandas_legacy")
        db.execute("CREATE TABLE research_pandas (id TEXT PRIMARY KEY, studbook TEXT, data TEXT NOT NULL)")
        db.execute("INSERT INTO research_pandas (id, studbook, data) SELECT id, studbook, data FROM research_pandas_legacy")
        db.execute("DROP TABLE research_pandas_legacy")
        migrated = True
    db.execute("CREATE INDEX IF NOT EXISTS research_pandas_studbook ON research_pandas(studbook)")
    db.execute("CREATE INDEX IF NOT EXISTS research_pandas_legacy_id "
               "ON research_pandas(json_extract(data, '$.legacy_panda_id'))")
    return migrated


class SearchConfig(Input):
    provider: Provider
    endpoint: UrlText | None = None
    api_key: SecretStr | None = Field(default=None, max_length=1000)
    timeout_seconds: int = Field(default=12, ge=1, le=60)
    expected_revision: int = Field(default=0, ge=0)


class SearchSave(SearchConfig):
    test_receipt: str | None = Field(default=None, max_length=1500)


@dataclass(frozen=True)
class SearchConnection:
    provider: str = "builtin_public"
    endpoint: str = BING_URL
    key: str | None = field(default=None, repr=False)
    timeout_seconds: int = 12
    revision: int = 0


class SearchServiceSettings:
    def __init__(self, store: Store, web: ResearchWeb, cipher: Fernet | None, ai: AIService | None = None):
        self.store = store
        self.web = web
        self.cipher = cipher
        self.ai = ai
        self.receipts = cipher or Fernet(Fernet.generate_key())
        with store.connect(write=True) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS search_settings (
                singleton INTEGER PRIMARY KEY CHECK(singleton = 1), provider TEXT NOT NULL,
                endpoint TEXT NOT NULL, encrypted_key BLOB, timeout_seconds INTEGER NOT NULL,
                revision INTEGER NOT NULL, tested_at TEXT
            )""")

    def current(self, db):
        return db.execute("SELECT * FROM search_settings WHERE singleton = 1").fetchone()

    def decrypt(self, row) -> str | None:
        if not row or not row["encrypted_key"]:
            return None
        try:
            return self.cipher.decrypt(row["encrypted_key"]).decode("ascii") if self.cipher else None
        except (InvalidToken, UnicodeError):
            return None


    def _deepseek_key(self, *, check_budget: bool = False, for_config: bool = False) -> str:
        if not self.ai or not self.ai.cipher:
            raise StoreError(422 if for_config else 503, "ai_unconfigured")
        with self.store.connect() as db:
            row = self.ai.current(db)
            if row is None:
                raise StoreError(422 if for_config else 503, "ai_unconfigured")
            if row["provider"] != "deepseek":
                raise StoreError(422 if for_config else 503, "search_key_required")
            if check_budget:
                usage = self.ai.usage(db)
                if usage["charged_micros"] + usage["reserved_micros"] >= row["limit_micros"]:
                    raise StoreError(409, "ai_budget_exceeded")
        return self.ai.decrypt(row)

    def _has_key(self, row, provider: str) -> bool:
        if provider == "builtin_public":
            return True
        if provider == "deepseek_search":
            if self.decrypt(row) is not None:
                return True
            try:
                self._deepseek_key()
                return True
            except StoreError:
                return False
        return self.decrypt(row) is not None

    def status(self) -> tuple[str, bool]:
        with self.store.connect() as db:
            row = self.current(db)
        provider = row["provider"] if row else "builtin_public"
        return provider, self._has_key(row, provider)

    def response(self) -> dict:
        with self.store.connect() as db:
            row = self.current(db)
        active = row["provider"] if row else "builtin_public"
        has_key = bool(row and row["encrypted_key"]) or (active == "deepseek_search" and self._has_key(row, active))
        return {
            "status": "ready" if self._has_key(row, active) else "unavailable",
            "active_provider": active,
            "providers": [dict(id=key, name=name, requires_key=key not in {"builtin_public", "deepseek_search"},
                               default_endpoint=endpoint)
                          for key, (name, endpoint) in PROVIDERS.items()],
            "saved": dict(provider=active, endpoint=row["endpoint"] if row else BING_URL, has_key=has_key,
                          timeout_seconds=row["timeout_seconds"] if row else 12, revision=row["revision"] if row else 0,
                          tested_at=row["tested_at"] if row else None),
        }

    def connection(self) -> SearchConnection:
        with self.store.connect() as db:
            row = self.current(db)
        if not row:
            return SearchConnection()
        key = self.decrypt(row)
        if row["provider"] == "deepseek_search" and key is None:
            key = self._deepseek_key()
        elif row["provider"] != "builtin_public" and key is None:
            raise StoreError(503, "search_provider_unconfigured")
        return SearchConnection(row["provider"], row["endpoint"], key, row["timeout_seconds"], row["revision"])

    def resolve(self, data: SearchConfig, row) -> SearchConnection:
        revision = row["revision"] if row else 0
        if revision != data.expected_revision:
            raise StoreError(409, "search_settings_changed")
        same_provider = row and data.provider == row["provider"]
        endpoint = data.endpoint or (row["endpoint"] if same_provider else PROVIDERS[data.provider][1])
        key = None
        if data.provider == "deepseek_search":
            key = data.api_key.get_secret_value().strip() if data.api_key else None
            if not key:
                key = self._deepseek_key(check_budget=True, for_config=True)
            if not self.cipher or any(not 33 <= ord(char) <= 126 for char in key):
                raise StoreError(422, "search_invalid_settings")
        elif data.provider != "builtin_public":
            key = data.api_key.get_secret_value().strip() if data.api_key else None
            if not key and same_provider:
                key = self.decrypt(row)
            if not key:
                raise StoreError(422, "search_key_required")
            if not self.cipher or any(not 33 <= ord(char) <= 126 for char in key):
                raise StoreError(422, "search_invalid_settings")
        # A saved secret belongs to its original endpoint. Changing destinations requires a new key submission.
        if same_provider and key and data.provider != "deepseek_search" and not data.api_key and endpoint != row["endpoint"]:
            raise StoreError(422, "search_key_required")
        try:
            url, _ = self.web.validate(endpoint, https_only=True)
            if key and key in str(url):
                raise StoreError(422, "search_invalid_settings")
        except StoreError:
            raise StoreError(422, "search_invalid_settings") from None
        return SearchConnection(data.provider, str(url), key, data.timeout_seconds, revision)

    @staticmethod
    def proof(actor: str, connection: SearchConnection) -> bytes:
        return dump([actor, connection.provider, connection.endpoint, connection.timeout_seconds,
                     connection.revision, sha256((connection.key or "").encode()).hexdigest()]).encode()

    def test(self, data: SearchConfig, actor: str) -> dict:
        with self.store.connect() as db:
            row = self.current(db)
        connection = self.resolve(data, row)
        results = self.search(connection, "大熊猫 官方 新闻")
        # Never return a provider body or an echoed search credential.
        titles = [result.title[:200] for result in results[:5] if result.title]
        tested_at = stamp()
        receipt = self.receipts.encrypt(dump([self.proof(actor, connection).decode(), tested_at]).encode()).decode("ascii")
        return dict(ok=True, provider=connection.provider, sample_count=len(results), sample_titles=titles,
                    tested_at=tested_at, test_receipt=receipt)

    def save(self, data: SearchSave, actor: str) -> dict:
        with self.store.connect() as db:
            previous = self.current(db)
        connection = self.resolve(data, previous)
        tested_at = None
        if data.test_receipt is not None:
            try:
                proof, tested_at = json.loads(self.receipts.decrypt(data.test_receipt.encode(), ttl=300))
                if not isinstance(tested_at, str) or not hmac.compare_digest(proof.encode(), self.proof(actor, connection)):
                    raise ValueError
            except (InvalidToken, ValueError, TypeError, AttributeError):
                raise StoreError(422, "search_invalid_settings") from None
        elif (previous and not data.api_key and connection.provider == previous["provider"]
              and connection.endpoint == previous["endpoint"] and connection.timeout_seconds == previous["timeout_seconds"]):
            tested_at = previous["tested_at"]
        encrypted = (self.cipher.encrypt(connection.key.encode("ascii"))
                     if connection.key and (connection.provider != "deepseek_search" or data.api_key) else None)
        with self.store.connect(write=True) as db:
            row = self.current(db)
            if connection.revision != (row["revision"] if row else 0):
                raise StoreError(409, "search_settings_changed")
            db.execute("INSERT OR REPLACE INTO search_settings VALUES (1, ?, ?, ?, ?, ?, ?)", (
                connection.provider, connection.endpoint, encrypted, connection.timeout_seconds,
                connection.revision + 1, tested_at,
            ))
        return self.response()

    def search(self, connection: SearchConnection, query: str) -> list[SearchResult]:
        if connection.provider == "deepseek_search" and self.ai:
            with self.store.connect() as db:
                row = self.ai.current(db)
                if row is not None:
                    usage = self.ai.usage(db)
                    if usage["charged_micros"] + usage["reserved_micros"] >= row["limit_micros"]:
                        raise StoreError(409, "ai_budget_exceeded")
        results = self.web.search(connection.provider, connection.endpoint, connection.key, query,
                                  connection.timeout_seconds)
        safe = []
        for result in results:
            url, title, snippet = (value if isinstance(value, str) else "" for value in
                                   (result.url, result.title, result.snippet))
            if connection.key:
                if connection.key in url:
                    continue
                title, snippet = ("" if connection.key in value else value for value in (title, snippet))
            safe.append(SearchResult(url, title, snippet))
        return safe


class CrawlConfig(Input):
    provider: CrawlProvider = "local_playwright"
    api_key: SecretStr | None = Field(default=None, max_length=1000)
    clear_key: bool = False
    timeout_seconds: int = Field(default=15, ge=5, le=60)
    expected_revision: int = Field(default=0, ge=0)


class FirecrawlKeyConfig(Input):
    firecrawl_api_key: SecretStr | None = Field(default=None, max_length=1000)
    clear_firecrawl_key: bool = False
    expected_revision: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def key_operation(self):
        if not self.clear_firecrawl_key and self.firecrawl_api_key is None:
            raise ValueError("a Firecrawl key or clear request is required")
        return self


class CrawlServiceSettings:
    def __init__(self, store: Store, cipher: Fernet | None):
        self.store = store
        self.cipher = cipher
        with store.connect(write=True) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS crawl_settings (
                singleton INTEGER PRIMARY KEY CHECK(singleton = 1), provider TEXT NOT NULL,
                encrypted_key BLOB, timeout_seconds INTEGER NOT NULL,
                revision INTEGER NOT NULL, updated_at TEXT
            )""")

    def current(self, db):
        return db.execute("SELECT * FROM crawl_settings WHERE singleton = 1").fetchone()

    def decrypt(self, row) -> str | None:
        if not row:
            return None
        return self.decrypt_blob(row["encrypted_key"])

    def decrypt_blob(self, blob) -> str | None:
        if not blob:
            return None
        try:
            return self.cipher.decrypt(blob).decode("ascii") if self.cipher else None
        except (InvalidToken, UnicodeError):
            return None

    @staticmethod
    def playwright_available() -> bool:
        return importlib.util.find_spec("playwright") is not None

    def active_firecrawl_key(self) -> str | None:
        with self.store.connect() as db:
            row = self.current(db)
        if not row or row["provider"] != "firecrawl":
            return None
        return self.decrypt(row)

    def active_provider(self) -> str:
        with self.store.connect() as db:
            row = self.current(db)
        return row["provider"] if row else "local_playwright"

    def response(self) -> dict:
        with self.store.connect() as db:
            row = self.current(db)
        active = row["provider"] if row else "local_playwright"
        has_key = bool(row and row["encrypted_key"] and self.decrypt(row) is not None)
        return {
            "status": "ready",
            "active_provider": active,
            "playwright_available": self.playwright_available(),
            "has_firecrawl_key": has_key,
            "saved": dict(
                provider=active,
                has_key=has_key,
                timeout_seconds=row["timeout_seconds"] if row else 15,
                revision=row["revision"] if row else 0,
                updated_at=row["updated_at"] if row else None,
            ),
        }

    def save(self, data: CrawlConfig | FirecrawlKeyConfig) -> dict:
        with self.store.connect(write=True) as db:
            previous = self.current(db)
            revision = previous["revision"] if previous else 0
            if data.expected_revision is not None and revision != data.expected_revision:
                raise StoreError(409, "crawl_settings_changed")
            stored_provider = previous["provider"] if previous else "local_playwright"
            if isinstance(data, FirecrawlKeyConfig):
                provider = stored_provider
                if data.clear_firecrawl_key and provider == "firecrawl":
                    provider = "local_playwright"
                timeout = previous["timeout_seconds"] if previous else 15
                new_key = data.firecrawl_api_key
                clear = data.clear_firecrawl_key
            else:
                provider = data.provider
                if data.clear_key and provider == "firecrawl":
                    provider = "local_playwright"
                timeout = data.timeout_seconds
                new_key = data.api_key
                clear = data.clear_key
            encrypted = None if clear else (previous["encrypted_key"] if previous else None)
            if not clear and new_key is not None:
                key = new_key.get_secret_value().strip()
                if key:
                    if not self.cipher or any(not 33 <= ord(char) <= 126 for char in key):
                        raise StoreError(422, "crawl_invalid_settings")
                    encrypted = self.cipher.encrypt(key.encode("ascii"))
            if provider == "firecrawl" and not self.decrypt_blob(encrypted):
                raise StoreError(422, "crawl_key_required")
            db.execute("INSERT OR REPLACE INTO crawl_settings VALUES (1, ?, ?, ?, ?, ?)", (
                provider, encrypted, timeout, revision + 1, stamp(),
            ))
        return self.response()


class SitePatch(Input):
    name: ShortText | None = None
    base_url: UrlText | None = None
    trust_tier: TrustTier | None = None
    priority: int | None = Field(default=None, ge=0, le=1000)
    crawl_enabled: bool | None = None
    notes: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1000)] | None = None

    @model_validator(mode="after")
    def required_values(self):
        if any(getattr(self, name) is None for name in self.model_fields_set - {"notes"}):
            raise ValueError("site fields cannot be null")
        return self


class SiteCreate(SitePatch):
    name: ShortText
    base_url: UrlText
    trust_tier: TrustTier = "A_official"
    priority: int = Field(default=50, ge=0, le=1000)
    crawl_enabled: bool = True


class SiteDiscoverInput(Input):
    query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=360)]
    max_candidates: int = Field(default=10, ge=1, le=30)


class CandidateConfirmInput(Input):
    action: Literal["approve", "reject"]
    trust_tier: TrustTier | None = None
    name: ShortText | None = None


class PandaPatch(Input):
    name: ShortText | None = None
    studbook_id: Studbook | None = None
    aliases: list[ShortText] | None = Field(default=None, max_length=20)
    gender: ShortText | None = None
    current_location: ShortText | None = None
    birth_date: Annotated[str, StringConstraints(pattern=r"^\d{4}-\d{2}-\d{2}$")] | None = None
    summary: Summary | None = None

    @model_validator(mode="after")
    def required_values(self):
        if any(getattr(self, name) is None for name in self.model_fields_set & {"name", "aliases", "summary"}):
            raise ValueError("panda fields cannot be null")
        if self.birth_date:
            date.fromisoformat(self.birth_date)
        return self


class PandaCreate(PandaPatch):
    name: ShortText
    aliases: list[ShortText] = Field(default_factory=list, max_length=20)
    summary: Summary


class RunInput(Input):
    mode: MODE
    query: Annotated[str, StringConstraints(strip_whitespace=True, max_length=360)] | None = None
    panda_id: ShortText | None = None
    panda_name: ShortText | None = None
    studbook_id: Studbook | None = None
    site_ids: list[ShortText] = Field(default_factory=list, max_length=12)
    direct_urls: list[UrlText] = Field(default_factory=list, max_length=12)
    max_pages: int = Field(default=6, ge=1, le=1000)
    supplemental_pool_pages: int = Field(default=DEFAULT_SUPPLEMENTAL_POOL, ge=0, le=100)
    stop_strategy: Literal["adaptive", "fixed"] = "adaptive"


class ResolveInput(Input):
    action: Literal["approve_candidate", "keep_baseline", "mark_uncertain", "confirm_identity"]
    chosen_statement: Text | None = None
    candidate_panda_id: ShortText | None = None
    rationale: Text
    rationale_origin: Literal["ai_prefilled_confirmed", "human_edited"] | None = None


class PublishDecision(Input):
    action: Literal["approve", "reject"]
    note: Summary | None = None


class BatchPublishDecision(Input):
    item_ids: list[ShortText] = Field(min_length=1, max_length=200)
    action: Literal["approve", "reject"]
    note: Summary | None = None


class RollbackInput(Input):
    target_version: int = Field(ge=1)
    expected_current_version: int | None = Field(default=None, ge=1)
    reason: Text


class SqlImportInput(Input):
    sql_path: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] | None = None


class RetriageInput(Input):
    force_reextract: bool = False
    allow_web_search: bool = False


def _is_minimal_directory(document: WebPage) -> bool:
    """True only for listing/nav pages with no narrative beyond structured rows."""
    if document.navigation_only:
        return True
    if not document.directory_records:
        return False
    if any(record.get("needs_ai") for record in document.directory_records):
        return False
    residual = document.text or ""
    for record in document.directory_records:
        raw = (record.get("raw_text") or "").strip()
        if raw:
            residual = residual.replace(raw, "")
    return len(residual.strip()) < 200


_PANDA_RELEVANCE_TERMS = ("大熊猫", "熊猫", "ailuropoda", "谱系", "studbook")
_PANDA_WORD = re.compile(r"\bpandas?\b")


def _is_panda_relevant(page: dict, document: WebPage, target: dict | None) -> bool:
    """Deterministic pre-LLM gate dropping off-topic pages at zero token cost."""
    if document.directory_records:
        return True
    text = (document.text or "").strip()
    if len(text) < 80:
        return True
    haystack = f"{page.get('title') or ''}\n{text[:6000]}".lower()
    if _PANDA_WORD.search(haystack) or any(term in haystack for term in _PANDA_RELEVANCE_TERMS):
        return True
    if target:
        for candidate in (target.get("name"), *(target.get("aliases") or ()), target.get("studbook_id")):
            if isinstance(candidate, str) and candidate.strip() and candidate.strip().lower() in haystack:
                return True
    return False


def _dedupe_facts(facts: list[dict]) -> list[dict]:
    deduped: list[dict] = []
    seen: set[tuple] = set()
    for fact in facts:
        key = (
            normalized_name(fact.get("panda_name") or ""),
            fact.get("category") or "",
            normalized(str(fact.get("studbook_id") or "")),
            normalized(str(fact.get("structured_fields") or {})),
            normalized(fact.get("fact_statement") or ""),
        )
        if key in seen:
            continue
        seen.add(key)
        deduped.append(fact)
    return deduped


FIELD_LABELS = {
    "location": "现居地", "gender": "性别", "birth": "出生日期", "identity": "谱系号",
    "event": "事件", "kinship": "亲属关系", "other": "事实描述",
}
_TIER_RANK = {"A_verified": 0, "B_inferred": 1, "C_unverified": 2}
_TRUST_RANK = {"A_official": 0, "B_media": 1, "C_community": 2}


def ordered_evidences(evidences: list[dict]) -> list[dict]:
    """Official > media > community, then most recent publication first."""
    def recency(item: dict) -> str:
        return str(item.get("published_at") or item.get("published_on") or item.get("observed_on") or "")

    def authority(item: dict) -> tuple:
        rank = _TRUST_RANK.get(item.get("trust_tier"))
        if rank is None:
            rank = _TIER_RANK.get(item.get("evidence_tier"), 3)
        return (rank, 0 if item.get("is_watched_site") else 1)

    recent_first = sorted(evidences, key=recency, reverse=True)
    return sorted(recent_first, key=authority)


def consolidate_field_comparisons(comparisons: list[dict]) -> list[dict]:
    """Merge duplicate rows for the same field, preserving every source under it."""
    merged: dict[str, dict] = {}
    order: list[str] = []
    for comparison in comparisons:
        key = comparison.get("field_key") or "fact_statement"
        if key not in merged:
            row = dict(comparison)
            row["supporting_sources"] = []
            merged[key] = row
            order.append(key)
        evidence = comparison.get("evidence") or {}
        merged[key]["supporting_sources"].append({
            "fact_id": comparison.get("fact_id"),
            "candidate_value": comparison.get("candidate_value"),
            "source_name": evidence.get("source_name"),
            "source_url": evidence.get("source_url"),
            "published_on": evidence.get("published_on"),
            "verbatim_quote": evidence.get("verbatim_quote"),
            "status": comparison.get("status"),
        })
    return [merged[key] for key in order]


_INTERNAL_ID_RE = re.compile(r"(?<![A-Za-z0-9_])(?:panda|fact|conf|run)_[0-9a-f]{6,}(?![A-Za-z0-9_])", re.I)
_INTERNAL_ENUM_ZH = {
    "ambiguous_identity": "身份线索存在歧义",
    "matched_single": "已匹配到单一档案",
    "verified_update": "核对后的更新",
    "needs_verification": "仍需人工核实",
    "identity_mismatch": "身份不一致",
}
_GENDER_PATTERNS = (
    ("雌性", re.compile(r"雌性")),
    ("雄性", re.compile(r"雄性")),
    ("雌性", re.compile(r"(?<![A-Za-z])female(?![A-Za-z])", re.I)),
    ("雄性", re.compile(r"(?<![A-Za-z])male(?![A-Za-z])", re.I)),
    ("雌性", re.compile(r"(?<![A-Za-z])femelle(?![A-Za-z])", re.I)),
    ("雄性", re.compile(r"(?<![A-Za-z])mâle(?![A-Za-z])", re.I)),
)
_GENDER_EN_ZH = {"male": "雄性", "female": "雌性", "mâle": "雄性", "femelle": "雌性"}


def _normalize_baseline_gender(value) -> str | None:
    text = str(value or "").strip().lower()
    if not text:
        return None
    for label, pattern in _GENDER_PATTERNS:
        if pattern.search(text):
            return label
    marker = re.search(r"\b(?:sex|gender)\s*[:=]\s*([mf])\b", text)
    if marker:
        return "雄性" if marker.group(1) == "m" else "雌性"
    if text in {"f", "m"}:
        return "雄性" if text == "m" else "雌性"
    return None


def _baseline_field_value(item: dict, panda: dict | None) -> str | None:
    """Read-only projection of a pre-change panda snapshot for a queued field."""
    if not panda:
        return None
    category = item.get("category")
    fields = item.get("structured_fields") or {}
    if category == "location":
        value = panda.get("current_location")
    elif category == "gender":
        value = _normalize_baseline_gender(panda.get("gender")) or panda.get("gender")
    elif category == "birth":
        if fields.get("die_time") or fields.get("death_date"):
            value = panda.get("die_time")
        elif fields.get("birth_place") and not fields.get("birth_date"):
            value = panda.get("birth_place")
        else:
            value = panda.get("birth_date")
    elif category == "identity":
        if fields.get("aliases") and not fields.get("studbook_id"):
            aliases = panda.get("aliases") or []
            value = "、".join(str(alias).strip() for alias in aliases if str(alias).strip()) or None
        elif fields.get("name") and not fields.get("studbook_id"):
            value = panda.get("name")
        else:
            value = panda.get("studbook_id")
    elif category == "kinship":
        parents = [
            f"父：{panda['father_name']}" if panda.get("father_name") else "",
            f"母：{panda['mother_name']}" if panda.get("mother_name") else "",
        ]
        joined = "；".join(part for part in parents if part)
        return joined or None
    else:
        return None
    return str(value) if value not in (None, "") else None


def _publish_change_reason(item: dict, baseline_value: str | None) -> str:
    explicit = str(item.get("change_reason") or "").strip()
    if explicit:
        return explicit
    category = item.get("category")
    if category == "event":
        return "动态更新"
    has_before = bool(
        baseline_value and str(baseline_value).strip() and str(baseline_value).strip() != "暂无记录"
    )
    if not has_before:
        return "谱系补全" if category == "kinship" else "缺失补全"
    if category == "location":
        return "迁移更新"
    return "信息纠错"
_FIELD_KEY_ZH = {
    "die_time": "去世日期",
    "death_date": "去世日期",
    "birth_date": "出生日期",
    "birth_place": "出生地",
    "current_location": "现居地",
    "gender_zh": "性别",
    "location_zh": "现居地",
    "base_summary": "档案简介",
    "birthplace_legacy_id": "出生地编号",
    "offspring_birth_year": "子代出生年份",
    "offspring_gender": "子代性别",
}
_OTHER_ENTITY_RE = re.compile(r"并非同一只|不是同一只|非同一只|同名不同个体|另一只动物")
_YEAR_RE = re.compile(r"(?<!\d)(19\d{2}|20\d{2})(?!\d)")
_LOCATION_TOKENS = ("柏林", "都江堰", "华盛顿", "北京", "成都", "卧龙", "上海", "广州", "香港", "台北")


def panda_label(item: dict) -> str:
    name = str(item.get("name") or "").strip() or "未命名档案"
    studbook = str(item.get("studbook_id") or "").strip()
    return f"{name} #{studbook}" if studbook else name


def _year_of(value) -> int | None:
    match = _YEAR_RE.search(str(value or ""))
    return int(match.group(1)) if match else None


def humanize_reason(reason: str | None, candidate_baselines: list[dict]) -> str:
    """Strip agent scheduling prefixes, internal ids and english enums from a raw reason."""
    text = (reason or "").strip()
    if not text:
        return ""
    labels = {item.get("id"): panda_label(item) for item in candidate_baselines if item.get("id")}
    text = _INTERNAL_ID_RE.sub(lambda match: labels.get(match.group(0), "相关档案"), text)
    for enum, zh in _INTERNAL_ENUM_ZH.items():
        text = re.sub(rf"(?<![A-Za-z0-9_]){re.escape(enum)}(?![A-Za-z0-9_])", zh, text)
    for key, zh in _FIELD_KEY_ZH.items():
        text = re.sub(rf"(?<![A-Za-z0-9_]){re.escape(key)}(?![A-Za-z0-9_])", zh, text)
    for token, zh in _GENDER_EN_ZH.items():
        text = re.sub(rf"(?<![A-Za-z]){re.escape(token)}(?![A-Za-z])", zh, text, flags=re.I)
    text = re.sub(r"下一步[：:][\s\S]*$", "", text)
    text = re.sub(r"(当前动作|判断依据)[：:]\s*", "", text)
    text = text.replace("Supervisor", "复核代理")
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"[，,]\s*[，,]", "，", text)
    text = re.sub(r"[（(]\s*[、，,;；]?\s*[）)]", "", text)
    text = re.sub(r"^[的\s]+", "", text)
    return text.strip(" ，,；;。")


_AGENT_NODE_ZH = {
    "supervisor": "主控调度",
    "query_db": "904 档案库检索",
    "retrieval_agent": "检索 Agent",
    "review_agent": "审核 Agent",
    "finalize": "收口",
}
_AGENT_STOP_ZH = {
    "evidence_sufficient": "证据充分，提前收口",
    "diminishing_returns": "连续无新增证据，自主早停",
    "diminishing_returns_after_pivots": "多策略轮转后仍无新增证据，自主早停",
    "insufficient_evidence": "证据不足，已保留并列原文，等待人工补充核对",
    "user_cancelled": "用户请求停止，保留已得证据",
    "round_limit": "达到安全检索上限，移交人工",
    "max_pages_reached": "达到网页采集上限，提前收口",
    "budget_exhausted": "检索预算用尽，提前收口",
    "budget_ceiling": "安全检索预算用尽，移交人工",
    "step_limit": "达到步数上限，移交人工",
    "ai_budget_exceeded": "模型预算用尽，移交人工",
    "mock_schema_fallback": "模型返回异常，回退确定性初筛",
    "retriage_replay": "复用网页缓存完成复核",
    "completed": "本批次已正常收口",
    "research_interrupted": "任务中断，保留已得证据",
    "research_failed": "任务失败，保留已得证据",
}


def _agent_stop_label(trace: dict) -> str:
    reason = str(trace.get("stop_reason") or trace.get("termination_reason") or "").strip()
    return _AGENT_STOP_ZH.get(reason, "收口原因未记录，建议以并列原文证据为准")


def _agent_case_brief(trace: dict, evidence_count: int = 0) -> str:
    """Truthful plain-language step summary built only from recorded trace fields."""
    nodes = [node for node in trace.get("nodes_visited") or [] if node in _AGENT_NODE_ZH]
    queries = [query for query in trace.get("search_queries") or [] if str(query).strip()]
    urls = [url for url in trace.get("retrieved_urls") or [] if str(url).strip()]
    db_queries = trace.get("db_queries_used") or 0
    parts = []
    if nodes:
        parts.append("调度路径：" + " → ".join(_AGENT_NODE_ZH[node] for node in nodes))
    else:
        parts.append("历史记录未保存逐步节点")
    if isinstance(db_queries, int) and db_queries > 0:
        parts.append(f"档案库检索 {db_queries} 次")
    retrieved = bool(urls) or "retrieve_web" in (trace.get("tools_called") or [])
    if queries:
        parts.append(f"发起 {len(queries)} 组网页检索" if retrieved
                     else f"记录 {len(queries)} 组网页检索关键词，未记录实际抓取")
    if urls:
        parts.append(f"读取 {len(urls)} 个网页")
    parts.append("自主收口：" + _agent_stop_label(trace))
    if evidence_count:
        parts.append(f"并列保留 {evidence_count} 条来源证据供人工核对")
    return "；".join(parts) + "。"


def _with_agent_trace_human(trace: dict | None, baselines: list[dict] | None = None,
                            evidence_count: int = 0) -> dict | None:
    if not isinstance(trace, dict):
        return trace
    enriched = dict(trace)
    reasoning = humanize_reason(enriched.get("analysis_reason"), baselines or [])
    enriched["summary"] = _agent_case_brief(enriched, evidence_count)
    enriched["reasoning"] = reasoning or "本轮未记录额外推理说明，建议以并列原文证据为准。"
    enriched["trace_inferred"] = not bool(enriched.get("nodes_visited"))
    return enriched


def _merge_agent_trace(trace: dict | None, case: dict | None) -> dict | None:
    if not isinstance(case, dict):
        return trace
    merged = dict(trace or {})
    for key, value in case.items():
        if key in {"summary", "reasoning", "trace_inferred"}:
            continue
        if merged.get(key) in (None, "", [], {}):
            merged[key] = value
    return merged


def _match_agent_trace_case(run_trace: dict | None, trace: dict | None,
                            panda_name: str | None) -> dict | None:
    if not isinstance(run_trace, dict):
        return None
    cases = [case for case in run_trace.get("cases") or [] if isinstance(case, dict)]
    case_id = (trace or {}).get("case_id")
    if case_id:
        match = next((case for case in cases if case.get("case_id") == case_id), None)
        if match:
            return match
    target = normalized_name(panda_name or "")
    if target:
        return next((case for case in cases
                     if normalized_name(str(case.get("panda_name") or "")) == target), None)
    return None


def _with_run_trace_human(run_trace: dict | None) -> dict | None:
    if not isinstance(run_trace, dict):
        return run_trace
    enriched = dict(run_trace)
    cases = []
    for case in run_trace.get("cases") or []:
        if not isinstance(case, dict):
            continue
        merged = dict(case)
        if not merged.get("termination_reason"):
            merged["termination_reason"] = run_trace.get("termination_reason")
        cases.append(_with_agent_trace_human(merged))
    enriched["cases"] = cases
    return enriched


def _two_sentences(text: str) -> str:
    parts = [part for part in re.split(r"(?<=[。！？])", text) if part.strip()]
    return "".join(parts[:2]).strip() or text.strip()


def _split_clauses(text: str) -> list[str]:
    return [part.strip() for part in re.split(r"[，,；;。]", text) if part.strip()]


def _clean_candidate_clause(clause: str, label: str) -> str:
    text = clause
    text = re.sub(rf"(与|同)?底库{re.escape(label)}", "", text)
    text = re.sub(rf"(另一)?候选{re.escape(label)}", "", text)
    text = text.replace(label, "")
    text = re.sub(r"^(且|但|而|并)\s*", "", text)
    text = re.sub(r"^(另一候选|候选|档案)\s*", "", text)
    text = re.sub(r"^[（(]([^）)]*)[）)]", r"\1", text)
    text = re.sub(r"(雌性|雄性)(明显|但|与)", r"\1，\2", text)
    return text.strip(" ，,；;。、")


def _candidate_mention(item: dict, human_reason: str) -> str:
    label = panda_label(item)
    studbook = str(item.get("studbook_id") or "").strip()
    clauses = _split_clauses(human_reason)
    for idx, clause in enumerate(clauses):
        if label not in clause and not (studbook and f"#{studbook}" in clause):
            continue
        segment = _clean_candidate_clause(clause, label)
        if idx + 1 < len(clauses) and re.match(r"^(但|且|而|并)", clauses[idx + 1]):
            segment = f"{segment}，但{_clean_candidate_clause(clauses[idx + 1], label)}"
        return segment
    return ""


def _candidate_attributes(item: dict) -> str:
    parts: list[str] = []
    gender = str(item.get("gender") or "").strip()
    if gender:
        parts.append(gender)
    birth = _year_of(item.get("birth_date"))
    death = _year_of(item.get("death_date") or item.get("die_time"))
    if birth:
        parts.append(f"{birth}年出生")
    if death:
        parts.append(f"{death}年去世")
    if item.get("current_location"):
        parts.append(f"现居{str(item['current_location'])[:24]}")
    return "，".join(parts) or "底库同名档案，资料有限"


def _profile_summary(item: dict) -> str:
    parts: list[str] = []
    gender = str(item.get("gender") or "").strip()
    birth = _year_of(item.get("birth_date"))
    death = _year_of(item.get("death_date") or item.get("die_time"))
    if gender:
        parts.append(gender)
    if birth and death:
        parts.append(f"{birth}年出生，{death}年去世")
    elif birth:
        parts.append(f"{birth}年出生")
    elif death:
        parts.append(f"{death}年去世")
    else:
        parts.append("出生与去世日期底库暂缺")
    location = str(item.get("current_location") or "").strip()
    if location:
        parts.append(f"现居{location[:24]}")
    return " · ".join(parts)


def _clue_statements(evidences: list[dict], main_name: str | None):
    primary: list[str] = []
    for item in evidences:
        statement = str(item.get("statement") or "").strip()
        if not statement:
            continue
        if main_name and main_name.lower() not in statement.lower():
            continue
        if _OTHER_ENTITY_RE.search(statement):
            continue
        primary.append(statement)
    if primary:
        return primary
    return [str(item.get("statement") or "").strip() for item in evidences if item.get("statement")]


def _evidence_clues(evidences: list[dict],
                    main_name: str | None = None) -> tuple[str, set[str], set[int]]:
    statements = _clue_statements(evidences, main_name)
    text = " ".join(statements)
    votes: dict[str, int] = {}
    for statement in statements:
        for gender_zh, pattern in _GENDER_PATTERNS:
            if pattern.search(statement):
                votes[gender_zh] = votes.get(gender_zh, 0) + 1
    genders: set[str] = set()
    if votes:
        best = max(votes.values())
        genders = {gender for gender, count in votes.items() if count == best}
    years = {int(year) for year in _YEAR_RE.findall(text)}
    return text, genders, years


def _web_clue_summary(genders: set[str], years: set[int], clue_text: str) -> str:
    parts: list[str] = []
    if genders:
        parts.append("、".join(sorted(genders)))
    if years:
        low, high = min(years), max(years)
        parts.append(f"{low}年" if low == high else f"{low}年至{high}年")
    location = next((token for token in _LOCATION_TOKENS if token in clue_text), "")
    if location:
        parts.append(f"涉及{location}")
    if not parts:
        return "外部网页线索：原文未给出明确的性别、年代或地点。"
    return "外部网页线索：" + "，".join(parts) + "。"


def _year_span(years: set[int]) -> str:
    low, high = min(years), max(years)
    return f"{low}年" if low == high else f"{low}—{high}年"


def _compare_note(item: dict, genders: set[str], years: set[int]) -> str:
    notes: list[str] = []
    gender = str(item.get("gender") or "").strip()
    if gender and genders:
        if gender in genders:
            notes.append("性别一致")
        else:
            notes.append(f"⚠ 底库记为{gender}，与网页「{'/'.join(sorted(genders))}」冲突")
    birth = _year_of(item.get("birth_date"))
    if birth and years:
        if birth < min(years) - 1 or birth > max(years) + 1:
            notes.append(f"出生年份（{birth}年）与网页记载年代（{_year_span(years)}）不符")
    death = _year_of(item.get("death_date") or item.get("die_time"))
    if death and years and death in years:
        notes.append("去世年份吻合")
    if not notes:
        return "网页线索有限，建议对照原文确认"
    conflict = any(note.startswith("⚠") for note in notes)
    return "，".join(notes) + ("，建议谨慎核对" if conflict else "，建议重点核实")


def _exclusion_reason(item: dict, genders: set[str], years: set[int], note: str) -> str:
    reasons: list[str] = []
    gender = str(item.get("gender") or "").strip()
    if gender and genders and gender not in genders:
        reasons.append(f"底库记为{gender}，与网页记载的{'/'.join(sorted(genders))}不符")
    birth = _year_of(item.get("birth_date"))
    if birth and years and (birth < min(years) - 1 or birth > max(years) + 1):
        reasons.append(f"出生年份（{birth}年）与网页记载年代（{_year_span(years)}）不符")
    if reasons:
        return "；".join(reasons)
    return note or "资料不吻合，暂不列为候选"


def _candidate_score(item: dict, human_reason: str, clue_text: str,
                     clue_genders: set[str], clue_years: set[int]) -> int:
    score = 0
    mention = _candidate_mention(item, human_reason)
    if mention:
        if re.search(r"吻合|一致|匹配|优先|为主", mention):
            score += 3
        if re.search(r"不符|冲突|不同个体|明显", mention):
            score -= 3
    gender = str(item.get("gender") or "")
    if gender and clue_genders:
        score += 2 if gender in clue_genders else -2
    death = str(item.get("death_date") or item.get("die_time") or "")[:10]
    if death and (death in clue_text or death[:4] in clue_text):
        score += 2
    birth = _year_of(item.get("birth_date"))
    if birth is not None and birth in clue_years:
        score += 1
    elif birth is not None and clue_years and (birth < min(clue_years) - 1 or birth > max(clue_years) + 1):
        score -= 3
    summary = f"{item.get('current_location') or ''} {item.get('summary') or ''}"
    if any(token in clue_text and token in summary for token in _LOCATION_TOKENS):
        score += 2
    return score


def identity_candidate_guidance(*, panda_name: str | None, candidate_baselines: list[dict],
                                evidences: list[dict], analysis_reason: str | None) -> dict:
    human_reason = humanize_reason(analysis_reason, candidate_baselines)
    clue_text, clue_genders, clue_years = _evidence_clues(evidences, panda_name)
    web_clue_summary = _web_clue_summary(clue_genders, clue_years, clue_text)
    ranked: list[tuple[int, int, dict, str]] = []
    for index, item in enumerate(candidate_baselines):
        reason = _candidate_mention(item, human_reason) or _candidate_attributes(item)
        ranked.append((_candidate_score(item, human_reason, clue_text, clue_genders, clue_years),
                       index, item, reason))
    ranked.sort(key=lambda row: (-row[0], row[1]))
    positive = [row for row in ranked if row[0] > 0]
    shortlisted_rows = (positive or ranked)[:2]
    shortlisted_ids = {row[2].get("id") for row in shortlisted_rows}
    shortlisted: list[dict] = []
    for offset, (_, _, item, reason) in enumerate(shortlisted_rows):
        badge = "推荐匹配" if positive and offset == 0 else "建议核实"
        label = panda_label(item)
        compare_note = _compare_note(item, clue_genders, clue_years)
        shortlisted.append({
            "panda_id": item.get("id"),
            "name": item.get("name"),
            "studbook_id": item.get("studbook_id"),
            "gender": item.get("gender"),
            "birth_date": item.get("birth_date"),
            "death_date": item.get("death_date") or item.get("die_time"),
            "current_location": item.get("current_location"),
            "badge": badge,
            "profile_summary": _profile_summary(item),
            "compare_note": compare_note,
            "reason": reason,
            "draft_rationale": f"确认网页线索对应底库档案「{label}」：{reason}（{compare_note}）。",
        })
    excluded: list[dict] = []
    for score, _, item, reason in ranked:
        if item.get("id") in shortlisted_ids:
            continue
        excluded.append({
            "panda_id": item.get("id"),
            "name": item.get("name"),
            "studbook_id": item.get("studbook_id"),
            "gender": item.get("gender"),
            "birth_date": item.get("birth_date"),
            "death_date": item.get("death_date") or item.get("die_time"),
            "reason": _exclusion_reason(item, clue_genders, clue_years, reason),
        })
    if shortlisted:
        top = shortlisted[0]
        summary = (
            f"网页线索指向 {len(candidate_baselines)} 条同名档案，尚不能唯一匹配。"
            f"重点候选「{panda_label(top)}」{top['reason']}，请人工确认对应个体。"
        )
        headline = f"{panda_name or '该个体'}的身份需要人工确认"
        recommended_action = "confirm_identity"
        recommended_panda_id = top.get("panda_id")
        draft_rationale = top.get("draft_rationale") or ""
    else:
        summary = (
            f"网页提到「{panda_name or '该个体'}」，但底库暂无可对应的档案，"
            "请人工核实是否为新个体。"
        )
        headline = f"{panda_name or '该个体'}的身份需要人工确认"
        recommended_action = "mark_uncertain"
        recommended_panda_id = None
        draft_rationale = ""
    return {
        "state_mode": "identity_insufficient",
        "review_brief": {
            "headline": headline,
            "summary": summary,
            "web_clue_summary": web_clue_summary,
            "recommended_action": recommended_action,
            "recommended_panda_id": recommended_panda_id,
            "recommended_statement": None,
            "draft_rationale": draft_rationale,
        },
        "shortlisted_candidates": shortlisted,
        "excluded_candidates": excluded,
    }


def review_guidance(*, conflict_type: str | None, category: str | None, panda_id: str | None,
                    panda_name: str | None, candidate_baselines: list[dict], evidences: list[dict],
                    analysis_reason: str | None) -> dict:
    """Deterministic shortlist / brief used by review cards and Copilot card sync."""
    label = FIELD_LABELS.get(category or "", "事实描述")
    identity_insufficient = conflict_type == "identity_mismatch" and not panda_id
    if identity_insufficient:
        return identity_candidate_guidance(
            panda_name=panda_name, candidate_baselines=candidate_baselines,
            evidences=evidences, analysis_reason=analysis_reason,
        )

    ordered = ordered_evidences(evidences)
    grounded = [item for item in ordered if item.get("verbatim_quote")]
    pool = grounded or ordered
    shortlisted: list[dict] = []
    for evidence in pool[:2]:
        origin = evidence.get("source_name") or "该来源"
        date = evidence.get("published_on") or evidence.get("observed_on") or "日期未知"
        shortlisted.append({
            "fact_id": evidence.get("fact_id"),
            "statement": evidence.get("statement"),
            "source_name": evidence.get("source_name"),
            "source_url": evidence.get("source_url"),
            "published_on": evidence.get("published_on") or evidence.get("observed_on"),
            "evidence_tier": evidence.get("evidence_tier"),
            "trust_tier": evidence.get("trust_tier"),
            "is_watched_site": bool(evidence.get("is_watched_site")),
            "reason": "官方/可信来源且原文可逐字追溯" if evidence.get("is_watched_site")
            else ("原文可逐字追溯，建议优先核对" if evidence.get("verbatim_quote") else "仅搜索摘要，需回溯源页"),
            "draft_rationale": f"采信{origin}（{date}）：{evidence.get('statement')}",
        })
    shortlisted_ids = {item["fact_id"] for item in shortlisted}
    excluded = [{
        "fact_id": evidence.get("fact_id"),
        "statement": evidence.get("statement"),
        "reason": "证据等级较低或原文未能逐字追溯，暂不作为首选",
    } for evidence in evidences if evidence.get("fact_id") not in shortlisted_ids]
    top = shortlisted[0] if shortlisted else None
    recommended_action = "approve_candidate" if top else "mark_uncertain"
    clue_text, clue_genders, clue_years = _evidence_clues(evidences, panda_name)
    web_clue_summary = _web_clue_summary(clue_genders, clue_years, clue_text)
    raw_reason = analysis_reason or ""
    has_internal_directive = bool(re.search(r"当前动作|判断依据|下一步|Supervisor", raw_reason))
    human_reason = humanize_reason(raw_reason, candidate_baselines)
    if has_internal_directive or not human_reason or _INTERNAL_ID_RE.search(human_reason) \
            or re.search(r"[A-Za-z]+_[A-Za-z_]+", human_reason):
        default_summary = {
            "multi_source_competing": f"有 {max(1, len(evidences))} 条来源对{label}给出不同说法，请对照原文后裁决。",
            "redline_mandatory_review": "该候选命中敏感红线，必须人工复核，不能自动发布。",
            "identity_mismatch": "网页身份线索与底库记录存在冲突，请核对候选档案后确认。",
            "baseline_conflict": f"网页信息与底库记录的{label}不一致，请核对来源原文后决定是否采纳。",
        }.get(conflict_type or "", f"{label}存在多个相互竞争的说法，请人工对照原文与底库后裁决。")
        summary = default_summary
    else:
        summary = _two_sentences(human_reason)
    return {
        "state_mode": "conflict_ready",
        "review_brief": {
            "headline": f"{panda_name or '该个体'}的{label}需要人工核对",
            "summary": summary,
            "web_clue_summary": web_clue_summary,
            "recommended_action": recommended_action,
            "recommended_panda_id": panda_id,
            "recommended_statement": top["statement"] if top else None,
            "draft_rationale": top["draft_rationale"] if top else "",
        },
        "shortlisted_candidates": shortlisted,
        "excluded_candidates": excluded,
    }


def discovered_aliases(fact: dict, baseline: dict | None) -> list[str]:
    if not baseline:
        return []
    match = fact.get("_identity")
    known = panda_names(baseline)
    candidates: list[str] = []
    if fact.get("category") == "identity" or (match and match.matched_by in {"studbook_joint", "legacy_id"}):
        candidates.extend(split_alias_values(fact.get("panda_name") or ""))
    structured = fact.get("structured_fields") or {}
    for key in ("original_name", "english_name", "foreign_name", "former_name", "aliases", "alias", "nickname"):
        value = structured.get(key)
        if isinstance(value, str):
            candidates.extend(split_alias_values(value))
    return [name for name in dict.fromkeys(candidates)
            if normalized_name(name) and normalized_name(name) not in known]


def fact_fingerprint(fact: dict) -> str:
    payload = "|".join([
        normalized_name(fact["panda_name"]),
        normalized(fact.get("studbook_id") or ""),
        fact["category"],
        normalized(fact.get("_value") or ""),
        normalized(fact["fact_statement"]),
        fact.get("event_time") or "",
        fact.get("valid_from") or "",
    ])
    return sha256(payload.encode("utf-8")).hexdigest()


def compose_panda_summary(panda: dict) -> str:
    parts: list[str] = []
    if panda.get("birth_date"):
        parts.append(f"出生日期：{panda['birth_date']}")
    if panda.get("gender"):
        parts.append(f"性别：{panda['gender']}")
    if panda.get("current_location"):
        parts.append(f"现居地：{panda['current_location']}")
    if panda.get("aliases"):
        parts.append(f"别名：{'、'.join(panda['aliases'])}")
    base_summary = (panda.get("base_summary") or "").strip()
    if base_summary and base_summary != "暂无记录":
        parts.append(base_summary)
    for note in panda.get("events") or []:
        if note and note not in parts:
            parts.append(note)
    return "；".join(parts)[:4000] if parts else "暂无记录"


@dataclass
class Discovery:
    url: httpx.URL
    method: str
    title: str = ""
    snippet: str = ""
    site: dict | None = None


@dataclass
class CrawlFrontier:
    key: str
    site: dict | None
    pending: deque[tuple[str, str]]
    seen: set[str]
    last_visit: str = ""
    revision: int = 0
    retries: list[tuple[str, str]] = field(default_factory=list)

    def add(self, url: httpx.URL, title: str):
        key = normalize_url(str(url))
        if key not in self.seen:
            self.seen.add(key)
            self.pending.append((str(url), title))


@dataclass
class ResearchPlan:
    run: dict
    inputs: RunInput
    connection: SearchConnection | None
    sites: list[dict]
    crawl_sites: list[dict]
    direct: list[httpx.URL]
    ai_revision: int


class ActiveResearch:
    def __init__(self, store: Store, ai: AIService, web: ResearchWeb):
        self.store = store
        self.ai = ai
        self.web = web
        self._crawl_lock = Lock()
        self.agent_graph = ResearchAgentGraph(self)
        self.search = SearchServiceSettings(store, web, ai.cipher, ai=ai)
        self.crawl = CrawlServiceSettings(store, ai.cipher)
        if web.crawl_key_provider is None:
            web.crawl_key_provider = self.crawl.active_firecrawl_key
        if web.crawl_provider_provider is None:
            web.crawl_provider_provider = self.crawl.active_provider
        with store.connect(write=True) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS research_metadata (key TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS watched_sites (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS candidate_sites (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE,
                    domain TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS research_pandas (id TEXT PRIMARY KEY, studbook TEXT, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS research_runs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS research_pages (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES research_runs,
                    ordinal INTEGER NOT NULL, data TEXT NOT NULL, body_text TEXT);
                CREATE TABLE IF NOT EXISTS research_facts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES research_runs,
                    page_id TEXT NOT NULL REFERENCES research_pages, ordinal INTEGER NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS research_conflicts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES research_runs,
                    created_at TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS publish_queue (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES research_runs,
                    fact_id TEXT NOT NULL REFERENCES research_facts, created_at TEXT NOT NULL, baseline_version INTEGER, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS research_panda_versions (id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (id, version));
                CREATE TABLE IF NOT EXISTS research_page_cache (cache_key TEXT PRIMARY KEY, url_norm TEXT NOT NULL,
                    content_sha256 TEXT NOT NULL, extracted_facts TEXT NOT NULL, last_run_id TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS crawl_watermarks (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS research_fact_fingerprints (fingerprint TEXT PRIMARY KEY, run_id TEXT NOT NULL,
                    panda_id TEXT, created_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS research_run_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
                    seq INTEGER NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS research_pages_by_run ON research_pages(run_id, ordinal);
                CREATE INDEX IF NOT EXISTS research_facts_by_run ON research_facts(run_id, ordinal);
                CREATE INDEX IF NOT EXISTS research_run_events_by_run ON research_run_events(run_id, seq);
            """)
            ensure_pandas_schema(db)
        with store.connect(write=True) as db:
            db.execute("INSERT OR IGNORE INTO research_metadata VALUES ('initial_sites')")
            # Additive and idempotent: newly recommended sources are picked up on
            # existing databases while user edits to seeded sites are preserved.
            self.seed_sites(db)
            stranded = load_rows(db.execute("SELECT data FROM research_runs WHERE json_extract(data, '$.status') IN ('queued', 'running', 'stopping')"))
            for run in stranded:
                self.update_run(db, run, status="failed", current_stage="failed", error="research_interrupted",
                                termination_reason="research_interrupted", finished_at=stamp())

    @staticmethod
    def seed_sites(db) -> list[dict]:
        existing = {normalize_url(row[0]) for row in db.execute("SELECT url FROM watched_sites")}
        added = []
        date_now = stamp()
        for key, name, url, tier, priority in RECOMMENDED_SITES:
            if normalize_url(url) in existing:
                continue
            site = dict(id=key, name=name, base_url=url, domain=public_url(url).host, trust_tier=tier,
                        priority=priority, crawl_enabled=True, notes=None, created_at=date_now, updated_at=date_now)
            if db.execute("INSERT OR IGNORE INTO watched_sites VALUES (?, ?, ?)", (key, url, dump(site))).rowcount:
                added.append(site)
        return added

    def sync_recommended_sites(self) -> dict:
        with self.store.connect(write=True) as db:
            added = self.seed_sites(db)
        return {"added_count": len(added), "sites": added}

    def sites(self) -> list[dict]:
        with self.store.connect() as db:
            rows = load_rows(db.execute("SELECT data FROM watched_sites"))
        return sorted(rows, key=lambda site: (-site["priority"], site["name"], site["id"]))

    def save_site(self, data: SitePatch, site_id: str | None = None) -> dict:
        values = data.model_dump(exclude_unset=site_id is not None)
        if "base_url" in values:
            url, _ = self.web.validate(values["base_url"])
            values.update(base_url=str(url), domain=url.host)
        with self.store.connect(write=True) as db:
            date = stamp()
            site = (require_row(db.execute("SELECT data FROM watched_sites WHERE id = ?", (site_id,)).fetchone(),
                                "watched_site_not_found") if site_id else dict(id=identifier("site"), created_at=date))
            site.update(values, updated_at=date)
            try:
                db.execute("""INSERT INTO watched_sites VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET
                    url=excluded.url, data=excluded.data""", (site["id"], site["base_url"], dump(site)))
            except sqlite3.IntegrityError:
                raise StoreError(409, "watched_site_exists") from None
        return site

    def delete_site(self, site_id: str) -> None:
        with self.store.connect(write=True) as db:
            if not db.execute("DELETE FROM watched_sites WHERE id=?", (site_id,)).rowcount:
                raise StoreError(404, "watched_site_not_found")

    def candidate_sites(self, status: str | None = None) -> list[dict]:
        with self.store.connect() as db:
            rows = load_rows(db.execute("SELECT data FROM candidate_sites ORDER BY rowid DESC"))
        return [row for row in rows if status is None or row["status"] == status]

    def discover_candidate_sites(self, data: SiteDiscoverInput, actor: str) -> dict:
        if risk_flags(data.query):
            raise StoreError(422, "research_sensitive_target_forbidden")
        connection = self.search.connection()
        hits = self.search.search(connection, data.query)
        existing_sites = self.sites()
        watched_roots = {site["domain"].removeprefix("www.") for site in existing_sites}
        with self.store.connect() as db:
            existing_cands = load_rows(db.execute("SELECT data FROM candidate_sites"))
        cand_roots = {cand["domain"].removeprefix("www.") for cand in existing_cands}
        created: list[dict] = []
        date_now = stamp()
        with self.store.connect(write=True) as db:
            for hit in hits:
                if len(created) >= data.max_candidates:
                    break
                try:
                    url, _ = self.web.validate(hit.url)
                except StoreError:
                    continue
                root = url.host.removeprefix("www.")
                if root in watched_roots or root in cand_roots:
                    continue
                entry_url = f"{url.scheme}://{url.netloc.decode('ascii')}/"
                candidate = dict(
                    id=identifier("cand"),
                    name=(hit.title or url.host)[:120],
                    base_url=entry_url,
                    sample_url=str(url),
                    domain=url.host,
                    snippet=(hit.snippet or "")[:500],
                    discovery_query=data.query,
                    suggested_trust_tier="C_community",
                    status="pending",
                    created_by=actor,
                    reviewed_by=None,
                    reviewed_at=None,
                    watched_site_id=None,
                    created_at=date_now,
                    updated_at=date_now,
                )
                try:
                    db.execute("INSERT INTO candidate_sites VALUES (?, ?, ?, ?, ?)", (
                        candidate["id"], candidate["base_url"], candidate["domain"], "pending", dump(candidate),
                    ))
                except sqlite3.IntegrityError:
                    continue
                cand_roots.add(root)
                created.append(candidate)
        return {"discovered_count": len(created), "candidates": created}

    def confirm_candidate_site(self, candidate_id: str, data: CandidateConfirmInput, actor: str) -> dict:
        date_now = stamp()
        watched_site = None
        with self.store.connect(write=True) as db:
            candidate = require_row(
                db.execute("SELECT data FROM candidate_sites WHERE id=?", (candidate_id,)).fetchone(),
                "candidate_site_not_found",
            )
            if candidate["status"] != "pending":
                raise StoreError(409, "candidate_site_already_reviewed")
            if data.action == "approve":
                tier = data.trust_tier or candidate.get("suggested_trust_tier") or "C_community"
                name = (data.name or candidate["name"])[:120]
                url, _ = self.web.validate(candidate["base_url"])
                watched_site = dict(
                    id=identifier("site"),
                    name=name,
                    base_url=str(url),
                    domain=url.host,
                    trust_tier=tier,
                    priority=60,
                    crawl_enabled=True,
                    notes=f"Discovered via query: {candidate.get('discovery_query', '')}",
                    created_at=date_now,
                    updated_at=date_now,
                )
                try:
                    db.execute("INSERT INTO watched_sites VALUES (?, ?, ?)", (
                        watched_site["id"], watched_site["base_url"], dump(watched_site),
                    ))
                except sqlite3.IntegrityError:
                    raise StoreError(409, "watched_site_exists") from None
                candidate.update(
                    status="approved", reviewed_by=actor, reviewed_at=date_now,
                    watched_site_id=watched_site["id"], updated_at=date_now,
                )
            else:
                candidate.update(status="rejected", reviewed_by=actor, reviewed_at=date_now, updated_at=date_now)
            db.execute("UPDATE candidate_sites SET status=?, data=? WHERE id=?", (
                candidate["status"], dump(candidate), candidate_id,
            ))
        return {"candidate": candidate, "watched_site": watched_site}

    def pandas(self, query: str | None) -> list[dict]:
        with self.store.connect() as db:
            rows = self.panda_rows(db)
        if query:
            needle = normalized(query)
            norm_needle = normalized_name(query)
            rows = [
                row for row in rows
                if any(needle in normalized(value) for value in [row["name"], row["studbook_id"] or "", *row["aliases"]])
                or (norm_needle and any(norm_needle in alias for alias in panda_names(row)))
            ]
        return rows

    @staticmethod
    def panda_rows(db) -> list[dict]:
        return load_rows(db.execute("SELECT data FROM research_pandas ORDER BY json_extract(data, '$.name'), id"))

    @staticmethod
    def write_panda(db, panda: dict):
        db.execute("""INSERT INTO research_pandas VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET
            studbook=excluded.studbook, data=excluded.data""",
            (panda["id"], normalized(panda["studbook_id"]) if panda["studbook_id"] else None, dump(panda)))

    @staticmethod
    def record_version(
        db, panda: dict, *, base_version: int | None, actor_type: str, actor_id: str,
        action: str, changed_fields: list[str], evidence_refs: list[dict] | None = None,
        trigger_run_id: str | None = None, reason: str = "", rolled_back_from_version: int | None = None,
        rationale_origin: str | None = None,
    ) -> dict:
        created_at = stamp()
        ver = dict(
            id=identifier("ver"),
            panda_id=panda["id"],
            version=panda["version"],
            base_version=base_version,
            actor_type=actor_type,
            actor_id=actor_id,
            action=action,
            changed_fields=changed_fields,
            summary=panda.get("summary") or "",
            rationale_origin=rationale_origin,
            structured_snapshot={
                "name": panda.get("name"),
                "studbook_id": panda.get("studbook_id"),
                "aliases": panda.get("aliases", []),
                "gender": panda.get("gender"),
                "current_location": panda.get("current_location"),
                "birth_date": panda.get("birth_date"),
                "last_source_url": panda.get("last_source_url"),
                "legacy_panda_id": panda.get("legacy_panda_id"),
                "source_snapshot": panda.get("source_snapshot"),
                "events": panda.get("events", []),
                "base_summary": panda.get("base_summary"),
                "state_valid_from": panda.get("state_valid_from", {}),
                "location_history": panda.get("location_history", []),
            },
            evidence_refs=evidence_refs or [],
            trigger_run_id=trigger_run_id,
            reason=reason,
            rolled_back_from_version=rolled_back_from_version,
            created_at=created_at,
        )
        db.execute("INSERT OR REPLACE INTO research_panda_versions VALUES (?, ?, ?, ?)",
                   (panda["id"], panda["version"], dump(ver), created_at))
        return ver

    BASELINE_FIELDS = (
        "name", "studbook_id", "aliases", "gender", "current_location", "birth_date",
        "birth_place", "birthplace_legacy_id", "die_time", "father_legacy_id",
        "mother_legacy_id", "father_name", "mother_name", "grow_history",
        "legacy_panda_id", "source_snapshot",
    )

    def import_institution_library(self, records: list[dict], actor: str) -> dict:
        imported = []
        updated_count = 0
        skipped_count = 0
        with self.store.connect(write=True) as db:
            ensure_pandas_schema(db)
            for rec in records:
                name = (rec.get("name") or "").strip()
                legacy_id = (str(rec["legacy_panda_id"]).strip()
                             if rec.get("legacy_panda_id") not in (None, "") else None)
                if not name or not legacy_id or risk_flags(dump(rec)):
                    skipped_count += 1
                    continue
                row = db.execute(
                    "SELECT data FROM research_pandas WHERE json_extract(data, '$.legacy_panda_id')=? ORDER BY id LIMIT 1",
                    (legacy_id,),
                ).fetchone()
                existing = json.loads(row[0]) if row else None
                date_now = stamp()
                if existing:
                    changed = []
                    for field_key in self.BASELINE_FIELDS:
                        new_val = rec.get(field_key)
                        if field_key == "aliases":
                            merged = list(dict.fromkeys([*existing.get("aliases", []), *(new_val or [])]))
                            if existing.get("name") and normalized_name(existing["name"]) != normalized_name(name):
                                merged = list(dict.fromkeys([*merged, existing["name"]]))
                            if merged != existing.get("aliases", []):
                                existing["aliases"] = merged
                                changed.append("aliases")
                            continue
                        if field_key == "name":
                            if name and existing.get("name") != name:
                                merged = list(dict.fromkeys([*existing.get("aliases", []), existing.get("name")]))
                                existing["name"] = name
                                existing["aliases"] = [alias for alias in merged if alias]
                                changed.extend(["name", "aliases"])
                            continue
                        if new_val is not None and existing.get(field_key) != new_val:
                            existing[field_key] = new_val
                            changed.append(field_key)
                    new_summary = rec.get("summary")
                    if new_summary and existing.get("summary") != new_summary and not existing.get("events"):
                        existing["base_summary"] = new_summary
                        existing["summary"] = new_summary
                        changed.append("summary")
                    changed = sorted(set(changed))
                    if not changed:
                        skipped_count += 1
                        continue
                    base_ver = existing.get("version", 1)
                    existing.update(version=base_ver + 1, updated_at=date_now)
                    self.write_panda(db, existing)
                    self.record_version(db, existing, base_version=base_ver, actor_type="seed", actor_id=actor,
                                        action="seed", changed_fields=changed, reason="机构真实底库只读同步")
                    updated_count += 1
                    imported.append(existing)
                else:
                    panda = dict(
                        id=identifier("panda"), name=name, studbook_id=rec.get("studbook_id"),
                        aliases=rec.get("aliases", []), gender=rec.get("gender"),
                        current_location=rec.get("current_location"), birth_date=rec.get("birth_date"),
                        birth_place=rec.get("birth_place"),
                        birthplace_legacy_id=rec.get("birthplace_legacy_id"), die_time=rec.get("die_time"),
                        father_legacy_id=rec.get("father_legacy_id"),
                        mother_legacy_id=rec.get("mother_legacy_id"),
                        father_name=rec.get("father_name"), mother_name=rec.get("mother_name"),
                        grow_history=rec.get("grow_history"),
                        summary=rec.get("summary", "暂无记录"), base_summary=rec.get("summary", ""),
                        events=[], state_valid_from={}, location_history=[],
                        legacy_panda_id=legacy_id, source_snapshot=rec.get("source_snapshot"),
                        is_auto_updated_recently=False, version=1, last_source_url=None,
                        created_at=date_now, updated_at=date_now,
                    )
                    self.write_panda(db, panda)
                    self.record_version(db, panda, base_version=None, actor_type="seed", actor_id=actor,
                                        action="seed",
                                        changed_fields=[key for key in self.BASELINE_FIELDS if panda.get(key) not in (None, "", [])],
                                        reason="机构真实底库只读导入")
                    imported.append(panda)
        return {"imported_count": len(imported), "updated_count": updated_count, "skipped_count": skipped_count, "pandas": imported}

    def import_from_sql(self, sql_path: str | None = None, *, actor: str = "system/sql_import") -> dict:
        available, records = extract_sanitized_pandas_from_sql(sql_path)
        if not available:
            return {"available": False, "imported_count": 0, "updated_count": 0, "skipped_count": 0, "pandas": []}
        result = self.import_institution_library(records, actor)
        return {"available": True, **result}

    def save_panda(self, data: PandaPatch, panda_id: str | None = None, actor: str = "human") -> dict:
        values = data.model_dump(exclude_unset=panda_id is not None)
        if risk_flags(dump(values)):
            raise StoreError(422, "panda_sensitive_data_forbidden")
        with self.store.connect(write=True) as db:
            date_now = stamp()
            if panda_id is None:
                panda = dict(
                    id=identifier("panda"), studbook_id=None, gender=None, current_location=None,
                    birth_date=None, last_source_url=None, legacy_panda_id=None, source_snapshot=None,
                    is_auto_updated_recently=False, events=[], state_valid_from={}, location_history=[],
                    base_summary=values.get("summary", ""), version=1, created_at=date_now, updated_at=date_now,
                )
                panda.update(values)
                self.write_panda(db, panda)
                self.record_version(db, panda, base_version=None, actor_type="human", actor_id=actor,
                                    action="manual_edit", changed_fields=sorted(values.keys()), reason="人工新建资料")
                return panda
            panda = require_row(db.execute("SELECT data FROM research_pandas WHERE id = ?", (panda_id,)).fetchone(),
                                "panda_not_found")
            changed = [k for k, v in values.items() if panda.get(k) != v]
            if not changed:
                return panda
            base_ver = panda["version"]
            if "summary" in values:
                panda["base_summary"] = values["summary"]
            panda.update(values, version=base_ver + 1, updated_at=date_now, is_auto_updated_recently=False)
            self.write_panda(db, panda)
            self.record_version(db, panda, base_version=base_ver, actor_type="human", actor_id=actor,
                                action="manual_edit", changed_fields=changed, reason="人工编辑资料")
        return panda

    def panda_versions(self, panda_id: str) -> list[dict]:
        with self.store.connect() as db:
            rows = load_rows(db.execute("SELECT data FROM research_panda_versions WHERE id=? ORDER BY version DESC", (panda_id,)))
            if not rows:
                exists = db.execute("SELECT 1 FROM research_pandas WHERE id=?", (panda_id,)).fetchone()
                if not exists:
                    raise StoreError(404, "panda_not_found")
        return rows

    def rollback_panda_api(self, panda_id: str, data: RollbackInput, actor: str) -> dict:
        with self.store.connect(write=True) as db:
            current = require_row(db.execute("SELECT data FROM research_pandas WHERE id=?", (panda_id,)).fetchone(),
                                  "panda_not_found")
            if data.expected_current_version is not None and current["version"] != data.expected_current_version:
                raise StoreError(409, "version_conflict")
            target_row = db.execute("SELECT data FROM research_panda_versions WHERE id=? AND version=?",
                                    (panda_id, data.target_version)).fetchone()
            target_ver = require_row(target_row, "version_not_found")
            snap = target_ver.get("structured_snapshot") or target_ver
            restore_keys = ("name", "studbook_id", "aliases", "gender", "current_location", "birth_date",
                            "last_source_url", "legacy_panda_id", "source_snapshot", "events",
                            "base_summary", "state_valid_from", "location_history")
            restored = current.copy()
            changed = []
            for key in restore_keys:
                if key in snap:
                    if restored.get(key) != snap[key]:
                        changed.append(key)
                    restored[key] = snap[key]
            target_summary = target_ver.get("summary")
            if target_summary is not None and restored.get("summary") != target_summary:
                restored["summary"] = target_summary
                if "summary" not in changed:
                    changed.append("summary")
            base_ver = current["version"]
            restored.update(version=base_ver + 1, updated_at=stamp(), is_auto_updated_recently=False)
            self.write_panda(db, restored)
            ver = self.record_version(
                db, restored, base_version=base_ver, actor_type="human", actor_id=actor,
                action="rollback", changed_fields=changed, reason=data.reason,
                rolled_back_from_version=data.target_version,
            )
        return {"panda": restored, "version_record": ver}

    def start(self, data: RunInput, actor: str) -> ResearchPlan:
        ai_revision = self.ai.require_workload_ready()
        sites = self.sites()
        known = {site["id"] for site in sites}
        if any(site_id not in known for site_id in data.site_ids):
            raise StoreError(404, "watched_site_not_found")
        crawl = (
            []
            if data.mode == "keyword_search" and not data.site_ids
            else [site for site in sites if site["crawl_enabled"] and (not data.site_ids or site["id"] in data.site_ids)]
        )
        pandas = self.pandas(None)
        panda = next((item for item in pandas if item["id"] == data.panda_id), None)
        if data.panda_id and not panda:
            raise StoreError(404, "panda_not_found")
        name = data.panda_name or (panda["name"] if panda else None)
        studbook = data.studbook_id or (panda["studbook_id"] if panda else None)
        query = data.query or (
            f"大熊猫 {name}" if name else f"大熊猫 谱系号 {studbook}" if studbook else ""
        )
        if risk_flags(" ".join(filter(None, (query, name, studbook)))):
            raise StoreError(422, "research_sensitive_target_forbidden")
        direct = [self.web.validate(value)[0] for value in data.direct_urls]
        can_search = data.mode in {"keyword_search", "hybrid"} and bool(query)
        can_crawl = data.mode in {"site_crawl", "hybrid"} and bool(crawl or direct)
        if not (can_search or can_crawl):
            raise StoreError(422, "research_target_required")
        connection = self.search.connection() if data.mode == "keyword_search" else None
        run = dict(id=identifier("run"), mode=data.mode, query=query, panda_id=data.panda_id, panda_name=name,
                   studbook_id=studbook, search_provider=connection.provider if connection else self.search.status()[0],
                   status="queued", current_stage="discovering", created_by=actor, created_at=stamp(), finished_at=None,
                   error=None, termination_reason=None, stop_reason=None, cancel_requested=False,
                   cost_micros_start=self._charged_micros(), cost_rmb=0.0,
                   counts=COUNTS.copy(), model_tokens=0,
                   supplemental_pool_pages=data.supplemental_pool_pages,
                   stop_strategy=data.stop_strategy,
                   pool_status=SupplementalPool(data.supplemental_pool_pages).status())
        with self.store.connect(write=True) as db:
            db.execute("INSERT INTO research_runs VALUES (?, ?, ?)", (run["id"], run["created_at"], dump(run)))
            self._emit_event(run, "system", "queued", f"采集任务已排队（{data.mode}），等待开始。", db=db)
        return ResearchPlan(run, data, sites=sites, crawl_sites=crawl, direct=direct, connection=connection,
                            ai_revision=ai_revision)

    @staticmethod
    def update_run(db, run: dict, **changes):
        run.update(changes)
        db.execute("UPDATE research_runs SET data=? WHERE id=?", (dump(run), run["id"]))

    def set_run(self, run: dict, **changes):
        with self.store.connect(write=True) as db:
            self.update_run(db, run, **changes)

    def _charged_micros(self) -> int:
        with self.store.connect() as db:
            row = db.execute("SELECT COALESCE(SUM(charged), 0) AS micros FROM ai_usage").fetchone()
        return int(row["micros"] or 0)

    def _run_cost(self, run: dict) -> float | None:
        start = run.get("cost_micros_start")
        if start is None:
            # Legacy run created before per-run cost accounting: never attribute the
            # whole ai_usage total (or a cumulative misreport) to this single run.
            # Only surface a frozen value that was explicitly recorded.
            recorded = run.get("cost_rmb")
            return recorded if isinstance(recorded, (int, float)) and recorded > 0 else None
        if run.get("status") in {"completed", "failed", "stopped"} and run.get("cost_rmb") is not None:
            # Finished runs return their frozen cost so later ai_usage rows never leak in.
            return run["cost_rmb"]
        return round(max(0, self._charged_micros() - int(start)) / 1_000_000, 4)

    def _emit_event(self, run: dict, actor: str, kind: str, message: str, data: dict | None = None, db=None):
        event = dict(id=identifier("evt"), run_id=run["id"], seq=0, created_at=stamp(), actor=actor, kind=kind,
                     message=message, data=data or {})
        if db is None:
            with self.store.connect(write=True) as connection:
                self._insert_event(connection, event)
        else:
            self._insert_event(db, event)

    def _agent_event_sink(self, run: dict):
        """Structured sink for the retrieval agent's inner-loop events."""
        return lambda *, kind, message, data=None: self._emit_event(
            run, "retrieval_agent", kind, message, data)

    def _experience_retriever(self):
        """Recall confirmed rules for one case; unavailable stores simply return nothing."""
        def retrieve(case):
            try:
                case = case or {}
                baseline = case.get("baseline") or {}
                facts = case.get("facts") or []
                return recall_relevant_experiences(
                    self.store.path,
                    panda_name=str(case.get("panda_name") or ""),
                    studbook_id=case.get("studbook_id") or baseline.get("studbook_id"),
                    category=str((facts[0] or {}).get("category") or "") if facts else "",
                    conflict_type=str((case.get("python_hint") or {}).get("conflict") or ""),
                    query_text=" ".join(filter(None, [str(case.get("panda_name") or ""),
                                                      str(case.get("studbook_id") or "")])),
                    scope_hint="检索策略 · 检索 Agent",
                    limit=3,
                )
            except Exception:  # noqa: BLE001 - in-memory or older stores degrade gracefully
                return []
        return retrieve

    def _experience_recall_recorder(self):
        """Persist recall audit rows; never let the audit break a live run."""
        def record(payload):
            try:
                return record_experience_recalls(
                    self.store.path,
                    experience_ids=(payload or {}).get("experience_ids") or [],
                    run_id=(payload or {}).get("run_id"),
                    case_id=(payload or {}).get("case_id") or "",
                    actor="retrieval_agent",
                    matched_reason=(payload or {}).get("matched_reason") or "",
                    query_context=(payload or {}).get("query_context") or "",
                )
            except Exception:  # noqa: BLE001
                return 0
        return record

    @staticmethod
    def _insert_event(db, event: dict):
        row = db.execute("SELECT COALESCE(MAX(seq), 0) AS seq FROM research_run_events WHERE run_id=?",
                         (event["run_id"],)).fetchone()
        event["seq"] = int(row["seq"] or 0) + 1
        db.execute("INSERT INTO research_run_events VALUES (?, ?, ?, ?, ?)",
                   (event["id"], event["run_id"], event["seq"], event["created_at"], dump(event)))

    def cancel(self, run_id: str, actor: str) -> dict:
        with self.store.connect(write=True) as db:
            run = require_row(db.execute("SELECT data FROM research_runs WHERE id=?", (run_id,)).fetchone(),
                              "research_run_not_found")
            if run.get("status") in {"completed", "failed", "stopped", "stopping"}:
                run["cost_rmb"] = self._run_cost(run)
                return run
            self.update_run(db, run, status="stopping", cancel_requested=True)
            self._emit_event(run, "system", "cancel", f"{actor} 请求停止本次采集，正在保留已采集结果并收尾。", db=db)
        with _CANCEL_LOCK:
            _CANCEL_EVENTS.setdefault(run_id, Event()).set()
        run["cost_rmb"] = self._run_cost(run)
        return run

    def runs(self, limit: int) -> list[dict]:
        with self.store.connect() as db:
            rows = load_rows(db.execute("SELECT data FROM research_runs ORDER BY created_at DESC LIMIT ?", (limit,)))
        for run in rows:
            run["cost_rmb"] = self._run_cost(run)
            run["agent_trace"] = _with_run_trace_human(run.get("agent_trace"))
        return rows

    def run_detail(self, run_id: str) -> dict:
        with self.store.connect() as db:
            run = require_row(db.execute("SELECT data FROM research_runs WHERE id=?", (run_id,)).fetchone(), "research_run_not_found")
            run["pages"] = load_rows(db.execute("SELECT data FROM research_pages WHERE run_id=? ORDER BY ordinal", (run_id,)))
            run["facts"] = [fact for fact in load_rows(db.execute(
                "SELECT data FROM research_facts WHERE run_id=? ORDER BY ordinal", (run_id,)))
                if not fact.get("archived")]
            events = load_rows(db.execute(
                "SELECT data FROM research_run_events WHERE run_id=? ORDER BY seq DESC LIMIT 200", (run_id,)))
        run["events"] = list(reversed(events))
        run["cost_rmb"] = self._run_cost(run)
        run["agent_trace"] = _with_run_trace_human(run.get("agent_trace"))
        return run

    def retriage(self, run_id: str, *, force_reextract: bool = False, allow_web_search: bool = False) -> dict:
        with self.store.connect() as db:
            run = require_row(db.execute("SELECT data FROM research_runs WHERE id=?", (run_id,)).fetchone(),
                              "research_run_not_found")
            if run.get("status") == "running":
                raise StoreError(409, "research_run_in_progress")
            pages = []
            for row in db.execute("SELECT data, body_text FROM research_pages WHERE run_id=? ORDER BY ordinal", (run_id,)):
                page = json.loads(row["data"])
                page["_body_text"] = row["body_text"] or ""
                pages.append(page)
            cache: dict[str, list[dict]] = {}
            if not force_reextract:
                for page in pages:
                    digest = page.get("content_sha256")
                    if not digest:
                        continue
                    row = db.execute(
                        "SELECT extracted_facts FROM research_page_cache WHERE url_norm=? AND content_sha256=? "
                        "ORDER BY updated_at DESC LIMIT 1", (normalize_url(page["url"]), digest)).fetchone()
                    if row:
                        cache[page["id"]] = json.loads(row["extracted_facts"])
        before_counts = dict(run.get("counts") or {})
        sites = self.sites()
        target = dict(name=run.get("panda_name"), studbook_id=run.get("studbook_id")) \
            if run.get("panda_name") or run.get("studbook_id") else None
        target_key = f"{normalized_name(run.get('panda_name') or '')}|{normalized(run.get('studbook_id') or '')}"
        facts: list[dict] = []
        tokens = 0
        cached_pages = 0
        reextracted_pages = 0
        skipped_pages = 0
        page_texts: dict[str, str] = {}
        known_urls = {normalize_url(page["url"]) for page in pages}
        for page in pages:
            text = page.pop("_body_text", "")
            if text:
                page_texts[page["id"]] = text
            raw = cache.get(page["id"])
            site = self.watched_site(public_url(page["url"]), sites) if page.get("is_watched_site") else None
            if raw is None:
                if not text:
                    skipped_pages += 1
                    continue
                revision = self.ai.require_workload_ready()
                try:
                    raw, used = self.ai.extract_research_facts(
                        page_url=page["url"], source_name=page.get("site_name") or page["domain"],
                        page_title=page.get("title"), page_published_on=page.get("published_on"),
                        page_text=text, query=run.get("query"), target_panda=target, revision=revision,
                    )
                except StoreError:
                    skipped_pages += 1
                    continue
                tokens += used or 0
                reextracted_pages += 1
                if page.get("content_sha256"):
                    url_norm = normalize_url(page["url"])
                    cache_key = sha256(f"{url_norm}|{target_key}".encode()).hexdigest()
                    with self.store.connect(write=True) as db:
                        db.execute("INSERT OR REPLACE INTO research_page_cache VALUES (?, ?, ?, ?, ?, ?)",
                                   (cache_key, url_norm, page["content_sha256"], dump(raw), run_id, stamp()))
            else:
                cached_pages += 1
            facts.extend(extract_facts(raw, page, text, site))
        run["model_tokens"] = tokens
        groups = None
        agent_result = None
        if facts:
            with self.store.connect() as db:
                pandas = self.panda_rows(db)
            groups = classify_facts(facts, pandas, run, extraction_complete=True)
            cases = build_agent_cases(
                groups, pandas=pandas, run=run, web_allowed=allow_web_search,
                any_external=any(not fact["_is_watched"] for fact in facts), searched=set(),
            )
            if cases:
                pool = SupplementalPool(run.get("supplemental_pool_pages") or DEFAULT_SUPPLEMENTAL_POOL,
                                        status=run.get("pool_status"))

                def refresh_agent_case(ref, _pandas=pandas):
                    if not ref.get("case_id"):
                        return None
                    fresh_groups = classify_facts(facts, _pandas, run, extraction_complete=True)
                    fresh_cases = build_agent_cases(
                        fresh_groups, pandas=_pandas, run=run, web_allowed=False,
                        any_external=any(not fact["_is_watched"] for fact in facts), searched=set(),
                    )
                    match = next((item for item in fresh_cases if item["case_id"] == ref["case_id"]), None)
                    if not match:
                        return None
                    return {"facts": match["facts"], "candidate_baselines": match["candidate_baselines"],
                            "candidate_ids": match["candidate_ids"]}

                agent_result = self.agent_graph.run_cases(
                    cases, run=run, pandas=pandas, allow_web_search=allow_web_search,
                    retrieve=self._retriage_retrieve(run, facts, page_texts, known_urls, pool) if allow_web_search else None,
                    refresh=refresh_agent_case if allow_web_search else None,
                    page_texts=page_texts, pool=pool,
                    event_sink=self._agent_event_sink(run) if allow_web_search else None,
                    experience_retriever=self._experience_retriever(),
                    experience_recall_recorder=self._experience_recall_recorder(),
                    stop_strategy=run.get("stop_strategy") or "adaptive",
                )
                run["pool_status"] = pool.status()
                if allow_web_search:
                    groups = classify_facts(facts, pandas, run, extraction_complete=True)
                groups = apply_agent_groups(groups, agent_result, pandas)
                run["agent_trace"] = summarize_agent_result(agent_result)
                run["model_tokens"] = (run.get("model_tokens") or 0) + (agent_result.get("model_tokens") or 0)
                tokens = run["model_tokens"]
        agent_termination = (agent_result or {}).get("termination_reason")
        replay_termination = "ai_budget_exceeded" if agent_termination == "ai_budget_exceeded" else "retriage_replay"
        archived = {"facts": 0, "conflicts": 0, "queue": 0}
        with self.store.connect(write=True) as db:
            now_stamp = stamp()
            originals = load_rows(db.execute("SELECT data FROM research_facts WHERE run_id=?", (run_id,)))
            for original in originals:
                if original.get("archived"):
                    continue
                original.update(archived=True, archived_at=now_stamp, archived_reason="retriage_replay")
                db.execute("UPDATE research_facts SET data=? WHERE id=?", (dump(original), original["id"]))
                archived["facts"] += 1
            for conflict in load_rows(db.execute("SELECT data FROM research_conflicts WHERE run_id=?", (run_id,))):
                if conflict.get("status") == "archived":
                    continue
                conflict.update(status="archived", archived_at=now_stamp, archived_reason="retriage_replay")
                db.execute("UPDATE research_conflicts SET data=? WHERE id=?", (dump(conflict), conflict["id"]))
                archived["conflicts"] += 1
            for item in load_rows(db.execute("SELECT data FROM publish_queue WHERE run_id=?", (run_id,))):
                if item.get("status") != "pending":
                    continue
                item.update(status="archived", archived_at=now_stamp, archived_reason="retriage_replay")
                db.execute("UPDATE publish_queue SET data=? WHERE id=?", (dump(item), item["id"]))
                archived["queue"] += 1
            db.execute("DELETE FROM research_fact_fingerprints WHERE run_id=?", (run_id,))
            counts = COUNTS.copy()
            counts.update({key: before_counts.get(key, 0) for key in ("discovered", "fetched", "fetch_failed")})
            run.update(counts=counts, model_tokens=tokens, status="running", current_stage="triaging",
                       error=None, termination_reason=replay_termination, finished_at=None)
            self.update_run(db, run)
        self.triage(run, facts, None, termination=replay_termination, frontiers=[], groups=groups)
        detail = self.run_detail(run_id)
        return {
            "run": detail, "before_counts": before_counts, "after_counts": detail["counts"],
            "pages": len(pages), "cached_pages": cached_pages, "reextracted_pages": reextracted_pages,
            "skipped_pages": skipped_pages, "model_tokens": tokens, "archived": archived,
        }

    def _retriage_retrieve(self, run: dict, facts: list[dict], page_texts: dict[str, str],
                           known_urls: set[str], pool: SupplementalPool | None = None):
        used = 0

        def limit() -> int:
            if pool is not None and pool.call_room is not None:
                return max(0, pool.call_room)
            return MAX_SUPPLEMENTAL_PAGES

        def retrieve(queries: list[str], exclude_domains: list[str]) -> list[dict]:
            nonlocal used
            results: list[dict] = []
            cap = limit()
            if used >= cap:
                return results
            try:
                connection = self.search.connection()
                revision = self.ai.require_workload_ready()
            except StoreError as failure:
                if failure.detail == "ai_budget_exceeded":
                    raise
                return results
            sites = self.sites()
            target = dict(name=run.get("panda_name"), studbook_id=run.get("studbook_id")) \
                if run.get("panda_name") or run.get("studbook_id") else None
            target_key = f"{normalized_name(run.get('panda_name') or '')}|{normalized(run.get('studbook_id') or '')}"
            plan = ResearchPlan(run, None, connection, sites, [], [], revision)
            raw_by_content: dict = {}
            for query in [value.strip() for value in queries if isinstance(value, str) and value.strip()]:
                if used >= cap:
                    break
                if risk_flags(query):
                    continue
                candidates, failure = self.search_pages(plan, [query])
                if failure == "ai_budget_exceeded":
                    raise StoreError(409, "ai_budget_exceeded")
                for item in candidates:
                    if used >= cap:
                        break
                    # URL-level dedup only: unvisited pages on an already-seen domain stay eligible.
                    if normalize_url(str(item.url)) in known_urls:
                        continue
                    try:
                        document = self.web.page(str(item.url))
                        if not document.text:
                            continue
                    except (httpx.HTTPError, StoreError, ValueError):
                        continue
                    text = document.text
                    site = self.watched_site(document.url, sites)
                    page = dict(id=identifier("page"), url=str(document.url), domain=document.url.host,
                                title=document.title or item.title, discovery_method="agent_search",
                                is_watched_site=bool(site), site_name=site["name"] if site else None,
                                snippet=item.snippet, fetch_status="fetched", fetch_error=None,
                                published_on=document.published_on, content_excerpt=text[:1800],
                                content_sha256=sha256(text.encode()).hexdigest(), observed_on=now().date().isoformat())
                    try:
                        raw, _, page_tokens = self.extract_page(
                            plan, page, document, target, target_key, raw_by_content)
                    except StoreError as error:
                        if error.detail == "ai_budget_exceeded":
                            raise
                        raw = deterministic_facts_from_records(document.directory_records, page)[0]
                    else:
                        run["model_tokens"] = (run.get("model_tokens") or 0) + (page_tokens or 0)
                        if page.get("irrelevant_filtered"):
                            run_counts = run.setdefault("counts", {})
                            run_counts["irrelevant_skipped"] = int(run_counts.get("irrelevant_skipped") or 0) + 1
                    facts.extend(extract_facts(
                        raw, page, text, site, directory_records=document.directory_records,
                        listing_dates=document.listing_dates,
                    ))
                    known_urls.add(normalize_url(page["url"]))
                    used += 1
                    page_texts[page["id"]] = text
                    with self.store.connect(write=True) as db:
                        ordinal = db.execute(
                            "SELECT COALESCE(MAX(ordinal), 0) + 1 FROM research_pages WHERE run_id=?",
                            (run["id"],)).fetchone()[0]
                        db.execute("INSERT INTO research_pages VALUES (?, ?, ?, ?, ?)",
                                   (page["id"], run["id"], ordinal, dump(page), text))
                    results.append({
                        "page_id": page["id"], "url": page["url"], "title": page["title"],
                        "source_name": page.get("site_name") or page.get("domain"),
                        "published_on": page.get("published_on"), "observed_on": page.get("observed_on"),
                        "text": text,
                    })
            return results

        return retrieve

    _STATIC_EXTS = (".pdf", ".jpg", ".jpeg", ".png", ".gif", ".css", ".js", ".mp4", ".zip", ".svg", ".ico", ".webp", ".woff", ".woff2")
    _DISCOVERY_KEYWORDS = ("panda", "studbook", "zoo", "place", "news", "detail", "article", "大熊猫", "熊猫", "谱系", "动态", "公告", "新闻", "基地")


    @staticmethod
    def watched_site(url: httpx.URL, sites: list[dict]) -> dict | None:
        return next((site for site in sites if site["crawl_enabled"] and site_contains(site["base_url"], url)), None)

    @staticmethod
    def discovery_relevance(item: Discovery, query: str, panda_name: str, studbook_id: str) -> int:
        if not (query or panda_name or studbook_id):
            return 0
        text = normalized(f"{item.title} {item.snippet} {item.url}")
        score = 0
        if panda_name and normalized(panda_name) in text:
            score += 10
        if studbook_id and normalized(studbook_id) in text:
            score += 6
        terms = {normalized(term) for term in re.split(r"[\s，、；,;]+", query) if len(term) > 1}
        score += sum(1 for term in terms if term in text)
        return score

    def crawl_frontiers(self, plan: ResearchPlan) -> list[CrawlFrontier]:
        target = [plan.run[field] for field in ("query", "panda_id", "panda_name", "studbook_id")]
        sources = [(site, [site["base_url"]]) for site in plan.crawl_sites]
        if plan.direct:
            sources.insert(0, (None, [str(url) for url in plan.direct]))
        frontiers = []
        with self.store.connect() as db:
            for site, roots in sources:
                key = sha256(dump([target, site["id"] if site else None, roots]).encode()).hexdigest()
                row = db.execute("SELECT revision, data FROM crawl_watermarks WHERE scope=?", (key,)).fetchone()
                state = json.loads(row["data"]) if row else {}
                frontiers.append((CrawlFrontier(
                    key, site, deque(tuple(item) for item in state.get("pending", [])),
                    set(state.get("seen", [])), state.get("last_visit", ""), row["revision"] if row else 0,
                ), roots))
        resuming = any(frontier.pending for frontier, _ in frontiers)
        for frontier, roots in frontiers:
            if not resuming or not frontier.revision:
                for url in roots:
                    frontier.add(public_url(url), "")
        return [frontier for frontier, _ in frontiers]

    @staticmethod
    def checkpoint_crawl(db, frontiers: list[CrawlFrontier]):
        for frontier in frontiers:
            pending = [*frontier.pending, *frontier.retries]
            state = dump(dict(pending=pending, seen=sorted(frontier.seen) if pending else [],
                              last_visit=frontier.last_visit))
            db.execute("""
                INSERT INTO crawl_watermarks VALUES (?, 1, ?)
                ON CONFLICT(scope) DO UPDATE SET revision=crawl_watermarks.revision+1, data=excluded.data
                WHERE crawl_watermarks.revision=?
            """, (frontier.key, state, frontier.revision))

    def discovery_url(self, value: str, *, base: str = "") -> httpx.URL | None:
        try:
            url = public_url(urljoin(base, value))
        except (StoreError, ValueError):
            return None
        if len(str(url)) <= 2048 and not url.path.lower().endswith(self._STATIC_EXTS):
            return url
        return None

    def follow_links(self, plan: ResearchPlan, frontier: CrawlFrontier, document: WebPage):
        base = frontier.site["base_url"]
        base_path = httpx.URL(base).path.rstrip("/")
        if "." in base_path.rsplit("/", 1)[-1]:
            base_path = base_path.rsplit("/", 1)[0]
        records = {rec["detail_url"] for rec in document.directory_records if rec.get("detail_url")}
        frontier.seen.add(normalize_url(str(document.url)))
        links: dict[str, tuple[int, httpx.URL, str]] = {}
        query, name, studbook = (plan.run[key] or "" for key in ("query", "panda_name", "studbook_id"))
        for href, title in [*document.links, *((url, "") for url in sorted(records))]:
            url = self.discovery_url(href, base=str(document.url))
            if url is None or not site_contains(base, url):
                continue
            label = normalized(title)
            pagination = (
                any(key.lower() in {"page", "p", "pageindex", "pageno"} for key in url.params.keys())
                or bool(re.search(r"/(?:page|p)/\d+(?:/|$)", url.path, re.I))
                or label in {"下一页", "下页", "next", "next page", "suivant", "page suivante", "›", "»"}
            )
            relevance = self.discovery_relevance(Discovery(url, "watched_site", title), query, name, studbook)
            relative_path = url.path.removeprefix(base_path).lower()
            topical = sum(1 for word in self._DISCOVERY_KEYWORDS if word in label or word in relative_path)
            detail = str(url) in records
            if not (pagination or detail or topical or relevance or not (query or name or studbook)):
                continue
            score = 20 * relevance + 10 * detail + 5 * pagination + topical
            key = normalize_url(str(url))
            if key not in links or score > links[key][0]:
                links[key] = (score, url, title)
        for _, url, title in sorted(links.values(), key=lambda item: -item[0]):
            frontier.add(url, title)

    def search_pages(self, plan: ResearchPlan, queries: list[str]) -> tuple[list[Discovery], str | None]:
        found: dict[str, Discovery] = {}
        error = None
        successful = False
        try:
            connection = plan.connection or self.search.connection()
        except StoreError as failure:
            return [], failure.detail
        for query in dict.fromkeys(queries):
            try:
                hits = self.search.search(connection, query)
            except StoreError as failure:
                if failure.detail == "ai_budget_exceeded":
                    return [], failure.detail
                error = failure.detail
                continue
            successful = True
            for hit in hits:
                url = self.discovery_url(hit.url)
                if url is not None:
                    found.setdefault(normalize_url(str(url)), Discovery(
                        url, "search_hit", hit.title[:500], hit.snippet[:1500], self.watched_site(url, plan.sites),
                    ))
        candidates = sorted(found.values(), key=lambda item: (
            -self.discovery_relevance(item, plan.run["query"], plan.run["panda_name"] or "",
                                      plan.run["studbook_id"] or ""),
            _TRUST_RANK.get((item.site or {}).get("trust_tier"), 9),
            item.site is None,
            -item.site["priority"] if item.site else 0,
        ))
        return candidates, None if successful else error

    @staticmethod
    def fetch_error(error: Exception) -> str:
        if isinstance(error, StoreError):
            return error.detail
        if isinstance(error, httpx.TimeoutException):
            return "page_fetch_timeout"
        if isinstance(error, httpx.HTTPStatusError):
            return f"page_http_{error.response.status_code}"
        if isinstance(error, ValueError) and str(error) in {"response_too_large", "unsupported_content_type",
                                                           "unsupported_content_encoding", "page_body_empty"}:
            return str(error)
        return "page_fetch_failed"

    def execute(self, plan: ResearchPlan):
        run = plan.run
        cancel_event = Event()
        with _CANCEL_LOCK:
            _CANCEL_EVENTS[run["id"]] = cancel_event
        try:
            with self.store.connect() as db:
                stored = db.execute("SELECT data FROM research_runs WHERE id=?", (run["id"],)).fetchone()
            if stored:
                run.update(json.loads(stored["data"]))
            if run.get("cancel_requested") or cancel_event.is_set():
                self._emit_event(run, "system", "stopped", "开始前已收到停止请求，未抓取网页即结束并交回人工。")
                self.triage(run, [], None, termination="user_cancelled", frontiers=[], cancelled=True)
                return
            with self._crawl_lock if plan.inputs.mode != "keyword_search" else nullcontext():
                self.collect_and_triage(plan, cancel_event)
        except Exception as error:
            LOG.warning("Active research %s failed (%s)", run["id"], type(error).__name__)
            self.set_run(run, status="failed", current_stage="failed", error="research_failed",
                         termination_reason="research_failed", stop_reason="research_failed", finished_at=stamp())
            self._emit_event(run, "system", "failed", "采集运行异常结束，请查看运行记录后重试。")
        finally:
            with _CANCEL_LOCK:
                _CANCEL_EVENTS.pop(run["id"], None)

    def collect_and_triage(self, plan: ResearchPlan, cancel_event: Event | None = None):
        run = plan.run
        self.set_run(run, status="running", current_stage="fetching")
        self._emit_event(run, "system", "started", f"开始采集：{run['mode']}，目标「{run.get('query') or run.get('panda_name') or '官方来源'}」。")

        def cancelled():
            return bool(run.get("cancel_requested")) or bool(cancel_event and cancel_event.is_set())
        counts = run["counts"]
        frontiers = self.crawl_frontiers(plan) if plan.inputs.mode != "keyword_search" else []
        target = dict(name=run["panda_name"], studbook_id=run["studbook_id"]) if run["panda_name"] or run["studbook_id"] else None
        target_key = f"{normalized_name(run.get('panda_name') or '')}|{normalized(run.get('studbook_id') or '')}"
        facts = []
        attempted: set[str] = set()
        documents: dict[str, WebPage] = {}
        page_texts: dict[str, str] = {}
        raw_by_content: dict[tuple[str, str, str | None, bool], list[dict]] = {}
        ai_errors = 0
        new_content = False
        error = None
        discovery_error = None
        termination = None
        truncated = False
        searched: set[str] = set()
        pool = SupplementalPool(
            run.get("supplemental_pool_pages") or DEFAULT_SUPPLEMENTAL_POOL,
            status=run.get("pool_status"),
        )
        search_budget = AgentSearchBudget(
            per_case=MAX_RETRIEVAL_ATTEMPTS_PER_CASE * 4,
            total=MAX_RETRIEVAL_ATTEMPTS_PER_CASE * 4 * 8,
        )

        def collect(item: Discovery, frontier: CrawlFrontier | None = None):
            nonlocal ai_errors, new_content, error, termination
            if cancelled():
                termination = "user_cancelled"
                return None
            url = str(item.url)
            key = normalize_url(url)
            if key in attempted or key in documents:
                if (frontier and frontier.site and key in documents
                        and site_contains(frontier.site["base_url"], documents[key].url)):
                    self.follow_links(plan, frontier, documents[key])
                return
            if item.url.path.lower().endswith(self._STATIC_EXTS):
                return
            attempted.add(key)
            counts["discovered"] += 1
            page = dict(id=identifier("page"), url=url, domain=item.url.host, title=item.title,
                        discovery_method=item.method, is_watched_site=bool(item.site),
                        site_name=item.site["name"] if item.site else None, snippet=item.snippet,
                        fetch_status="failed", fetch_error=None, published_on=None, content_excerpt="",
                        content_sha256=None)
            text = None
            try:
                scope = (lambda destination: site_contains(frontier.site["base_url"], destination)) if frontier and frontier.site else None
                document = self.web.page(url, scope=scope)
                if frontier and frontier.site:
                    self.follow_links(plan, frontier, document)
                if not document.text:
                    raise ValueError("page_body_empty")
            except (httpx.HTTPError, StoreError, ValueError) as failure:
                page["fetch_error"] = self.fetch_error(failure)
                counts["fetch_failed"] += 1
                if frontier and (isinstance(failure, httpx.TransportError) or (
                    isinstance(failure, httpx.HTTPStatusError)
                    and (failure.response.status_code == 429 or failure.response.status_code >= 500)
                )):
                    frontier.retries.append((url, item.title))
            else:
                final_key = normalize_url(str(document.url))
                already_processed = final_key in documents
                documents[key] = documents[final_key] = replace(document, text="")
                site = self.watched_site(document.url, plan.sites)
                text = document.text
                page_texts[page["id"]] = text
                page.update(url=str(document.url), domain=document.url.host, title=document.title or item.title,
                            fetch_status="fetched", published_on=document.published_on, content_excerpt=text[:1800],
                            content_sha256=sha256(text.encode()).hexdigest(), is_watched_site=bool(site),
                            site_name=site["name"] if site else None, observed_on=now().date().isoformat())
                counts["fetched"] += 1
                if already_processed:
                    counts["dedupe_skipped"] += 1
                elif cancelled():
                    termination = "user_cancelled"
                else:
                    if run["current_stage"] != "extracting":
                        self.set_run(run, current_stage="extracting")
                    try:
                        raw, reused, tokens = self.extract_page(plan, page, document, target, target_key, raw_by_content)
                    except StoreError as failure:
                        page["extraction_error"] = failure.detail
                        if frontier:
                            frontier.retries.append((url, item.title))
                        if failure.detail == "ai_budget_exceeded":
                            termination = failure.detail
                        elif failure.detail == "ai_invalid_research_response":
                            ai_errors += 1
                            facts.extend(extract_facts(
                                deterministic_facts_from_records(document.directory_records, page)[0], page, text, site,
                                directory_records=document.directory_records, listing_dates=document.listing_dates,
                            ))
                        else:
                            error = failure.detail
                    else:
                        counts["dedupe_skipped"] += int(reused)
                        if page.get("irrelevant_filtered"):
                            counts["irrelevant_skipped"] = int(counts.get("irrelevant_skipped") or 0) + 1
                            self._emit_event(
                                run, "screener", "filtered_irrelevant",
                                f"跳过无关页面：{page['domain']}（未命中熊猫关键词，0 Token）",
                                {"page_id": page["id"]},
                            )
                        else:
                            new_content |= not reused
                            run["model_tokens"] += tokens or 0
                            facts.extend(extract_facts(raw, page, text, site, directory_records=document.directory_records,
                                                       listing_dates=document.listing_dates))
                            self._emit_event(
                                run, "screener", "extracted",
                                f"从 {page['domain']} 抽取 {len(raw)} 条事实" + ("（复用缓存）" if reused else "。"),
                                {"page_id": page["id"]},
                            )
            with self.store.connect(write=True) as db:
                db.execute("INSERT INTO research_pages VALUES (?, ?, ?, ?, ?)", (
                    page["id"], run["id"], counts["discovered"], dump(page), text,
                ))
                self.update_run(db, run)
            if page["fetch_status"] == "fetched":
                self._emit_event(run, "crawler", "page_fetched",
                                 f"抓取成功：{page['domain']}「{(page.get('title') or '')[:32]}」",
                                 {"page_id": page["id"], "url": page["url"]})
            else:
                self._emit_event(run, "crawler", "page_failed",
                                 f"抓取失败：{page['domain']}（{page.get('fetch_error') or '未知原因'}）",
                                 {"page_id": page["id"], "url": page["url"]})
            if text:
                return {
                    "page_id": page["id"], "url": page["url"], "title": page["title"],
                    "source_name": page.get("site_name") or page.get("domain"),
                    "published_on": page.get("published_on"), "observed_on": page.get("observed_on"),
                    "text": text,
                }
            return None

        initial_reserve = (
            min(pool.total, plan.inputs.max_pages // 3)
            if (plan.inputs.mode == "keyword_search" and plan.inputs.max_pages >= 8 and pool.total > 0)
            else 0
        )

        def available():
            return not (termination or error or cancelled()) and counts["discovered"] < plan.inputs.max_pages

        def initial_available():
            return (not (termination or error or cancelled())
                    and counts["discovered"] < max(1, plan.inputs.max_pages - initial_reserve))

        def collect_search(queries: list[str], *, exclude_domain: str | None = None,
                           budget_check=None):
            nonlocal discovery_error, termination, truncated
            if cancelled():
                termination = "user_cancelled"
                return
            queries = [query for query in queries if query not in searched]
            if not queries:
                return
            searched.update(queries)
            candidates, failure = self.search_pages(plan, queries)
            if failure == "ai_budget_exceeded":
                termination = failure
                return
            discovery_error = discovery_error or failure
            self._emit_event(run, "crawler", "search",
                             f"搜索「{queries[0]}」得到 {len(candidates)} 个候选页面。",
                             {"queries": queries, "candidates": len(candidates)})
            can_continue = budget_check or available
            for item in candidates:
                if normalize_url(str(item.url)) in attempted:
                    continue
                if exclude_domain and domain_family(item.url.host) == exclude_domain:
                    continue
                if not can_continue():
                    if not available():
                        truncated = True
                    break
                collect(item)

        def retrieve_for_agent(queries: list[str], exclude_domains: list[str]):
            nonlocal termination, discovery_error, truncated
            results: list[dict] = []
            limit = pool.call_room if pool.call_room is not None else MAX_SUPPLEMENTAL_PAGES
            wanted = [query.strip() for query in queries if isinstance(query, str) and query.strip()]
            search_budget.begin_case(pool.current_case)
            for query in dict.fromkeys(wanted):
                if not available() or cancelled():
                    break
                if query in searched or risk_flags(query):
                    continue
                if not search_budget.consume():
                    break
                searched.add(query)
                candidates, failure = self.search_pages(plan, [query])
                if failure == "ai_budget_exceeded":
                    termination = failure
                    break
                discovery_error = discovery_error or failure
                before = len(results)
                for item in candidates:
                    if len(results) >= limit:
                        break
                    if not available():
                        truncated = True
                        break
                    if normalize_url(str(item.url)) in attempted:
                        continue
                    collected = collect(item)
                    if collected:
                        results.append(collected)
                if len(results) > before:
                    self._emit_event(run, "retrieval_agent", "supplemented",
                                     f"检索 Agent 补充搜索「{query}」，新增 {len(results) - before} 篇原文。",
                                     {"query": query})
                if len(results) >= limit:
                    break
            return results

        if plan.inputs.mode == "keyword_search":
            for url in plan.direct:
                if not initial_available():
                    if not available():
                        truncated = True
                    break
                collect(Discovery(url, "direct_url", site=self.watched_site(url, plan.sites)))
            if initial_available():
                query = run["query"]
                collect_search(
                    [*(f"{query} site:{site['domain']}" for site in plan.crawl_sites[:3]), query],
                    budget_check=initial_available,
                )
        else:
            while available() and (active := [frontier for frontier in frontiers if frontier.pending]):
                frontier = min(active, key=lambda work: work.last_visit)
                url, title = frontier.pending.popleft()
                frontier.last_visit = stamp()
                parsed = public_url(url)
                method = "watched_site" if frontier.site else "direct_url"
                collect(Discovery(parsed, method, title, site=frontier.site or self.watched_site(parsed, plan.sites)),
                        frontier)
            if plan.inputs.mode == "hybrid" and run["query"] and available():
                collect_search([run["query"]])

        groups = None
        agent_result = None
        if facts:
            with self.store.connect() as db:
                pandas = self.panda_rows(db)
            groups = classify_facts(facts, pandas, run, extraction_complete=error is None)
            if error is None and termination != "ai_budget_exceeded" and not cancelled():
                # Page quota exhaustion must not skip deep review of already-fetched facts;
                # it only disables new external retrieval.
                web_allowed = available()
                cases = build_agent_cases(
                    groups, pandas=pandas, run=run, web_allowed=web_allowed,
                    any_external=any(not fact["_is_watched"] for fact in facts), searched=searched,
                )
                if cases:
                    # Fair per-case room: scale the run-level safety ceiling to the
                    # number of complex cases so early cases can't starve later ones.
                    search_budget.total = max(search_budget.total, search_budget.per_case * max(1, len(cases)))
                    self._emit_event(run, "supervisor", "dispatch",
                                     f"主控 Agent 接手 {len(cases)} 个复杂案例，分派检索与复核。",
                                     {"cases": len(cases)})

                    def refresh_agent_case(ref, _pandas=pandas):
                        if not ref.get("case_id"):
                            return None
                        fresh_groups = classify_facts(facts, _pandas, run, extraction_complete=error is None)
                        fresh_cases = build_agent_cases(
                            fresh_groups, pandas=_pandas, run=run, web_allowed=False,
                            any_external=any(not fact["_is_watched"] for fact in facts), searched=searched,
                        )
                        match = next((item for item in fresh_cases if item["case_id"] == ref["case_id"]), None)
                        if not match:
                            return None
                        return {"facts": match["facts"], "candidate_baselines": match["candidate_baselines"],
                                "candidate_ids": match["candidate_ids"]}

                    agent_result = self.agent_graph.run_cases(
                        cases, run=run, pandas=pandas, allow_web_search=web_allowed,
                        retrieve=retrieve_for_agent if web_allowed else None,
                        refresh=refresh_agent_case if web_allowed else None,
                        page_texts=page_texts, web_budget=available, pool=pool,
                        cancel_check=cancelled,
                        event_sink=self._agent_event_sink(run) if web_allowed else None,
                        experience_retriever=self._experience_retriever(),
                        experience_recall_recorder=self._experience_recall_recorder(),
                        stop_strategy=run.get("stop_strategy") or "adaptive",
                    )
                    run["pool_status"] = pool.status()
                    run["model_tokens"] += agent_result.get("model_tokens") or 0
                    if web_allowed:
                        # Retrieval may append supplemental facts; reclassify before applying agent outcomes.
                        groups = classify_facts(facts, pandas, run, extraction_complete=error is None)
                    groups = apply_agent_groups(groups, agent_result, pandas)
                    run["agent_trace"] = summarize_agent_result(agent_result)
                    self._emit_event(run, "review_agent", "reviewed",
                                     f"审核 Agent 完成 {len(cases)} 个案例复核，结论交人工确认。",
                                     {"cases": len(cases)})
        run["pool_status"] = pool.status()

        if cancelled():
            termination = "user_cancelled"
        if termination is None:
            if not counts["fetched"]:
                error = error or discovery_error or ("no_pages_fetched" if attempted else None)
            if not error and ai_errors and not facts and ai_errors == counts["fetched"]:
                error = "ai_invalid_research_response"
            if error:
                termination = error
            elif truncated or any(frontier.pending for frontier in frontiers):
                termination = "max_pages_reached"
            elif any(frontier.retries for frontier in frontiers):
                termination = "retry_pending"
            else:
                termination = "traversal_complete" if new_content else "no_new_content"
        self.set_run(run, current_stage="triaging")
        self._emit_event(run, "system", "triaging", "抓取阶段结束，开始汇总事实并交人工核对。")
        self.triage(run, facts, error, termination=termination, frontiers=frontiers, groups=groups,
                    cancelled=cancelled())

    def extract_page(self, plan, page, document, target, target_key, raw_by_content):
        minimal = _is_minimal_directory(document)
        if not minimal and not _is_panda_relevant(page, document, target):
            page["irrelevant_filtered"] = True
            return [], False, 0

        url_norm = normalize_url(page["url"])
        kind = "|navigation" if document.navigation_only else ""
        cache_key = sha256(f"{url_norm}|{target_key}{kind}".encode()).hexdigest()
        digest = page["content_sha256"]
        with self.store.connect() as db:
            # Older pruning runs wrote empty entries for pages they never sent to the model.
            row = db.execute(
                """SELECT extracted_facts FROM research_page_cache AS cache
                   WHERE cache_key = ? AND content_sha256 = ? AND (
                       extracted_facts != '[]' OR NOT EXISTS (
                           SELECT 1 FROM research_pages AS prior
                           WHERE prior.run_id = cache.last_run_id
                             AND json_extract(prior.data, '$.url') = ?
                             AND json_extract(prior.data, '$.irrelevant_filtered') = 1
                       )
                   )""",
                (cache_key, digest, page["url"]),
            ).fetchone()
        signature = (digest, page["title"], page["published_on"], document.navigation_only)
        if row:
            raw = json.loads(row["extracted_facts"])
            raw_by_content[signature] = raw
            return raw, True, 0
        tokens = 0
        reused = signature in raw_by_content
        if reused:
            raw = raw_by_content[signature]
        else:
            raw, _needs_ai = deterministic_facts_from_records(document.directory_records, page)
            # Only pure minimal directory/listing pages skip AI extraction; any page with
            # substantive narrative is read by the model even when structured rows already
            # produced deterministic facts. Extracted facts are deduped against them.
            if not minimal:
                extracted, tokens = self.ai.extract_research_facts(
                    page_url=page["url"], source_name=page["site_name"] or page["domain"], page_title=page["title"],
                    page_published_on=page["published_on"], page_text=document.text, query=plan.run["query"],
                    target_panda=target, revision=plan.ai_revision,
                )
                raw = _dedupe_facts([*raw, *extracted])
            raw_by_content[signature] = raw
        with self.store.connect(write=True) as db:
            db.execute("INSERT OR REPLACE INTO research_page_cache VALUES (?, ?, ?, ?, ?, ?)",
                       (cache_key, url_norm, digest, dump(raw), plan.run["id"], stamp()))
        return raw, reused, tokens

    def triage(self, run: dict, facts: list[dict], error: str | None, *, termination: str,
               frontiers: list[CrawlFrontier], groups: list | None = None, cancelled: bool = False):
        with self.store.connect(write=True) as db:
            if groups is None:
                groups = classify_facts(facts, self.panda_rows(db), run, extraction_complete=not error)
            # Process non-conflict groups first so auto-applied updates refresh baseline versions before conflicts.
            ordered_groups = sorted(groups, key=lambda g: g[2] is not None)
            latest_baselines: dict[str, dict] = {}
            ordinal = 0
            for baseline, candidates, conflict_type in ordered_groups:
                if baseline and baseline["id"] in latest_baselines:
                    baseline = latest_baselines[baseline["id"]]
                conflict = self.new_conflict(run, baseline, candidates, conflict_type) if conflict_type else None
                if conflict:
                    agent_meta = next((fact.get("agent_trace") for fact in candidates if fact.get("agent_trace")), None)
                    if agent_meta:
                        conflict["agent_trace"] = agent_meta
                        if agent_meta.get("analysis_reason"):
                            conflict["analysis_reason"] = agent_meta["analysis_reason"]
                    db.execute("INSERT INTO research_conflicts VALUES (?, ?, ?, ?)", (
                        conflict["id"], run["id"], conflict["created_at"], dump(conflict),
                    ))
                    run["counts"]["conflicts"] += 1
                queues = {}
                ordered = sorted(candidates, key=lambda fact: (fact["evidence_tier"], not fact["_is_watched"]))
                for fact in ordered:
                    queue = None
                    queue_baseline = None
                    outcome = fact["triage_outcome"]
                    if outcome == "publish_queued" and baseline and not fact["redline_flags"]:
                        aliases = discovered_aliases(fact, baseline)
                        if aliases:
                            updated, added = self.apply_alias_update(
                                db, baseline, aliases, fact,
                                actor_type="system", actor_id="system/active_research",
                                trigger_run_id=run["id"],
                            )
                            baseline = updated
                            latest_baselines[updated["id"]] = updated
                            if added:
                                fact["triage_outcome"] = outcome = "unchanged"
                                fact["triage_reason"] = "alias_discovered"
                        if (outcome == "publish_queued" and fact["category"] == "identity"
                                and normalized_name(fact["panda_name"]) != normalized_name(baseline["name"])):
                            fact["triage_outcome"] = outcome = "unchanged"
                            fact["triage_reason"] = "alias_matches_baseline"
                    if outcome == "publish_queued":
                        fp = fact_fingerprint(fact)
                        if db.execute("SELECT 1 FROM research_fact_fingerprints WHERE fingerprint=? AND run_id<>?",
                                      (fp, run["id"])).fetchone():
                            fact["triage_outcome"] = outcome = "unchanged"
                            fact["triage_reason"] = "already_matches_baseline"
                            run["counts"]["dedupe_skipped"] += 1
                        else:
                            claim = (normalized_value(fact["category"], fact["_value"]) if fact["_value"]
                                     else normalized(fact["fact_statement"]))
                            queue_id = queues.get(claim)
                            if queue_id is None:
                                queue_baseline = baseline
                                # 1. 自动更新业务库
                                panda = self.apply_panda_fact(
                                    db, queue_baseline, fact,
                                    actor_type="system", actor_id="system/active_research",
                                    action="auto_applied", trigger_run_id=run["id"],
                                    reason="主动采集无冲突自动更新",
                                )
                                db.execute("INSERT OR IGNORE INTO research_fact_fingerprints VALUES (?, ?, ?, ?)",
                                           (fp, run["id"], panda["id"], stamp()))
                                # 2. 再入待发布队列
                                queue = self.new_queue(run, queue_baseline, fact, "auto_no_conflict")
                                queue.update(
                                    panda_id=panda["id"], panda_name=panda["name"], studbook_id=panda["studbook_id"],
                                    business_applied=True, business_version=panda["version"],
                                )
                                queue_id = queues[claim] = queue["id"]
                                run["counts"]["publish_queued"] += 1
                                run["counts"]["auto_updated"] += 1
                                baseline = panda
                                latest_baselines[panda["id"]] = panda
                            fact["publish_queue_id"] = queue_id
                    if outcome in {"unchanged", "needs_verification"}:
                        run["counts"][outcome] += 1
                    elif outcome == "new_panda_candidate":
                        run["counts"]["new_panda_candidates"] += 1
                    if outcome == "conflict_review":
                        fact["conflict_id"] = conflict["id"]
                    ordinal += 1
                    db.execute("INSERT INTO research_facts VALUES (?, ?, ?, ?, ?)", (
                        fact["id"], run["id"], fact["page_id"], ordinal,
                        dump({key: val for key, val in fact.items() if not key.startswith("_")}),
                    ))
                    if queue:
                        self.insert_queue(db, queue, fact, queue_baseline)
            run["counts"]["facts_extracted"] = ordinal
            if cancelled:
                status, reason = "stopped", "user_cancelled"
            else:
                status, reason = ("failed" if error else "completed"), termination
            if not error or not facts:
                self.checkpoint_crawl(db, frontiers)
            usage_row = db.execute("SELECT COALESCE(SUM(charged), 0) AS micros FROM ai_usage").fetchone()
            start_micros = run.get("cost_micros_start")
            if start_micros is None:
                # Legacy run without a start counter: freeze an unknown cost instead of
                # misreporting the entire ai_usage total as this run's spend.
                cost = None
            else:
                cost = round(max(0, int(usage_row["micros"] or 0) - int(start_micros)) / 1_000_000, 4)
            run["cost_rmb"] = cost
            self.update_run(db, run, status=status, current_stage=status, error=None if cancelled else error,
                            termination_reason=reason, stop_reason=reason,
                            cancel_requested=True if cancelled else bool(run.get("cancel_requested")),
                            cost_rmb=cost, finished_at=stamp())
            cost_phrase = "费用未能单独核算。" if cost is None else f"本次费用约 ¥{cost:.2f}。"
            if cancelled:
                message = (f"已按请求停止采集，保留 {run['counts']['fetched']} 篇原文、"
                           f"{run['counts']['facts_extracted']} 条事实，{cost_phrase}")
            elif error:
                message = f"采集结束但未完成（{error}），已保留已读取的原文和事实。"
            else:
                message = (f"采集完成：读取 {run['counts']['fetched']} 篇原文，"
                           f"抽取 {run['counts']['facts_extracted']} 条事实，{cost_phrase}")
            self._emit_event(run, "system", "stopped" if cancelled else status, message,
                             {"counts": dict(run["counts"]), "cost_rmb": cost}, db=db)

    @staticmethod
    def new_conflict(run: dict, baseline: dict | None, candidates: list[dict], conflict_type: str) -> dict:
        options = [fact for fact in candidates if fact["triage_outcome"] == "conflict_review"]
        first = options[0]
        conflict_id = identifier("conf")
        for fact in options:
            fact["conflict_id"] = conflict_id
        match = next((fact.get("_identity") for fact in options if fact.get("_identity")), None)
        candidate_baselines = []
        seen: set[str] = set()
        if match:
            for panda in match.candidates:
                if panda["id"] in seen:
                    continue
                seen.add(panda["id"])
                candidate_baselines.append({
                    "id": panda["id"], "name": panda.get("name"), "studbook_id": panda.get("studbook_id"),
                    "gender": panda.get("gender"), "birth_date": panda.get("birth_date"),
                    "death_date": panda.get("die_time"),
                    "current_location": panda.get("current_location"), "summary": panda.get("summary"),
                })
        comparison_baseline = baseline
        if comparison_baseline is None and len(candidate_baselines) == 1 and match:
            comparison_baseline = match.candidates[0]
        field = {"location": "current_location", "gender": "gender", "birth": "birth_date", "identity": "studbook_id"}.get(first["category"])
        baseline_summary = "暂无记录"
        if baseline:
            baseline_summary = baseline.get(field) or baseline.get("summary") or baseline["name"]
        elif candidate_baselines:
            summary = "；".join(
                f"{item['name']}（谱系号{item['studbook_id'] or '未知'}）" for item in candidate_baselines[:6])
            baseline_summary = f"底库存在 {len(candidate_baselines)} 条候选记录：{summary}"
        field_comparisons = consolidate_field_comparisons(
            [field_comparison(fact, comparison_baseline) for fact in options])
        timeline_events = [timeline_event(fact) for fact in options if fact["category"] in {"event", "kinship", "other"}]
        if conflict_type == "identity_mismatch" and match:
            analysis_reason = identity_reason(match, first)
        elif conflict_type == "multi_source_competing":
            statements = list(dict.fromkeys(fact["_value"] or fact["fact_statement"] for fact in options))
            analysis_reason = f"多个来源对同一字段给出不同说法：{'；'.join(statements[:6])}。需人工比较原文后裁决。"
        elif conflict_type == "baseline_conflict":
            labels = {"current_location": "现居地", "gender": "性别", "birth_date": "出生日期", "studbook_id": "谱系号"}
            label = labels.get(field or "", "事实描述")
            analysis_reason = f"网页信息的{label}与底库记录不一致，请对照原文与底库确认后裁决。"
        elif conflict_type == "redline_mandatory_review":
            flags = sorted({flag for fact in options for flag in fact["redline_flags"]})
            analysis_reason = f"命中需人工复核的敏感标记：{'、'.join(flags) or '红线规则'}，不得自动发布。"
        else:
            analysis_reason = "该候选修订需人工审核后决定是否并入底库。"
        competing_evidences = [dict(fact_id=fact["id"], statement=fact["fact_statement"],
                                    verbatim_quote=fact["verbatim_quote"], source_name=fact["source_name"],
                                    source_url=fact["source_url"], published_on=fact.get("published_on"),
                                    published_at=fact.get("published_at") or fact.get("published_on"),
                                    observed_on=fact.get("observed_on"),
                                    event_time=fact.get("event_time"), valid_from=fact.get("valid_from"),
                                    evidence_tier=fact["evidence_tier"], trust_tier=fact.get("_trust_tier"),
                                    is_watched_site=fact["_is_watched"]) for fact in options]
        competing_evidences = ordered_evidences(competing_evidences)
        conflict = dict(
            id=conflict_id, run_id=run["id"], panda_id=baseline["id"] if baseline else None,
            panda_name=baseline["name"] if baseline else first["panda_name"],
            studbook_id=baseline["studbook_id"] if baseline else first["studbook_id"], category=first["category"],
            conflict_type=conflict_type, redline_flags=sorted({flag for fact in options for flag in fact["redline_flags"]}),
            baseline_summary=baseline_summary, analysis_reason=analysis_reason,
            candidate_baselines=candidate_baselines, field_comparisons=field_comparisons,
            timeline_events=timeline_events,
            competing_evidences=competing_evidences,
            status="pending", resolution_action=None, chosen_statement=None, chosen_panda_id=None,
            rationale=None, resolved_by=None, resolved_at=None, created_at=stamp(),
            _baseline_version=baseline["version"] if baseline else None,
        )
        conflict.update(review_guidance(
            conflict_type=conflict_type, category=conflict["category"], panda_id=conflict["panda_id"],
            panda_name=conflict["panda_name"], candidate_baselines=candidate_baselines,
            evidences=competing_evidences, analysis_reason=analysis_reason,
        ))
        return conflict

    @staticmethod
    def new_queue(run: dict, baseline: dict | None, fact: dict, origin: str) -> dict:
        published_at = fact.get("published_at") or fact.get("published_on")
        pre_value = _baseline_field_value(
            {"category": fact["category"], "structured_fields": fact.get("structured_fields") or {}},
            baseline,
        )
        return dict(
            id=identifier("pub"), run_id=run["id"], panda_id=baseline["id"] if baseline else None,
            panda_name=baseline["name"] if baseline else fact["panda_name"],
            studbook_id=baseline["studbook_id"] if baseline else fact["studbook_id"], category=fact["category"],
            before_summary=(baseline["summary"] or "暂无记录") if baseline else "暂无记录",
            baseline_version=baseline.get("version") if baseline else None,
            baseline_field_value=pre_value,
            change_reason=_publish_change_reason({"category": fact["category"]}, pre_value),
            after_summary=fact["fact_statement"], structured_fields=fact["structured_fields"],
            evidence_tier=fact["evidence_tier"], source_name=fact["source_name"], source_url=fact["source_url"],
            verbatim_quote=fact["verbatim_quote"], published_on=published_at, published_at=published_at,
            observed_on=fact.get("observed_on"),
            event_time=fact.get("event_time"), valid_from=fact.get("valid_from"),
            business_applied=False, business_version=None,
            origin=origin, status="pending",
            reviewed_by=None, review_note=None, reviewed_at=None, created_at=stamp(),
        )

    @staticmethod
    def insert_queue(db, item: dict, fact: dict, baseline: dict | None):
        db.execute("INSERT INTO publish_queue VALUES (?, ?, ?, ?, ?, ?)", (
            item["id"], item["run_id"], fact["id"], item["created_at"], baseline["version"] if baseline else None, dump(item),
        ))

    def conflicts(self, status: str | None) -> list[dict]:
        with self.store.connect() as db:
            rows = load_rows(db.execute("SELECT data FROM research_conflicts ORDER BY created_at DESC"))
        for row in rows:
            row.pop("_baseline_version", None)
        return [row for row in rows if row.get("status") != "archived"
                and (status is None or row["status"] == status)]

    def review_cards(self, status: str | None) -> list[dict]:
        default_reasons = {
            "identity_mismatch": "网页涉及同名或同谱系号个体，身份线索存在歧义，请人工确认对应个体。",
            "baseline_conflict": "网页信息与底库记录不一致，请对照原文与底库确认。",
            "multi_source_competing": "多个来源对同一字段给出不同说法，请人工裁决。",
            "redline_mandatory_review": "命中需人工复核的敏感标记，不得自动发布。",
        }
        cards = []
        rows = self.conflicts(status)
        candidate_ids = {
            item.get("id")
            for row in rows
            for item in (row.get("candidate_baselines") or [])
            if item.get("id")
        } | {row.get("panda_id") for row in rows if row.get("panda_id")}
        panda_by_id: dict[str, dict] = {}
        if candidate_ids:
            ids = list(candidate_ids)
            with self.store.connect() as db:
                for start in range(0, len(ids), 800):
                    chunk = ids[start:start + 800]
                    marks = ",".join("?" * len(chunk))
                    for panda_id, data in db.execute(
                        f"SELECT id, data FROM research_pandas WHERE id IN ({marks})", chunk
                    ):
                        panda_by_id[panda_id] = json.loads(data)
        timeline_fact_ids = {
            event.get("fact_id")
            for row in rows
            for event in (row.get("timeline_events") or [])
            if event.get("fact_id")
        }
        fact_by_id: dict[str, dict] = {}
        if timeline_fact_ids:
            ids = list(timeline_fact_ids)
            with self.store.connect() as db:
                for start in range(0, len(ids), 800):
                    chunk = ids[start:start + 800]
                    marks = ",".join("?" * len(chunk))
                    for fact_id, data in db.execute(
                        f"SELECT id, data FROM research_facts WHERE id IN ({marks})", chunk
                    ):
                        fact_by_id[fact_id] = json.loads(data)
        photo_urls = photo_urls_by_legacy()
        for row in rows:
            stored_evidences = ordered_evidences(row.get("competing_evidences") or [])
            comparisons = row.get("field_comparisons") or []
            if not comparisons:
                comparisons = [{
                    "field_key": row.get("category") or "fact_statement",
                    "field_label": {"location": "现居地", "gender": "性别", "birth": "出生日期",
                                    "identity": "谱系号", "event": "事件", "kinship": "亲属关系"}.get(
                                        row.get("category") or "", "事实描述"),
                    "baseline_value": None,
                    "candidate_value": evidence.get("statement"),
                    "fact_id": evidence.get("fact_id"),
                    "evidence": {
                        "verbatim_quote": evidence.get("verbatim_quote"),
                        "source_url": evidence.get("source_url"),
                        "source_name": evidence.get("source_name"),
                        "published_on": evidence.get("published_on") or evidence.get("observed_on"),
                    },
                    "status": "conflict",
                    "conflict_id": row.get("id"),
                } for evidence in stored_evidences]
            analysis_reason = row.get("analysis_reason") or default_reasons.get(
                row.get("conflict_type"), "该候选修订需人工审核。")
            evidences = stored_evidences
            baselines = [dict(item) for item in row.get("candidate_baselines") or []]
            for candidate in baselines:
                panda = panda_by_id.get(candidate.get("id")) or {}
                if not candidate.get("death_date"):
                    candidate["death_date"] = panda.get("die_time")
                for key in ("name", "studbook_id", "gender", "birth_date", "current_location"):
                    if not candidate.get(key):
                        candidate[key] = panda.get(key)
            guidance = review_guidance(
                conflict_type=row.get("conflict_type"), category=row.get("category"),
                panda_id=row.get("panda_id"), panda_name=row.get("panda_name"),
                candidate_baselines=baselines, evidences=evidences, analysis_reason=analysis_reason,
            )
            timeline_events = []
            for stored_event in row.get("timeline_events") or []:
                event = dict(stored_event)
                fact = fact_by_id.get(event.get("fact_id") or "") or {}
                has_event_time = bool(fact.get("event_time") or fact.get("valid_from"))
                if not event.get("date_kind"):
                    event["date_kind"] = "event" if has_event_time else "collected"
                if fact:
                    event["event_time"] = (
                        fact.get("event_time") or fact.get("valid_from")
                        or fact.get("published_on") or fact.get("observed_on")
                        or event.get("event_time")
                    )
                timeline_events.append(event)
            cards.append({
                "id": row.get("id"), "run_id": row.get("run_id"), "panda_id": row.get("panda_id"),
                "panda_name": row.get("panda_name"), "studbook_id": row.get("studbook_id"),
                "panda_death_date": (panda_by_id.get(row.get("panda_id") or "") or {}).get("die_time"),
                "panda_photo_url": photo_urls.get(
                    str((panda_by_id.get(row.get("panda_id") or "") or {}).get("legacy_panda_id") or "")
                ),
                "category": row.get("category"), "conflict_type": row.get("conflict_type"),
                "status": row.get("status"),
                "analysis_reason": analysis_reason,
                "baseline_summary": row.get("baseline_summary") or "暂无记录",
                "candidate_baselines": baselines,
                "field_comparisons": comparisons,
                "timeline_events": timeline_events,
                "competing_evidences": evidences,
                "redline_flags": row.get("redline_flags") or [],
                "agent_trace": row.get("agent_trace"),
                "state_mode": guidance["state_mode"],
                "review_brief": guidance["review_brief"],
                "shortlisted_candidates": guidance["shortlisted_candidates"],
                "excluded_candidates": guidance["excluded_candidates"],
                "resolution_action": row.get("resolution_action"),
                "chosen_statement": row.get("chosen_statement"),
                "chosen_panda_id": row.get("chosen_panda_id"),
                "rationale": row.get("rationale"),
                "resolved_by": row.get("resolved_by"),
                "resolved_at": row.get("resolved_at"),
                "created_at": row.get("created_at"),
                "rechecked_at": row.get("rechecked_at"),
            })
        run_ids = {card["run_id"] for card in cards if card.get("run_id")}
        if run_ids:
            with self.store.connect() as db:
                run_by_id = {}
                for run_id in run_ids:
                    found = db.execute("SELECT data FROM research_runs WHERE id=?", (run_id,)).fetchone()
                    if found is not None:
                        run_by_id[run_id] = json.loads(found[0]) or {}
            for card in cards:
                run = run_by_id.get(card.get("run_id")) or {}
                card["pool_status"] = run.get("pool_status")
                case = _match_agent_trace_case(
                    run.get("agent_trace"), card.get("agent_trace"), card.get("panda_name"))
                merged = _merge_agent_trace(card.get("agent_trace"), case)
                card["agent_trace"] = _with_agent_trace_human(
                    merged, card.get("candidate_baselines"),
                    len(card.get("competing_evidences") or []),
                )
        return cards

    def apply_panda_fact(
        self, db, baseline: dict | None, fact: dict, *,
        actor_type: str = "system", actor_id: str = "system/active_research",
        action: str = "auto_applied", trigger_run_id: str | None = None, reason: str = "",
        rationale_origin: str | None = None,
    ) -> dict:
        sensitive = {"sensitive_identity_pii", "sensitive_precise_location"}
        if sensitive.intersection(fact["redline_flags"]) or risk_flags(fact["fact_statement"]):
            raise StoreError(422, "research_sensitive_candidate_forbidden")
        fields = publication_fields(fact)
        date_now = stamp()
        if baseline:
            panda = baseline.copy()
            panda.setdefault("events", [])
            panda.setdefault("state_valid_from", {})
            panda.setdefault("location_history", [])
            panda.setdefault("base_summary", "" if panda.get("events") else (panda.get("summary") or ""))
            if not db.execute("SELECT 1 FROM research_panda_versions WHERE id=? AND version=?",
                              (baseline["id"], baseline["version"])).fetchone():
                self.record_version(
                    db, panda, base_version=None, actor_type="seed", actor_id="system/seed",
                    action="seed", changed_fields=[], reason="基线版本初始化快照",
                )
        else:
            panda = dict(
                id=identifier("panda"), name=fact["panda_name"], version=0,
                studbook_id=None, aliases=[], gender=None, current_location=None,
                birth_date=None, summary="", base_summary="", events=[],
                state_valid_from={}, location_history=[], legacy_panda_id=None,
                source_snapshot=None, is_auto_updated_recently=False,
                last_source_url=None, created_at=date_now, updated_at=date_now,
            )
        changed_fields: list[str] = []
        if not baseline and fact["studbook_id"] and supports_studbook(fact["studbook_id"], quote_text(fact["verbatim_quote"])):
            panda["studbook_id"] = fact["studbook_id"]
            changed_fields.append("studbook_id")
        state_valid = dict(panda.get("state_valid_from") or {})
        loc_history = list(panda.get("location_history") or [])
        for k, v in fields.items():
            if k == "name" and baseline:
                # 正式名称只允许经审核修改；网页名称作为别名记录。
                if normalized_name(v) != normalized_name(panda.get("name") or "") and normalized_name(v) not in panda_names(panda):
                    aliases = list(panda.get("aliases") or [])
                    if all(normalized_name(alias) != normalized_name(v) for alias in aliases):
                        panda["aliases"] = [*aliases, v]
                        changed_fields.append("aliases")
                continue
            if k == "current_location" and panda.get("current_location") and panda["current_location"] != v:
                loc_history.append({
                    "location": panda["current_location"],
                    "valid_from": state_valid.get("current_location"),
                    "replaced_at": fact.get("valid_from") or fact.get("event_time") or date_now,
                })
            if panda.get(k) != v:
                changed_fields.append(k)
            panda[k] = v
            if k == "current_location":
                new_valid = fact.get("valid_from") or fact.get("event_time") or fact.get("published_at") or fact.get("published_on")
                if new_valid:
                    state_valid["current_location"] = new_valid
        raw_aliases = (fact.get("structured_fields") or {}).get("aliases")
        if isinstance(raw_aliases, str) and raw_aliases.strip():
            known = {normalized_name(name) for name in [panda.get("name"), *panda.get("aliases", [])] if name}
            extra = [alias for alias in split_alias_values(raw_aliases) if normalized_name(alias) not in known]
            merged_aliases = list(dict.fromkeys([*panda.get("aliases", []), *extra]))
            if merged_aliases != panda.get("aliases", []):
                panda["aliases"] = merged_aliases
                changed_fields.append("aliases")
        panda["state_valid_from"] = state_valid
        panda["location_history"] = loc_history
        stmt = fact["fact_statement"].strip()
        events = list(panda.get("events") or [])
        if (fact["category"] in {"event", "kinship", "other"} or not fields) and stmt and stmt not in events:
            events.append(stmt)
            changed_fields.append("events")
        panda["events"] = events
        new_summary = compose_panda_summary(panda)
        if new_summary != panda.get("summary"):
            panda["summary"] = new_summary
            if "summary" not in changed_fields:
                changed_fields.append("summary")
        base_ver = panda["version"] if baseline else None
        panda.update(
            last_source_url=fact["source_url"],
            version=panda["version"] + 1,
            updated_at=date_now,
            is_auto_updated_recently=(action == "auto_applied"),
        )
        self.write_panda(db, panda)
        published_at = fact.get("published_at") or fact.get("published_on")
        self.record_version(
            db, panda, base_version=base_ver, actor_type=actor_type, actor_id=actor_id,
            action=action, changed_fields=changed_fields,
            evidence_refs=[{
                "source_name": fact["source_name"],
                "source_url": fact["source_url"],
                "verbatim_quote": fact["verbatim_quote"],
                "published_at": published_at,
                "observed_on": fact.get("observed_on"),
            }],
            trigger_run_id=trigger_run_id or fact.get("run_id"),
            reason=reason or stmt,
            rationale_origin=rationale_origin,
        )
        return panda

    def apply_alias_update(
        self, db, baseline: dict, aliases: list[str], fact: dict, *,
        actor_type: str, actor_id: str, trigger_run_id: str | None = None, reason: str = "",
    ) -> tuple[dict, list[str]]:
        panda = baseline.copy()
        existing = list(panda.get("aliases") or [])
        known = {normalized_name(name) for name in [panda.get("name"), *existing] if name}
        added: list[str] = []
        for alias in aliases:
            for part in split_alias_values(alias):
                key = normalized_name(part)
                if key and key not in known:
                    known.add(key)
                    added.append(part)
        if not added:
            return panda, []
        panda["aliases"] = list(dict.fromkeys([*existing, *added]))
        base_ver = panda["version"]
        panda.update(version=base_ver + 1, updated_at=stamp(), last_source_url=fact["source_url"])
        self.write_panda(db, panda)
        published_at = fact.get("published_at") or fact.get("published_on")
        self.record_version(
            db, panda, base_version=base_ver, actor_type=actor_type, actor_id=actor_id,
            action="alias_discovered", changed_fields=["aliases"],
            evidence_refs=[{
                "source_name": fact["source_name"],
                "source_url": fact["source_url"],
                "verbatim_quote": fact["verbatim_quote"],
                "published_at": published_at,
                "observed_on": fact.get("observed_on"),
            }],
            trigger_run_id=trigger_run_id or fact.get("run_id"),
            reason=reason or f"发现别名：{'、'.join(added)}",
        )
        return panda, added

    def rollback_panda(self, db, panda_id: str, target_version: int | None = None) -> dict | None:
        if target_version is not None and target_version > 0:
            row = db.execute("SELECT data FROM research_panda_versions WHERE id=? AND version=?",
                             (panda_id, target_version)).fetchone()
            if row:
                ver_data = json.loads(row[0])
                snap = ver_data.get("structured_snapshot") or ver_data
                current_row = db.execute("SELECT data FROM research_pandas WHERE id=?", (panda_id,)).fetchone()
                if current_row:
                    restored = json.loads(current_row[0])
                    for key in ("name", "studbook_id", "aliases", "gender", "current_location", "birth_date",
                                "last_source_url", "events", "base_summary", "state_valid_from", "location_history"):
                        if key in snap:
                            restored[key] = snap[key]
                    if "summary" in ver_data:
                        restored["summary"] = ver_data["summary"]
                    base_ver = restored["version"]
                    restored.update(version=base_ver + 1, updated_at=stamp(), is_auto_updated_recently=False)
                    self.write_panda(db, restored)
                    self.record_version(
                        db, restored, base_version=base_ver, actor_type="rollback", actor_id="system/publish_reject",
                        action="rollback", changed_fields=["summary"], reason="发布队列退回回滚",
                        rolled_back_from_version=target_version,
                    )
                    return restored
        db.execute("DELETE FROM research_pandas WHERE id=?", (panda_id,))
        return None

    def check_baseline(self, db, panda_id: str | None, version: int | None, fact: dict) -> dict | None:
        pandas = self.panda_rows(db)
        baseline = (next((panda for panda in pandas if panda["id"] == panda_id), None) if panda_id
                    else identified_panda(fact, pandas))
        if (baseline["version"] if baseline else None) != version:
            raise StoreError(409, "research_baseline_changed")
        return baseline

    def resolve_conflict(self, conflict_id: str, data: ResolveInput, actor: str) -> dict:
        with self.store.connect(write=True) as db:
            conflict = require_row(db.execute("SELECT data FROM research_conflicts WHERE id=?", (conflict_id,)).fetchone(),
                                   "research_conflict_not_found")
            if conflict["status"] != "pending":
                raise StoreError(409, "research_conflict_already_resolved")
            draft_rationale = str((conflict.get("review_brief") or {}).get("draft_rationale") or "").strip()
            rationale_origin = data.rationale_origin
            if rationale_origin is None:
                rationale_origin = ("ai_prefilled_confirmed"
                                    if draft_rationale and data.rationale.strip() == draft_rationale
                                    else "human_edited")
            chosen = None
            chosen_panda_id = None
            if data.action == "approve_candidate":
                if conflict.get("conflict_type") == "identity_mismatch" and not conflict.get("panda_id"):
                    raise StoreError(422, "candidate_panda_required")
                choices = [entry for entry in conflict["competing_evidences"] if entry["statement"] == data.chosen_statement]
                if not choices:
                    raise StoreError(422, "conflict_candidate_required")
                choice = min(choices, key=lambda evidence: evidence["evidence_tier"])
                fact = require_row(db.execute("SELECT data FROM research_facts WHERE id=?", (choice["fact_id"],)).fetchone(),
                                   "research_fact_not_found")
                if not fact["quote_grounded"]:
                    raise StoreError(422, "conflict_candidate_required")
                baseline = self.check_baseline(db, conflict["panda_id"], conflict["_baseline_version"], fact)
                item = self.new_queue({"id": conflict["run_id"]}, baseline, fact, "conflict_resolved")
                panda = self.apply_panda_fact(
                    db, baseline, fact,
                    actor_type="human", actor_id=actor,
                    action="conflict_resolved", trigger_run_id=conflict["run_id"],
                    reason=data.rationale, rationale_origin=rationale_origin,
                )
                item.update(
                    panda_id=panda["id"], panda_name=panda["name"], studbook_id=panda["studbook_id"],
                    business_applied=True, business_version=panda["version"],
                )
                conflict.update(panda_id=panda["id"])
                self.insert_queue(db, item, fact, baseline)
                fact["publish_queue_id"] = item["id"]
                db.execute("UPDATE research_facts SET data=? WHERE id=?", (dump(fact), fact["id"]))
                chosen = data.chosen_statement
            elif data.action == "confirm_identity":
                if not data.candidate_panda_id:
                    raise StoreError(422, "candidate_panda_required")
                candidate = require_row(db.execute("SELECT data FROM research_pandas WHERE id=?",
                                                   (data.candidate_panda_id,)).fetchone(),
                                        "research_panda_not_found")
                baseline = candidate
                chosen_panda_id = candidate["id"]
                for evidence in conflict["competing_evidences"]:
                    fact = db.execute("SELECT data FROM research_facts WHERE id=?", (evidence["fact_id"],)).fetchone()
                    if fact is None:
                        continue
                    fact = json.loads(fact["data"])
                    aliases = discovered_aliases(fact, baseline)
                    if aliases and fact["quote_grounded"] and not fact["redline_flags"]:
                        baseline, _ = self.apply_alias_update(
                            db, baseline, aliases, fact,
                            actor_type="human", actor_id=actor, trigger_run_id=conflict["run_id"],
                            reason=f"身份确认发现别名：{'、'.join(aliases)}",
                        )
                if data.chosen_statement:
                    choices = [entry for entry in conflict["competing_evidences"]
                               if entry["statement"] == data.chosen_statement]
                    if not choices:
                        raise StoreError(422, "conflict_candidate_required")
                    choice = min(choices, key=lambda evidence: evidence["evidence_tier"])
                    fact = require_row(db.execute("SELECT data FROM research_facts WHERE id=?",
                                                  (choice["fact_id"],)).fetchone(),
                                       "research_fact_not_found")
                    if not fact["quote_grounded"]:
                        raise StoreError(422, "conflict_candidate_required")
                    item = self.new_queue({"id": conflict["run_id"]}, baseline, fact, "conflict_resolved")
                    panda = self.apply_panda_fact(
                        db, baseline, fact,
                        actor_type="human", actor_id=actor,
                        action="conflict_resolved", trigger_run_id=conflict["run_id"],
                        reason=data.rationale, rationale_origin=rationale_origin,
                    )
                    item.update(
                        panda_id=panda["id"], panda_name=panda["name"], studbook_id=panda["studbook_id"],
                        business_applied=True, business_version=panda["version"],
                    )
                    self.insert_queue(db, item, fact, baseline)
                    fact["publish_queue_id"] = item["id"]
                    db.execute("UPDATE research_facts SET data=? WHERE id=?", (dump(fact), fact["id"]))
                    chosen = data.chosen_statement
                conflict.update(panda_id=baseline["id"], panda_name=baseline["name"],
                                studbook_id=baseline["studbook_id"])
            conflict.update(status="resolved", resolution_action=data.action, chosen_statement=chosen,
                            chosen_panda_id=chosen_panda_id, rationale_origin=rationale_origin,
                            rationale=data.rationale, resolved_by=actor, resolved_at=stamp())
            db.execute("UPDATE research_conflicts SET data=? WHERE id=?", (dump(conflict), conflict_id))
        conflict.pop("_baseline_version", None)
        return conflict

    def queue(self, status: str | None) -> list[dict]:
        with self.store.connect() as db:
            raw_rows = db.execute(
                "SELECT baseline_version, data FROM publish_queue ORDER BY created_at DESC"
            ).fetchall()
            version_rows = db.execute("SELECT id, version, data FROM research_panda_versions").fetchall()
            pandas = {row["id"]: row for row in load_rows(db.execute("SELECT data FROM research_pandas"))}
        version_map = {(row["id"], row["version"]): json.loads(row["data"]) for row in version_rows}
        result: list[dict] = []
        for row in raw_rows:
            item = json.loads(row["data"])
            if item.get("status") == "archived" or (status is not None and item.get("status") != status):
                continue
            pid = item.get("panda_id")
            baseline_ver = row["baseline_version"] if row["baseline_version"] is not None else item.get("baseline_version")
            item["baseline_version"] = baseline_ver
            already_applied = bool(item.get("business_applied") or item.get("applied"))
            if "baseline_field_value" in item:
                # Explicitly frozen pre-change snapshot stored at enqueue time.
                pass
            elif pid and baseline_ver is not None and (pid, baseline_ver) in version_map:
                ver_data = version_map[(pid, baseline_ver)]
                snap = dict(ver_data.get("structured_snapshot") or ver_data)
                if "summary" not in snap and ver_data.get("summary") is not None:
                    snap["summary"] = ver_data["summary"]
                item["baseline_field_value"] = _baseline_field_value(item, snap)
            elif not already_applied:
                item["baseline_field_value"] = _baseline_field_value(item, pandas.get(pid))
            else:
                item["baseline_field_value"] = None
            item["change_reason"] = _publish_change_reason(item, item.get("baseline_field_value"))
            result.append(item)
        return result

    def _decide(self, db, item_id: str, data: PublishDecision, actor: str) -> dict:
        row = db.execute("SELECT data, fact_id, baseline_version FROM publish_queue WHERE id=?", (item_id,)).fetchone()
        item = require_row(row, "publish_item_not_found")
        if item["status"] != "pending":
            raise StoreError(409, "publish_item_already_reviewed")
        already_applied = bool(item.get("business_applied") or item.get("applied"))
        if data.action == "approve":
            if not already_applied:
                fact = require_row(db.execute("SELECT data FROM research_facts WHERE id=?", (row["fact_id"],)).fetchone(),
                                   "research_fact_not_found")
                baseline = self.check_baseline(db, item["panda_id"], row["baseline_version"], fact)
                panda = self.apply_panda_fact(
                    db, baseline, fact,
                    actor_type="human", actor_id=actor,
                    action="manual_edit", trigger_run_id=item["run_id"],
                    reason=data.note or "发布队列人工批准应用",
                )
                item.update(
                    panda_id=panda["id"], panda_name=panda["name"], studbook_id=panda["studbook_id"],
                    business_applied=True, business_version=panda["version"],
                )
        elif data.action == "reject":
            if already_applied and item.get("panda_id"):
                pandas = self.panda_rows(db)
                current_panda = next((p for p in pandas if p["id"] == item["panda_id"]), None)
                biz_ver = item.get("business_version")
                if current_panda and (biz_ver is None or current_panda["version"] == biz_ver):
                    self.rollback_panda(db, item["panda_id"], row["baseline_version"])
        item.update(status="approved" if data.action == "approve" else "rejected", reviewed_by=actor,
                    review_note=data.note, reviewed_at=stamp())
        db.execute("UPDATE publish_queue SET data=? WHERE id=?", (dump(item), item_id))
        return item

    def decide(self, item_id: str, data: PublishDecision, actor: str) -> dict:
        with self.store.connect(write=True) as db:
            return self._decide(db, item_id, data, actor)

    def batch_decide(self, data: BatchPublishDecision, actor: str) -> dict:
        results = []
        with self.store.connect(write=True) as db:
            for item_id in dict.fromkeys(data.item_ids):
                try:
                    item = self._decide(db, item_id, PublishDecision(action=data.action, note=data.note), actor)
                except StoreError as error:
                    results.append({"id": item_id, "outcome": "skipped", "reason": error.detail})
                else:
                    results.append({"id": item_id, "outcome": "decided", "status": item["status"], "item": item})
        succeeded = sum(result["outcome"] == "decided" for result in results)
        return {"total": len(results), "succeeded": succeeded, "skipped": len(results) - succeeded,
                "items": results}

    def export(self, fmt: str, status: str | None) -> Response:
        items = self.queue(status)
        date = now()
        filename = f"panda_publish_queue_{date:%Y%m%dT%H%M%SZ}.{fmt}"
        headers = {"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"}
        if fmt == "json":
            payload = dict(exported_at=date.isoformat(), non_production_notice=NON_PRODUCTION, items=items)
            return Response(dump(payload), media_type="application/json", headers=headers)
        workbook = Workbook()
        updates = workbook.active
        updates.title = "待发布更新"
        evidence = workbook.create_sheet("出处与原文追溯")
        add_sheet(updates, items, (
            ("待发布编号", "id"), ("熊猫名称", "panda_name"), ("谱系号", "studbook_id"), ("类别", "category"),
            ("旧资料", "before_summary"), ("候选更新", "after_summary"), ("结构化字段", "structured_fields"),
            ("事件发生时间", "event_time"), ("事实有效时间", "valid_from"),
            ("分流来源", "origin"), ("审核状态", "status"), ("审核人", "reviewed_by"), ("审核意见", "review_note"),
            ("审核时间", "reviewed_at"), ("创建时间", "created_at"),
        ))
        add_sheet(evidence, items, (
            ("待发布编号", "id"), ("任务编号", "run_id"), ("证据等级", "evidence_tier"), ("来源名称", "source_name"),
            ("来源链接", "source_url"), ("发布日期", "published_at"), ("原文摘录", "verbatim_quote"),
        ))
        file = BytesIO()
        workbook.save(file)
        return Response(file.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers=headers)


def add_sheet(sheet, items: list[dict], columns: tuple[tuple[str, str], ...]):
    sheet.append((NON_PRODUCTION,))
    sheet.append([label for label, _ in columns])
    for index, item in enumerate(items, 3):
        for offset, (_, key) in enumerate(columns, 1):
            value = item.get(key)
            if value is not None:
                value = dump(value) if isinstance(value, (dict, list)) else str(value)
                cell = sheet.cell(index, offset)
                cell.value = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", value)
                cell.data_type = "s"
    sheet.freeze_panes = "A3"
    sheet.auto_filter.ref = sheet.dimensions.replace("A1:", "A2:", 1)


def engine(request: Request) -> ActiveResearch:
    return request.app.state.research


@router.get("/search-service/settings")
def get_search(request: Request) -> dict:
    return engine(request).search.response()


@router.post("/search-service/test")
def test_search(request: Request, data: SearchConfig) -> dict:
    return engine(request).search.test(data, request.state.actor.username)


@router.post("/search-service/settings")
def save_search(request: Request, data: SearchSave) -> dict:
    return engine(request).search.save(data, request.state.actor.username)


@router.get("/crawl-service/settings")
def get_crawl(request: Request) -> dict:
    return engine(request).crawl.response()


@router.post("/crawl-service/settings")
def save_crawl(request: Request, data: CrawlConfig | FirecrawlKeyConfig) -> dict:
    return engine(request).crawl.save(data)


@router.get("/watched-sites")
def watched_sites(request: Request) -> list[dict]:
    # Listing shows A-class official sources first; crawl scheduling keeps priority order.
    return sorted(engine(request).sites(), key=lambda site: (
        _TRUST_RANK.get(site.get("trust_tier"), 9), -site["priority"], site["name"], site["id"]))


@router.post("/watched-sites", status_code=201)
def create_site(request: Request, data: SiteCreate) -> dict:
    return engine(request).save_site(data)


@router.post("/watched-sites/sync-recommended")
def sync_recommended_sites(request: Request) -> dict:
    return engine(request).sync_recommended_sites()


@router.put("/watched-sites/{site_id}")
def update_site(site_id: str, request: Request, data: SitePatch) -> dict:
    return engine(request).save_site(data, site_id)


@router.delete("/watched-sites/{site_id}", status_code=204)
def delete_site(site_id: str, request: Request) -> Response:
    engine(request).delete_site(site_id)
    return Response(status_code=204)


@router.post("/watched-sites/discover")
def discover_sites(request: Request, data: SiteDiscoverInput) -> dict:
    return engine(request).discover_candidate_sites(data, request.state.actor.username)


@router.get("/watched-sites/candidates")
def list_candidate_sites(request: Request, status: Literal["pending", "approved", "rejected"] | None = None) -> list[dict]:
    return engine(request).candidate_sites(status)


@router.post("/watched-sites/candidates/{candidate_id}/confirm")
def confirm_candidate_site(candidate_id: str, request: Request, data: CandidateConfirmInput) -> dict:
    return engine(request).confirm_candidate_site(candidate_id, data, request.state.actor.username)


@router.post("/library/pandas/import", status_code=201)
def import_pandas(request: Request, data: list[dict]) -> dict:
    return engine(request).import_institution_library(data, request.state.actor.username)


@router.post("/library/pandas/import-sql", status_code=201)
def import_pandas_sql(request: Request, data: SqlImportInput | None = None) -> dict:
    return engine(request).import_from_sql(data.sql_path if data else None, actor=request.state.actor.username)


@router.get("/library/pandas")
def list_pandas(request: Request, q: str | None = Query(default=None, max_length=120)) -> list[dict]:
    return engine(request).pandas(q)


@router.post("/library/pandas", status_code=201)
def create_panda(request: Request, data: PandaCreate) -> dict:
    return engine(request).save_panda(data, actor=request.state.actor.username)


@router.put("/library/pandas/{panda_id}")
def update_panda(panda_id: str, request: Request, data: PandaPatch) -> dict:
    return engine(request).save_panda(data, panda_id, actor=request.state.actor.username)


@router.get("/library/pandas/{panda_id}/versions")
def list_panda_versions(panda_id: str, request: Request) -> list[dict]:
    return engine(request).panda_versions(panda_id)


@router.post("/library/pandas/{panda_id}/rollback")
def rollback_panda_endpoint(panda_id: str, request: Request, data: RollbackInput) -> dict:
    return engine(request).rollback_panda_api(panda_id, data, request.state.actor.username)


@router.post("/research/runs", status_code=202)
def start_research(request: Request, data: RunInput, background: BackgroundTasks) -> dict:
    research = engine(request)
    plan = research.start(data, request.state.actor.username)
    background.add_task(research.execute, plan)
    return plan.run.copy()


@router.get("/research/runs")
def list_research(request: Request, limit: int = Query(default=20, ge=1, le=100)) -> list[dict]:
    return engine(request).runs(limit)


@router.get("/research/runs/{run_id}")
def get_research(run_id: str, request: Request) -> dict:
    return engine(request).run_detail(run_id)


@router.post("/research/runs/{run_id}/cancel")
def cancel_research(run_id: str, request: Request) -> dict:
    if request.state.actor.role not in {"reviewer", "admin"}:
        raise StoreError(403, "research_cancel_forbidden")
    return engine(request).cancel(run_id, request.state.actor.username)


@router.get("/research/conflicts")
def list_conflicts(request: Request, status: Literal["pending", "resolved"] | None = None) -> list[dict]:
    return engine(request).conflicts(status)


@router.get("/research/review-cards")
def list_review_cards(request: Request, status: Literal["pending", "resolved"] | None = None) -> list[dict]:
    return engine(request).review_cards(status)


@router.post("/research/runs/{run_id}/retriage")
def retriage_run(run_id: str, request: Request, data: RetriageInput | None = None) -> dict:
    return engine(request).retriage(
        run_id, force_reextract=bool(data and data.force_reextract),
        allow_web_search=bool(data and data.allow_web_search),
    )


@router.post("/research/copilot/chat")
def copilot_chat(request: Request, data: CopilotChatInput) -> dict:
    return ResearchCopilot(engine(request)).chat(data, request.state.actor)


@router.post("/research/conflicts/{conflict_id}/recheck")
def recheck_conflict(conflict_id: str, request: Request, data: ConflictRecheckInput | None = None) -> dict:
    return ResearchCopilot(engine(request)).recheck(conflict_id, data or ConflictRecheckInput(), request.state.actor)


@router.post("/research/conflicts/{conflict_id}/resolve")
def resolve_conflict(conflict_id: str, request: Request, data: ResolveInput) -> dict:
    return engine(request).resolve_conflict(conflict_id, data, request.state.actor.username)


@router.get("/publish-queue")
def list_queue(request: Request, status: Literal["pending", "approved", "rejected"] | None = None) -> list[dict]:
    return engine(request).queue(status)


@router.post("/publish-queue/{item_id}/decision")
def decide_queue(item_id: str, request: Request, data: PublishDecision) -> dict:
    return engine(request).decide(item_id, data, request.state.actor.username)


def _require_review_decision(request: Request) -> None:
    if request.state.actor.role not in {"reviewer", "admin"}:
        raise StoreError(403, "review_decision_required")


@router.post("/publish-queue/batch-decision")
@router.post("/research/publish-queue/batch-decision")
def batch_decide_queue(request: Request, data: BatchPublishDecision) -> dict:
    _require_review_decision(request)
    return engine(request).batch_decide(data, request.state.actor.username)


@router.get("/publish-queue/export")
def export_queue(request: Request, format: Literal["json", "xlsx"] = "json",
                 status: Literal["pending", "approved", "rejected"] | None = None) -> Response:
    return engine(request).export(format, status)
