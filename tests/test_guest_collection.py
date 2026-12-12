from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
import re
import sqlite3
from threading import Event

import httpx
import pytest
from fastapi.testclient import TestClient

from backend.guest_collection import (PREFIX, SESSION_HEADER, GuestCollection, GuestConfig, lock_path, main,
                                      provision)
from backend.main import Settings, create_app
from backend.research_web import ResearchWeb
from test_demo_open_readonly import ACCOUNTS, login


ORIGIN = "https://localhost"
OFFICIAL = "www.panda.org.cn"
NEWS = "www.news.cn"
FIXED_LEDGER_ID = "0123456789abcdef0123456789abcdef"


def ledger(tmp_path):
    path = tmp_path / "guest.sqlite3"
    return GuestConfig(True, path, provision(path))


def fixture_app(tmp_path, config, web, *, mirror=True, cors_origins=()):
    return create_app(
        Settings(path=tmp_path / "mirror.sqlite3", accounts=ACCOUNTS,
                 mirror_read_only=mirror, demo_open_readonly=True, guest_collection=config,
                 cors_origins=("http://127.0.0.1:5173", "https://other.example", *cors_origins)),
        test_research_transport=httpx.MockTransport(web),
        test_research_resolver=lambda *_: ["1.1.1.1"],
        test_ai_transport=httpx.MockTransport(unexpected),
    )


def unexpected(request):
    raise AssertionError(f"unexpected request to {request.url}")


def article(title="isolated fixture article", links=""):
    return httpx.Response(200, text=f"<html><title>{title}</title><article>{title} {links}</article></html>",
                         headers={"Content-Type": "text/html; charset=utf-8"})


def discovery_result():
    return httpx.Response(200, text=f"<rss><channel><item><link>https://{NEWS}/fixture</link>"
                                    "</item></channel></rss>")


def run(api, preset):
    return api.post(PREFIX, json={"preset": preset})


def open_session(api):
    response = api.get(PREFIX)
    api.headers[SESSION_HEADER] = response.json()["session"]
    return response


def stable_snapshot(response):
    data = response.json()
    if isinstance(data, dict):
        data.pop("generated_at", None)
    return data


def test_default_and_switch_rollback_preserve_mirror(tmp_path):
    config = ledger(tmp_path)
    with TestClient(fixture_app(tmp_path, replace(config, enabled=False), unexpected), base_url=ORIGIN) as api:
        assert GuestConfig.load({}).enabled is False
        assert not api.get("/health").json()["demo_collection_enabled"]
        assert api.get(PREFIX).status_code == 404
        assert run(api, "latest").json() == {"detail": "mirror_read_only"}
        assert api.get("/api/v1/auth/me").json()["role"] == "viewer"
    with TestClient(fixture_app(tmp_path, config, unexpected, mirror=False), base_url=ORIGIN) as api:
        assert not api.get("/health").json()["demo_collection_enabled"]
        assert run(api, "latest").json() == {"detail": "viewer_read_only"}


