"""Bounded collection with a separate, explicitly provisioned demo ledger."""

import argparse
import hmac
import json
import os
import re
import secrets
import sqlite3
from collections import deque
from collections.abc import Mapping
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from time import monotonic
from typing import Literal
from urllib.parse import urljoin, urlsplit

import httpx
from fastapi import APIRouter, BackgroundTasks, Query, Request, Response
from pydantic import BaseModel, ConfigDict
from starlette.datastructures import MutableHeaders
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse

from .active_research import RECOMMENDED_SITES, stamp
from .research_web import BING_URL, ResearchWeb, public_url, site_contains
from .store import StoreError


PREFIX = "/api/v1/demo/collection"
SESSION_HEADER = "X-Panda-Collection-Session"
PAGE_LIMIT = 5
QUOTA = 100
router = APIRouter(prefix=PREFIX)


@dataclass(frozen=True)
class GuestConfig:
    enabled: bool = False
    path: Path | None = None
    ledger_id: str | None = None
    origin: str | None = None

    @classmethod
    def load(cls, env: Mapping[str, str | None]):
        path = env.get("PANDA_DEMO_COLLECTION_DB")
        return cls(
            enabled=env.get("PANDA_DEMO_COLLECTION_ENABLED") == "true",
            path=Path(path) if path else None,
            ledger_id=env.get("PANDA_DEMO_COLLECTION_LEDGER_ID"),
            origin=env.get("PANDA_DEMO_COLLECTION_ORIGIN") or None,
        )