def test_anonymous_single_lease_and_isolation(tmp_path):
    opened, done = Event(), Event()
    requests = []

    def web(request):
        requests.append((request.url.host, request.url.path))
        if request.url.host == "www.bing.com":
            return discovery_result()
        if request.url.host == NEWS:
            opened.set()
            assert done.wait(8)
            return article("latest isolated fixture")
        return article("official isolated fixture")

    # Two app instances share the filesystem lease and ledger.
    config = ledger(tmp_path)
    app = fixture_app(tmp_path, config, web)
    with (TestClient(app, base_url=ORIGIN) as first,
          TestClient(fixture_app(tmp_path, config, web), base_url=ORIGIN) as second,
          ThreadPoolExecutor() as workers):
        assert run(first, "latest").status_code == 403
        session = open_session(first)
        assert session.headers["Cache-Control"] == "private, no-store"
        assert "set-cookie" not in session.headers
        assert open_session(second).json()["run"] is None
        assert first.headers[SESSION_HEADER] != second.headers[SESSION_HEADER]
        for payload in ({"preset": "latest", "max_pages": 99}, {"preset": "panda"},
                        {"preset": "official", "direct_urls": ["https://example.invalid"]}):
            assert first.post(PREFIX, json=payload).status_code == 422
        assert first.post(PREFIX + "?limit=99", json={"preset": "latest"}).status_code == 422
        assert first.post(PREFIX, json={"preset": "latest"}, headers={"Sec-Fetch-Site": "same-site"}).status_code == 403
        assert first.get(PREFIX).json()["remaining"] == 100
        admin = login(first, "open-admin")
        assert first.get(PREFIX, headers=admin).status_code == 403
        assert first.post("/api/v1/research/runs", json={}, headers=admin).json()["detail"] == "mirror_read_only"
        assert first.post("/api/v1/auth/logout", headers=admin).status_code == 204
        paths = ["/api/v1/research/runs", "/api/v1/research/operations-summary", "/api/v1/research/experiences",
                 "/api/v1/research/conflicts", "/api/v1/publish-queue", "/api/v1/public/pandas",
                 "/api/v1/frontend/index/bound"]
        baseline = {path: stable_snapshot(first.get(path)) for path in paths}
        with closing(sqlite3.connect(tmp_path / "mirror.sqlite3")) as db:
            baseline_dump = tuple(db.iterdump())
        assert first.get("/api/v1/research/runs").json() == []
        future = workers.submit(run, first, "latest")
        try:
            assert opened.wait(8)
            assert run(first, "official").status_code == 429
            assert run(second, "official").status_code == 429
            other = second.get(PREFIX).json()
            assert other["run"] is None and other["remaining"] == 99 and other["blocker"] == "demo_collection_busy"
            assert first.get(PREFIX).json()["run"]["status"] == "running"
        finally:
            done.set()
        assert future.result(timeout=10).status_code == 202
        first_result = first.get(PREFIX).json()["run"]
        assert first_result["pages"][0]["title"] == "latest isolated fixture"
        assert first_result["events"]
        assert first.get(PREFIX).json()["run"] == first_result
        before_official = len(requests)
        assert run(second, "official").status_code == 202
        second_result = second.get(PREFIX).json()["run"]
        assert second_result["preset"] == "official"
        assert all(page["title"] == "official isolated fixture" for page in second_result["pages"])
        assert all(host not in {NEWS, "www.bing.com"} for host, _ in requests[before_official:])
        assert first.get(PREFIX).json()["run"] == first_result
        assert second.get(PREFIX, params={"run_id": first_result["id"]}).status_code == 404
        assert run(first, "official").status_code == 202
        assert first.get(PREFIX, params={"run_id": first_result["id"]}).json()["run"] == first_result
        assert first.get(PREFIX).json()["remaining"] == 97
        for path in paths:
            response = first.get(path)
            assert stable_snapshot(response) == baseline[path], path
            assert "text/event-stream" not in response.headers.get("Content-Type", "")
        for path in (PREFIX + "/events", "/api/v1/research/runs/events", "/api/v1/research/events"):
            assert first.get(path, headers={"Accept": "text/event-stream"}).status_code == 404
        with closing(sqlite3.connect(tmp_path / "mirror.sqlite3")) as db:
            assert tuple(db.iterdump()) == baseline_dump
    with TestClient(fixture_app(tmp_path, config, unexpected), base_url=ORIGIN) as restarted:
        restarted.headers[SESSION_HEADER] = first.headers[SESSION_HEADER]
        assert restarted.get(PREFIX, params={"run_id": first_result["id"]}).json()["run"] == first_result
        assert restarted.get(PREFIX).json()["remaining"] == 97


def test_request_limit_counts_failures_retries_redirects_and_source_fallback(tmp_path, monkeypatch):
    # Keep the exact original-page HTTP sequence visible, without robots requests in this fixture.
    monkeypatch.setattr(ResearchWeb, "_check_robots", lambda *args: None)
    monkeypatch.setattr(ResearchWeb, "fetch_with_playwright", unexpected)
    monkeypatch.setattr(ResearchWeb, "fetch_with_firecrawl", unexpected)
    sequence = []

    def web(request):
        key = (request.url.host, request.url.path)
        sequence.append(key)
        n = len(sequence)
        if n == 1:
            raise httpx.ReadTimeout("fixture")
        if n == 2:
            return httpx.Response(302, headers={"Location": "/linked"})
        if n == 3:
            return httpx.Response(500)
        if n == 4:
            return article(links='<a href="/detail">detail</a>')
        if n == 5:
            return httpx.Response(302, headers={"Location": "/sixth"})
        raise AssertionError("sixth request")

    with TestClient(fixture_app(tmp_path, ledger(tmp_path), web), base_url=ORIGIN) as api:
        open_session(api)
        assert run(api, "official").status_code == 202
        result = api.get(PREFIX).json()["run"]
        assert result["attempts"] == 5 and result["failures"] == 1
        assert len(result["pages"]) == 1
    assert sequence == [(OFFICIAL, "/"), (OFFICIAL, "/"), (OFFICIAL, "/linked"),
                        ("www.chinapanda.org.cn", "/"), ("www.chinapanda.org.cn", "/detail")]


def test_official_robots_and_offsite_redirect_are_bounded(tmp_path, monkeypatch):
    original = ResearchWeb._check_robots
    sequence = []

    def check_robots(web, url):
        web.respect_robots = True
        return original(web, url)

    def web(request):
        sequence.append((request.url.host, request.url.path))
        assert request.url.host not in {NEWS, "www.bing.com"}
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nAllow: /")
        if request.url.host == OFFICIAL:
            return httpx.Response(302, headers={"Location": f"https://{NEWS}/outside"})
        return article()

    monkeypatch.setattr(ResearchWeb, "_check_robots", check_robots)
    with TestClient(fixture_app(tmp_path, ledger(tmp_path), web), base_url=ORIGIN) as api:
        open_session(api)
        assert run(api, "official").status_code == 202
        result = api.get(PREFIX).json()["run"]
        assert result["attempts"] == len(sequence) == 5
        assert sequence[:2] == [(OFFICIAL, "/robots.txt"), (OFFICIAL, "/")]
        assert result["failures"] == 1


def test_global_quota_exhaustion_and_unaccepted_start(tmp_path, monkeypatch):
    config = ledger(tmp_path)
    starts = []

    def collect(_, run_id, preset):
        starts.append(run_id)
        return []

    monkeypatch.setattr(GuestCollection, "collect", collect)
    app = fixture_app(tmp_path, config, unexpected)
    with (TestClient(app, base_url=ORIGIN) as first,
          TestClient(app, base_url=ORIGIN, raise_server_exceptions=False) as second):
        session = open_session(first).json()["session"]
        open_session(second)
        assert second.post(PREFIX, json={"preset": "unknown"}).status_code == 422
        assert second.post(PREFIX, json={"preset": "latest"}, headers={SESSION_HEADER: "bogus"}).status_code == 403
        with monkeypatch.context() as patch:
            from fastapi import BackgroundTasks

            def reject(*args):
                raise RuntimeError("fixture scheduling failure")

            patch.setattr(BackgroundTasks, "add_task", reject)
            assert run(second, "latest").status_code == 500
        assert second.get(PREFIX).json()["remaining"] == 100
        for index in range(100):
            browser = first if index % 2 == 0 else second
            response = run(browser, "latest")
            assert response.status_code == 202
            assert response.json()["remaining"] == 99 - index
        assert run(second, "latest").json()["detail"] == "demo_collection_quota_exhausted"
        assert second.get(PREFIX).json()["remaining"] == 0
        assert len(starts) == 100
    with TestClient(fixture_app(tmp_path, config, unexpected), base_url=ORIGIN) as restarted:
        restarted.headers[SESSION_HEADER] = session
        result = restarted.get(PREFIX, params={"run_id": 1}).json()
        assert result["remaining"] == 0 and result["limit"] == 100 and not result["ai_enabled"]
        assert len(result["runs"]) == 50 and result["run"]["events"]


def test_missing_or_unverified_ledger_never_creates_budget(tmp_path):
    bad = GuestConfig(True, tmp_path / "missing.sqlite3", "missing")
    with TestClient(fixture_app(tmp_path, bad, unexpected), base_url=ORIGIN) as api:
        assert api.get(PREFIX).status_code == 503
        assert run(api, "official").status_code == 503
        assert not bad.path.exists()
    config = ledger(tmp_path)
    with TestClient(fixture_app(tmp_path, replace(config, ledger_id="wrong"), unexpected), base_url=ORIGIN) as api:
        assert api.get(PREFIX).status_code == 503
        assert run(api, "official").status_code == 503
    with closing(sqlite3.connect(lock_path(config.path))) as db, db:
        db.execute("UPDATE lease SET ledger_id='wrong'")
    with TestClient(fixture_app(tmp_path, config, unexpected), base_url=ORIGIN) as api:
        assert open_session(api).json()["blocker"] == "demo_collection_storage_unavailable"
        assert run(api, "official").status_code == 503
        assert api.get(PREFIX).json()["remaining"] == 100