class CollectionCORS(CORSMiddleware):
    """Apply a dedicated policy to the collection endpoint only."""

    def __init__(self, app, *, guest_origin: str | None, **kwargs):
        super().__init__(app, **kwargs)
        self.guest_origin = guest_origin

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or (scope["path"] != PREFIX and not scope["path"].startswith(PREFIX + "/")):
            return await super().__call__(scope, receive, send)
        if scope["path"] != PREFIX:
            response = JSONResponse({"detail": "Not Found"}, status_code=404)
            return await response(scope, receive, send)
        request = Request(scope)
        origins = request.headers.getlist("origin")
        origin = origins[0] if origins else None
        same_origin = f'{scope["scheme"]}://{request.headers.get("host", "")}'
        fetch_site = request.headers.get("sec-fetch-site")
        allowed = origin not in (None, "null") and (
            origin == self.guest_origin or (origin == same_origin and fetch_site in (None, "same-origin", "none"))
        )
        if allowed:
            try:
                parsed = urlsplit(origin)
                allowed = (parsed.scheme in ("http", "https") and bool(parsed.hostname) and
                           parsed.username is None and origin == f"{parsed.scheme}://{parsed.netloc}" and
                           "*" not in parsed.netloc)
            except ValueError:
                allowed = False
        allowed = len(origins) == 1 and allowed

        async def send_cors(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers.add_vary_header("Origin")
                if allowed:
                    headers["Access-Control-Allow-Origin"] = origin
                headers["Cache-Control"] = "private, no-store"
            await send(message)

        if (origins and not allowed) or (not origins and fetch_site not in (None, "same-origin", "none")):
            response = JSONResponse({"detail": "demo_collection_origin_forbidden"}, status_code=403)
            return await response(scope, receive, send_cors)

        if request.method == "OPTIONS":
            method = request.headers.get("access-control-request-method")
            requested = request.headers.get("access-control-request-headers", "")
            allowed_headers = {SESSION_HEADER.lower()}
            if method == "POST":
                allowed_headers.add("content-type")
            if not allowed or method not in ("GET", "POST") or any(
                header.strip().lower() not in allowed_headers for header in requested.split(",") if header.strip()
            ):
                response = JSONResponse({"detail": "demo_collection_preflight_forbidden"}, status_code=403)
                return await response(scope, receive, send_cors)
            response = Response(status_code=204, headers={
                "Access-Control-Allow-Methods": method,
                "Access-Control-Allow-Headers": ", ".join(sorted(allowed_headers)),
                "Vary": "Access-Control-Request-Method, Access-Control-Request-Headers",
            })
            return await response(scope, receive, send_cors)
        if request.method not in ("GET", "POST"):
            response = JSONResponse({"detail": "Method Not Allowed"}, status_code=405)
            return await response(scope, receive, send_cors)
        await self.app(scope, receive, send_cors)


def lock_path(path: Path) -> Path:
    return path.with_name(path.name + ".lock.sqlite3")


def provision(path: Path, ledger_id: str | None = None) -> str:
    """Provision once before the event, never in application startup."""
    if ledger_id is None:
        ledger_id = secrets.token_hex(16)
    elif not isinstance(ledger_id, str) or not re.fullmatch(r"[0-9a-f]{32}", ledger_id):
        raise ValueError("ledger_id must be exactly 32 lowercase hexadecimal characters")
    with path.open("xb"), lock_path(path).open("xb"):
        with closing(sqlite3.connect(lock_path(path))) as lock, lock:
            lock.execute("CREATE TABLE lease (ledger_id TEXT NOT NULL)")
            lock.execute("INSERT INTO lease VALUES (?)", (ledger_id,))
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("""
                CREATE TABLE config (
                    ledger_id TEXT PRIMARY KEY, secret TEXT NOT NULL, quota INTEGER NOT NULL CHECK(quota=100)
                );
                CREATE TABLE runs (
                    id INTEGER PRIMARY KEY, owner TEXT NOT NULL, preset TEXT NOT NULL, status TEXT NOT NULL,
                    created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                    failures INTEGER NOT NULL DEFAULT 0, error TEXT,
                    pages TEXT NOT NULL DEFAULT '[]'
                );
                CREATE INDEX runs_owner ON runs(owner, id);
                CREATE TABLE events (
                    id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, created_at TEXT NOT NULL, message TEXT NOT NULL
                );
                CREATE INDEX events_run_id ON events(run_id);
            """)
            db.execute("INSERT INTO config VALUES (?, ?, ?)", (ledger_id, secrets.token_hex(32), QUOTA))
    return ledger_id


class PageLimit(Exception):
    pass


class StartInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    preset: Literal["latest", "official"]


class GuestCollection:
    def __init__(self, config: GuestConfig, *, web: ResearchWeb):
        self.config = config
        self.web = web
        self.request_window = deque()
        self.request_lock = Lock()

    def limit_start_requests(self):
        with self.request_lock:
            now = monotonic()
            while self.request_window and self.request_window[0] <= now - 60:
                self.request_window.popleft()
            if len(self.request_window) >= 120:
                raise StoreError(429, "demo_collection_rate_limited")
            self.request_window.append(now)

    @staticmethod
    def open_existing(path: Path, *, timeout: float = 2, cross_thread: bool = False):
        return sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=timeout,
                               check_same_thread=not cross_thread)

    @contextmanager
    def db(self, *, write=False):
        path = self.config.path
        if not path or not path.is_absolute() or not self.config.ledger_id:
            raise StoreError(503, "demo_collection_storage_unavailable")
        try:
            with closing(self.open_existing(path)) as db, db:
                db.row_factory = sqlite3.Row
                if write:
                    db.execute("BEGIN IMMEDIATE")
                conf = db.execute("SELECT ledger_id, secret, quota FROM config").fetchall()
                if len(conf) != 1 or conf[0]["ledger_id"] != self.config.ledger_id or conf[0]["quota"] != QUOTA:
                    raise StoreError(503, "demo_collection_storage_unavailable")
                secret = conf[0]["secret"]
                if not isinstance(secret, str) or len(secret) != 64 or any(c not in "0123456789abcdef" for c in secret):
                    raise StoreError(503, "demo_collection_storage_unavailable")
                yield db, conf[0]
        except sqlite3.Error:
            raise StoreError(503, "demo_collection_storage_unavailable") from None

    def acquire(self):
        lease = None
        try:
            lease = self.open_existing(lock_path(self.config.path), timeout=0, cross_thread=True)
            lease.execute("BEGIN IMMEDIATE")
            rows = lease.execute("SELECT ledger_id FROM lease").fetchall()
            if rows != [(self.config.ledger_id,)]:
                raise StoreError(503, "demo_collection_storage_unavailable")
            return lease
        except BaseException as exc:
            if lease is not None:
                lease.close()
            if isinstance(exc, sqlite3.Error):
                if getattr(exc, "sqlite_errorcode", None) in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
                    raise StoreError(429, "demo_collection_busy") from None
                raise StoreError(503, "demo_collection_storage_unavailable") from None
            raise

    @staticmethod
    def fail_interrupted(db):
        # Called only while holding the site-wide lease. A crashed process releases SQLite's lock.
        db.execute("UPDATE runs SET status='failed', error='demo_collection_interrupted' WHERE status='running'")

    @staticmethod
    def event(db, run_id: int, message: str):
        db.execute("INSERT INTO events (run_id, created_at, message) VALUES (?, ?, ?)", (run_id, stamp(), message))

    @staticmethod
    def session(token: str, *, create: bool, conf) -> tuple[str, str | None]:
        owner, sep, signature = token.partition(".")

        def sign(value: str) -> str:
            return hmac.digest(bytes.fromhex(conf["secret"]), value.encode("ascii"), "sha256").hex()

        if (sep and len(owner) == 32 and len(signature) == 64
                and all(char in "0123456789abcdef" for char in owner + signature)
                and hmac.compare_digest(signature, sign(owner))):
            return owner, None
        if not create:
            raise StoreError(403, "demo_collection_session_required")
        owner = secrets.token_hex(16)
        return owner, f"{owner}.{sign(owner)}"

    def lease_status(self, db, running: bool) -> str | None:
        if not running:
            try:
                with closing(self.open_existing(lock_path(self.config.path), timeout=0)) as lease:
                    if lease.execute("SELECT ledger_id FROM lease").fetchall() == [(self.config.ledger_id,)]:
                        return None
            except sqlite3.Error:
                pass
            return "demo_collection_storage_unavailable"
        try:
            lease = self.acquire()
        except StoreError as exc:
            return exc.detail
        with closing(lease):
            db.execute("BEGIN IMMEDIATE")
            self.fail_interrupted(db)
            db.commit()
        return None

    @staticmethod
    def remaining(db) -> int:
        return QUOTA - db.execute("SELECT COUNT(*) FROM runs").fetchone()[0]

    def status(self, owner: str, run_id: int | None) -> dict:
        with self.db() as (db, _):
            running = db.execute("SELECT 1 FROM runs WHERE status='running'").fetchone()
            blocker = self.lease_status(db, bool(running))
            db.execute("BEGIN")
            runs = [dict(row) for row in db.execute(
                "SELECT id, preset, created_at FROM runs WHERE owner=? ORDER BY id DESC", (owner,))]
            selected_id = run_id if run_id is not None else (runs[0]["id"] if runs else None)
            run = db.execute(
                "SELECT id, preset, status, created_at, attempts, failures, error, pages "
                "FROM runs WHERE owner=? AND id=?", (owner, selected_id)
            ).fetchone()
            if run_id is not None and run is None:
                raise StoreError(404, "demo_collection_run_not_found")
            remaining = self.remaining(db)
            if blocker != "demo_collection_storage_unavailable":
                if remaining <= 0:
                    blocker = "demo_collection_quota_exhausted"
                elif db.execute("SELECT 1 FROM runs WHERE status='running'").fetchone():
                    blocker = "demo_collection_busy"
                else:
                    blocker = None
            result = dict(run) if run else None
            if result:
                result["pages"] = json.loads(result["pages"])
                result["events"] = [dict(row) for row in db.execute(
                    "SELECT id, created_at, message FROM events WHERE run_id=? ORDER BY id", (run["id"],))]
            return {"run": result, "runs": runs, "blocker": blocker, "ai_enabled": False,
                    "remaining": max(0, remaining), "limit": QUOTA}

    def start(self, token: str, data: StartInput, background: BackgroundTasks) -> dict:
        self.limit_start_requests()
        if not self.config.path or not self.config.path.is_absolute() or not self.config.ledger_id:
            raise StoreError(503, "demo_collection_storage_unavailable")
        lease = self.acquire()
        try:
            with self.db(write=True) as (db, conf):
                owner, _ = self.session(token, create=False, conf=conf)
                preset = data.preset
                created_at = stamp()
                remaining = self.remaining(db)
                if remaining <= 0:
                    raise StoreError(429, "demo_collection_quota_exhausted")
                self.fail_interrupted(db)
                run_id = db.execute(
                    "INSERT INTO runs (owner, preset, status, created_at) VALUES (?, ?, 'running', ?)",
                    (owner, preset, created_at)
                ).lastrowid
                self.event(db, run_id, "已启动演示采集")
                background.add_task(self.run, run_id, preset, lease)
        except BaseException:
            lease.close()
            raise
        return {"id": run_id, "preset": preset, "status": "running", "created_at": created_at,
                "attempts": 0, "failures": 0, "error": None, "pages": [], "events": [],
                "remaining": remaining - 1}

    def collect(self, run_id: int, preset: str) -> list[dict]:
        sites = [url for _, _, url, tier, _ in RECOMMENDED_SITES if tier == "A_official"]
        if preset == "latest":
            sites.extend(url for _, _, url, _, _ in RECOMMENDED_SITES if url == "https://www.news.cn/")

        def allowed(url: httpx.URL) -> bool:
            return url.scheme == "https" and url.port in (None, 443) and any(
                url.host.removeprefix("www.") == public_url(site).host.removeprefix("www.")
                and site_contains(site, url) for site in sites
            )

        def allowed_url(raw: str) -> str | None:
            if len(raw) > 2048:
                return None
            try:
                url = public_url(raw, https_only=True)
                return str(url) if allowed(url) else None
            except StoreError:
                return None

        options = {"transport": self.web.transport, "resolver": self.web.resolver, "use_proxy": False}
        queue = deque()
        seen = set()
        pages = []
        attempts = 0

        def before_request():
            nonlocal attempts
            if attempts >= PAGE_LIMIT:
                raise PageLimit
            attempts += 1
            with self.db(write=True) as (db, _):
                db.execute("UPDATE runs SET attempts=? WHERE id=?", (attempts, run_id))
                self.event(db, run_id, f"开始第 {attempts} 次来源请求")

        def before_discovery():
            if attempts >= 2:
                raise PageLimit
            before_request()

        if preset == "latest":
            try:
                hits = ResearchWeb(**options, before_request=before_discovery).search_public(
                    BING_URL, "大熊猫 最新消息 官方发布", 4)
                queue.extend(url for hit in hits if (url := allowed_url(hit.url)))
            except (StoreError, PageLimit):
                pass
            if not queue:
                with self.db(write=True) as (db, _):
                    self.event(db, run_id, "搜索未返回可采集的来源，转为巡检已批准来源")
        queue.extend(sites)

        # HTML requests, redirect hops, robots, timeout retries and source fallbacks all share the gate.
        web = ResearchWeb(**options, crawl_provider_provider=lambda: "disabled", before_request=before_request)
        while queue and attempts < PAGE_LIMIT and len(seen) < 40:
            target = queue.popleft()
            if target in seen:
                continue
            seen.add(target)
            try:
                page = web.page(target, scope=allowed)
            except PageLimit:
                break
            except (StoreError, ValueError, httpx.HTTPError):
                with self.db(write=True) as (db, _):
                    db.execute("UPDATE runs SET failures=failures+1 WHERE id=?", (run_id,))
                    self.event(db, run_id, "来源页面读取失败")
                continue
            if page.text.strip():
                pages.append({"url": str(page.url), "title": page.title, "excerpt": page.text[:700],
                              "published_on": page.published_on})
                with self.db(write=True) as (db, _):
                    db.execute("UPDATE runs SET pages=? WHERE id=?", (json.dumps(pages, ensure_ascii=False), run_id))
                    self.event(db, run_id, "已读取一篇来源原文")
            # Follow at most two same-source links from each seed within the same budget.
            if target in sites:
                links = [url for href, _ in page.links[:30]
                         if (url := allowed_url(urljoin(str(page.url), href)))
                         and url not in seen and public_url(url).host == page.url.host]
                queue.extendleft(reversed(list(dict.fromkeys(links))[:2]))
        return pages

    def run(self, run_id: int, preset: str, lease):
        with closing(lease):
            error = None
            try:
                if not self.collect(run_id, preset):
                    error = "demo_collection_no_pages"
            except StoreError as exc:
                error = exc.detail
            except Exception:
                error = "demo_collection_failed"
            with self.db(write=True) as (db, _):
                db.execute("UPDATE runs SET status=?, error=? WHERE id=?",
                           ("failed" if error else "completed", error, run_id))
                self.event(db, run_id, "采集提前结束" if error else "已完成演示采集")