def test_guest_cors_is_exact_and_scoped(tmp_path):
    frontend = "https://frontend.example"
    config = replace(ledger(tmp_path), origin=frontend)
    with TestClient(fixture_app(tmp_path, config, unexpected), base_url=ORIGIN) as api:
        preflight = {"Origin": frontend, "Access-Control-Request-Method": "POST",
                     "Access-Control-Request-Headers": f"Content-Type, {SESSION_HEADER}"}
        response = api.options(PREFIX, headers=preflight)
        assert response.status_code == 204
        assert response.headers["Access-Control-Allow-Origin"] == frontend
        assert "Access-Control-Allow-Credentials" not in response.headers
        for origin in ("https://other.example", "https://frontend.example.evil", "http://frontend.example", "null"):
            headers = {"Origin": origin, "Forwarded": f"for=1.2.3.4;host={origin};proto=https",
                       "X-Forwarded-Host": origin.removeprefix("https://")}
            rejected = api.get(PREFIX, headers=headers)
            assert rejected.status_code == 403
            assert "Access-Control-Allow-Origin" not in rejected.headers
            assert api.options(PREFIX, headers={**preflight, **headers}).status_code == 403
        for key, value in (("Access-Control-Request-Method", "DELETE"),
                           ("Access-Control-Request-Headers", "Authorization")):
            assert api.options(PREFIX, headers={**preflight, key: value}).status_code == 403
        assert api.options(PREFIX, headers={**preflight, "Host": "forged.example",
                                            "Origin": "https://forged.example"}).status_code == 400
        assert "Access-Control-Allow-Origin" not in api.options(PREFIX + "/events", headers=preflight).headers
        assert "Access-Control-Allow-Origin" not in api.get("/health", headers={"Origin": frontend}).headers
        assert "session" in api.get(PREFIX, headers={"Origin": frontend, "Sec-Fetch-Site": "cross-site"}).json()
        assert api.get(PREFIX, headers={"Origin": ORIGIN}).status_code == 200


def test_fixed_ledger_id_provisions_matching_ledger_without_restart(tmp_path):
    path = tmp_path / "guest-ledger.sqlite3"
    config = GuestConfig.load({
        "PANDA_DEMO_COLLECTION_ENABLED": "true",
        "PANDA_DEMO_COLLECTION_DB": str(path),
        "PANDA_DEMO_COLLECTION_LEDGER_ID": FIXED_LEDGER_ID,
    })
    # The app starts first; the explicit command provisions the ledger it then reads per request.
    with TestClient(fixture_app(tmp_path, config, unexpected), base_url=ORIGIN) as api:
        assert api.get(PREFIX).status_code == 503
        assert provision(path, FIXED_LEDGER_ID) == FIXED_LEDGER_ID
        status = api.get(PREFIX).json()
        assert status["remaining"] == 100 and status["blocker"] is None
    with closing(sqlite3.connect(path)) as db:
        ledger_id, secret = db.execute("SELECT ledger_id, secret FROM config").fetchone()
    assert ledger_id == FIXED_LEDGER_ID
    assert re.fullmatch(r"[0-9a-f]{64}", secret) and secret != FIXED_LEDGER_ID
    with closing(sqlite3.connect(lock_path(path))) as db:
        assert db.execute("SELECT ledger_id FROM lease").fetchall() == [(FIXED_LEDGER_ID,)]


def test_cli_ledger_id_comes_from_flag_env_or_random(tmp_path, capsys):
    flag_path = tmp_path / "flag.sqlite3"
    assert main(["--ledger-id", FIXED_LEDGER_ID, str(flag_path)],
                {"PANDA_DEMO_COLLECTION_LEDGER_ID": "f" * 32}) == FIXED_LEDGER_ID
    env_path = tmp_path / "env.sqlite3"
    assert main([str(env_path)], {"PANDA_DEMO_COLLECTION_LEDGER_ID": FIXED_LEDGER_ID}) == FIXED_LEDGER_ID
    random_path = tmp_path / "random.sqlite3"
    generated = main([str(random_path)], {})
    assert re.fullmatch(r"[0-9a-f]{32}", generated)
    with closing(sqlite3.connect(random_path)) as db:
        secret = db.execute("SELECT secret FROM config").fetchone()[0]
    out = capsys.readouterr().out
    assert f"ledger_id={FIXED_LEDGER_ID}" in out and f"ledger_id={generated}" in out
    assert secret not in out


@pytest.mark.parametrize("bad", ["", "0" * 31, "0" * 33, "g" * 32, "A" * 32,
                                 "0123456789abcdef0123456789abcdeZ"])
def test_invalid_ledger_id_is_rejected_without_files(tmp_path, bad):
    path = tmp_path / "guest.sqlite3"
    with pytest.raises(ValueError):
        provision(path, bad)
    assert not path.exists() and not lock_path(path).exists()


def test_cli_rejects_invalid_ledger_id_without_files(tmp_path):
    path = tmp_path / "guest.sqlite3"
    with pytest.raises(SystemExit) as stopped:
        main(["--ledger-id", "0123456789ABCDEF0123456789ABCDEF", str(path)], {})
    assert stopped.value.code == 2
    assert not path.exists() and not lock_path(path).exists()


def test_provision_refuses_existing_ledger_file(tmp_path):
    path = tmp_path / "guest.sqlite3"
    provision(path)
    with pytest.raises(FileExistsError):
        provision(path, FIXED_LEDGER_ID)
    assert path.exists() and lock_path(path).exists()