def guest_service(request: Request) -> GuestCollection:
    service = request.app.state.guest_collection
    if service is None:
        raise StoreError(404, "demo_collection_disabled")
    if "authorization" in request.headers:
        raise StoreError(403, "demo_collection_anonymous_only")
    if any(key != "run_id" or request.method != "GET" for key in request.query_params):
        raise StoreError(422, "demo_collection_invalid_options")
    return service


@router.get("")
def get_collection(request: Request, run_id: int | None = Query(default=None, ge=1, le=QUOTA)):
    service = guest_service(request)
    with service.db() as (_, conf):
        owner, token = service.session(request.headers.get(SESSION_HEADER, ""), create=True, conf=conf)
    data = service.status(owner, run_id)
    if token:
        data["session"] = token
    return data


@router.post("", status_code=202)
def start_collection(request: Request, data: StartInput, background: BackgroundTasks):
    service = guest_service(request)
    return service.start(request.headers.get(SESSION_HEADER, ""), data, background)


def main(argv: list[str] | None = None, env: Mapping[str, str | None] | None = None) -> str:
    parser = argparse.ArgumentParser(description=provision.__doc__)
    parser.add_argument("path", type=Path)
    parser.add_argument("--ledger-id", help="fixed 32-character lowercase hex ledger ID; "
                                            "defaults to PANDA_DEMO_COLLECTION_LEDGER_ID")
    args = parser.parse_args(argv)
    env = os.environ if env is None else env
    ledger_id = args.ledger_id
    if ledger_id is None:
        ledger_id = env.get("PANDA_DEMO_COLLECTION_LEDGER_ID") or None
    try:
        ledger_id = provision(args.path.resolve(), ledger_id)
    except ValueError as exc:
        parser.error(str(exc))
    print(f"ledger_id={ledger_id}")
    print("Ledger provisioned once. Keep PANDA_DEMO_COLLECTION_LEDGER_ID equal to this value; "
          "no application restart is needed.")
    return ledger_id


if __name__ == "__main__":
    main()
