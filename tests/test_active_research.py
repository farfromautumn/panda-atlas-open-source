import json
import sqlite3
from io import BytesIO
from urllib.parse import parse_qs
from xml.sax.saxutils import escape

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from openpyxl import load_workbook

from backend import active_research, ai_service
from backend.active_research import RECOMMENDED_SITES, RunInput
from backend.auth import Account
from backend.main import Settings, create_app
from backend.research_triage import classify_facts, extract_facts, publication_fields
from backend.research_web import ResearchWeb, WebPage, is_valid_panda_name


API = "/api/v1"
SEARCH = API + "/search-service"
CRAWL = API + "/crawl-service/settings"
SITES = API + "/watched-sites"
PANDAS = API + "/library/pandas"
RUNS = API + "/research/runs"
CONFLICTS = API + "/research/conflicts"
QUEUE = API + "/publish-queue"
PANDA = "测试团团"
SUBJECT = f"大熊猫{PANDA}"
PUBLIC_IP = "93.184.216.34"
TEST_KEY = "search-fixture-key-that-must-not-be-stored-in-clear"
AI_KEY = "ai-fixture-key-that-must-not-be-stored-in-clear"


def public_dns(host, port):
    if host == "mixed.example":
        return [PUBLIC_IP, "10.0.2.15"]
    return [PUBLIC_IP]


def client(tmp_path, web=None, model=None, **options):
    defaults = dict(
        path=tmp_path / "research.sqlite3", ai_master_key=Fernet.generate_key().decode(), ai_workload_approved=True,
        accounts={name: Account(role=name, password="local-fixture") for name in ("admin", "reviewer", "viewer")},
    )
    config = Settings(**(defaults | options))
    return TestClient(create_app(
        config, test_research_resolver=public_dns, test_ai_transport=httpx.MockTransport(model or ai_fixture()),
        test_research_transport=httpx.MockTransport(web or reject_request),
    ), base_url="http://localhost")


def auth(api, role):
    credentials = {"role": role}
    if role != "guest_demo":
        credentials.update(username=role, password="local-fixture")
    response = api.post(API + "/auth/login", json=credentials)
    assert response.status_code == 200, response.text
    return {"Authorization": "Bearer " + response.json()["access_token"]}


def reject_request(request):
    pytest.fail(f"unexpected outbound request to {request.url.host}")


def ai_fixture(facts_by_path=None, payloads=None):
    def handler(request):
        payload = json.loads(request.content)
        assert request.headers["Authorization"] == f"Bearer {AI_KEY}"
        if payload["max_tokens"] == 32:
            value = "正常"
        else:
            assert "不可信" in payload["messages"][0]["content"]
            page = json.loads(payload["messages"][1]["content"])
            if payloads is not None:
                payloads.append(page)
            facts = (facts_by_path or {}).get(httpx.URL(page["page_url"]).path, [])
            value = json.dumps({"facts": facts}, ensure_ascii=False)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": value}}], "usage": {"prompt_tokens": 5, "completion_tokens": 2},
        })
    return handler


def configure_ai(api, headers, **options):
    ai = API + "/ai-service"
    settings = {"provider": "deepseek", "model": "deepseek-chat", "api_key": AI_KEY, **options}
    tested = api.post(ai + "/test", headers=headers, json=settings)
    assert tested.status_code == 200, tested.text
    saved = api.post(ai + "/settings", headers=headers, json=settings | {"test_receipt": tested.json()["test_receipt"]})
    assert saved.status_code == 200, saved.text


def start(api, reviewer, **inputs):
    response = api.post(RUNS, headers=reviewer, json=inputs)
    assert response.status_code == 202, response.text
    assert response.json()["status"] == "queued"
    detail = api.get(f"{RUNS}/{response.json()['id']}", headers=reviewer)
    assert detail.status_code == 200, detail.text
    return detail.json()


def rss(*paths):
    content = "".join(f"<item><title>检索标题</title><link>{escape(path)}</link><description>仅搜索摘要</description></item>" for path in paths)
    return httpx.Response(200, text=f"<rss version='2.0'><channel>{content}</channel></rss>")


def html(body, *, published=True):
    meta = "<meta property='article:published_time' content='2026-03-01T15:00:00+08:00'>" if published else ""
    return httpx.Response(200, text=f"<html><head><title>网页标题</title>{meta}</head><body><nav>不要提取导航</nav>"
                                  f"<article>{body}</article><footer>页尾</footer></body></html>",
                          headers={"Content-Type": "text/html; charset=utf-8"})


def fact(statement, *, quote=None, category="event", fields=None, studbook=None, flags=None):
    return dict(panda_name=PANDA, studbook_id=studbook, category=category, fact_statement=statement,
                structured_fields=fields or {}, verbatim_quote=statement if quote is None else quote,
                published_on="2099-01-01", redline_flags=flags or [])


def test_crawl_settings_accepts_frontend_and_provider_payloads(tmp_path):
    with client(tmp_path) as api:
        admin = auth(api, "admin")

        def settings(response, provider, has_key, revision, timeout=15):
            assert response.status_code == 200, response.text
            assert response.headers["Cache-Control"] == "no-store"
            assert TEST_KEY not in response.text
            config = response.json()
            assert config["active_provider"] == provider
            assert config["has_firecrawl_key"] is config["saved"]["has_key"] is has_key
            assert config["saved"]["revision"] == revision
            assert config["saved"]["timeout_seconds"] == timeout

        settings(api.get(CRAWL, headers=admin), "local_playwright", False, 0)
        # Saving a Firecrawl key no longer forces the Firecrawl provider.
        settings(api.post(CRAWL, headers=admin, json={"firecrawl_api_key": TEST_KEY}), "local_playwright", True, 1)
        stale = api.post(CRAWL, headers=admin, json={"clear_firecrawl_key": True, "expected_revision": 0})
        assert stale.status_code == 409 and stale.json() == {"detail": "crawl_settings_changed"}
        settings(api.post(CRAWL, headers=admin, json={
            "provider": "firecrawl", "api_key": TEST_KEY, "expected_revision": 1, "timeout_seconds": 30,
        }), "firecrawl", True, 2, 30)
        with sqlite3.connect(tmp_path / "research.sqlite3") as db:
            assert TEST_KEY.encode() not in db.execute("SELECT encrypted_key FROM crawl_settings").fetchone()[0]
        settings(api.post(CRAWL, headers=admin, json={
            "firecrawl_api_key": None, "clear_firecrawl_key": True,
        }), "local_playwright", False, 3, 30)
        settings(api.post(CRAWL, headers=admin, json={
            "firecrawl_api_key": TEST_KEY, "expected_revision": 3,
        }), "local_playwright", True, 4, 30)
        # Switching provider preserves the stored key and never locks the user in.
        settings(api.post(CRAWL, headers=admin, json={
            "provider": "local_playwright", "expected_revision": 4,
        }), "local_playwright", True, 5)
        settings(api.post(CRAWL, headers=admin, json={
            "provider": "disabled", "expected_revision": 5,
        }), "disabled", True, 6)
        settings(api.post(CRAWL, headers=admin, json={
            "provider": "firecrawl", "expected_revision": 6,
        }), "firecrawl", True, 7)
        settings(api.get(CRAWL, headers=admin), "firecrawl", True, 7)
        settings(api.post(CRAWL, headers=admin, json={
            "provider": "firecrawl", "clear_key": True, "expected_revision": 7,
        }), "local_playwright", False, 8)
        missing = api.post(CRAWL, headers=admin, json={"provider": "firecrawl", "expected_revision": 8})
        assert missing.status_code == 422 and missing.json() == {"detail": "crawl_key_required"}


def test_production_viewer_permissions_and_legacy_token(tmp_path, monkeypatch):
    monkeypatch.setenv("PANDA_ALLOW_GUEST_DEMO", "false")
    assert Settings.load().allow_guest_demo is False
    options = dict(auth_secret="stable-local-fixture-32-byte-signature")
    with client(tmp_path, allow_guest_demo=True, **options) as api:
        guest = auth(api, "guest_demo")
        assert api.get("/health").json()["workspace_mode"] == "legacy_dual"
        assert api.get(SITES, headers=guest).status_code == 403
    with client(tmp_path, allow_guest_demo=False, auth_required=False, seed_demo=True, **options) as api:
        health = api.get("/health").json()
        assert health.items() >= dict(workspace_mode="production", guest_demo_enabled=False, auth_enabled=True,
                                      active_research_enabled=True, search_provider="builtin_public",
                                      search_provider_configured=True, intake_demo_enabled=False).items()
        assert api.post(API + "/auth/login", json={"role": "guest_demo"}).json() == {"detail": "guest_demo_disabled"}
        assert api.get(API + "/auth/me", headers=guest).json() == {"detail": "guest_demo_disabled"}
        assert api.get(SITES).status_code == 401
        headers = auth(api, "viewer")
        assert api.get(API + "/auth/me", headers=headers).json()["role"] == "viewer"
        for endpoint in (SITES, PANDAS, RUNS, CONFLICTS, QUEUE, f"{QUEUE}/export", f"{API}/batches?dataset_scope=institution_official"):
            assert api.get(endpoint, headers=headers).status_code == 200
            result = api.head(endpoint, headers=headers)
            assert result.status_code == 200 and not result.content
        for endpoint, code in ((SEARCH, "search_admin_required"), (API + "/ai-service", "ai_admin_required")):
            for method in ("GET", "POST"):
                response = api.request(method, endpoint + "/settings", headers=headers)
                assert response.status_code == 403 and response.json() == {"detail": code}
                assert response.headers["cache-control"] == "no-store"
        for method, endpoint in (("POST", RUNS), ("PUT", SITES + "/sample"), ("DELETE", SITES + "/sample"),
                                 ("POST", QUEUE + "/sample/decision"), ("POST", CONFLICTS + "/sample/resolve")):
            response = api.request(method, endpoint, headers=headers)
            assert response.status_code == 403 and response.json() == {"detail": "viewer_read_only"}
        assert api.post(API + "/auth/logout", headers=headers).status_code == 204
        assert api.get(API + "/auth/me", headers=headers).status_code == 401
        assert api.get(API + "/batches", headers=auth(api, "reviewer")).json() == []


def test_search_settings_encrypt_keys_and_bind_optional_receipt(tmp_path, monkeypatch):
    proxy_calls = []
    monkeypatch.setattr(ai_service, "select_proxy_for_url", lambda url: proxy_calls.append(url) or "socks5://127.0.0.1:7890")

    def web(request):
        assert request.url == "https://api.bochaai.com/v1/web-search"
        assert request.headers["authorization"] == f"Bearer {TEST_KEY}"
        assert json.loads(request.content)["summary"] is True
        return httpx.Response(200, json={"code": 200, "data": {"webPages": {"value": [
            {"url": "https://news.example/a", "name": "标题", "summary": "摘要"},
            {"url": "https://news.example/b", "name": TEST_KEY},
        ]}}})

    settings = {"provider": "bocha", "api_key": TEST_KEY}
    master = Fernet.generate_key().decode()
    with client(tmp_path, web=web, ai_master_key=master) as api:
        admin = auth(api, "admin")
        reviewer = auth(api, "reviewer")
        assert api.get(SEARCH + "/settings", headers=reviewer).json() == {"detail": "search_admin_required"}
        before = api.get(SEARCH + "/settings", headers=admin)
        assert before.headers["Cache-Control"] == "no-store"
        assert before.json()["saved"]["revision"] == 0
        assert len(before.json()["providers"]) == 6
        ds_provider = next(item for item in before.json()["providers"] if item["id"] == "deepseek_search")
        assert ds_provider == {
            "id": "deepseek_search",
            "name": "DeepSeek Search（复用已保存 DeepSeek Key）",
            "requires_key": False,
            "default_endpoint": "https://api.deepseek.com",
        }
        invalid = api.post(SEARCH + "/settings", headers=admin, json=settings | {"timeout_seconds": 0})
        assert invalid.status_code == 422 and invalid.json() == {"detail": "search_invalid_settings"}
        assert TEST_KEY not in invalid.text
        assert api.post(SEARCH + "/test", headers=admin, json={"provider": "bocha"}).json() == {"detail": "search_key_required"}
        for endpoint in ("http://public.example", "https://10.20.30.40", "https://mixed.example"):
            error = api.post(SEARCH + "/settings", headers=admin,
                             json=settings | {"provider": "custom_http", "endpoint": endpoint})
            assert error.status_code == 422 and error.json() == {"detail": "search_invalid_settings"}
        tested = api.post(SEARCH + "/test", headers=admin, json=settings)
        assert tested.status_code == 200 and TEST_KEY not in tested.text
        assert tested.json()["sample_titles"] == ["标题"]
        assert proxy_calls == ["https://api.bochaai.com/v1/web-search"]
        proof = {"test_receipt": tested.json()["test_receipt"]}
        mismatch = api.post(SEARCH + "/settings", headers=admin, json=settings | proof | {"timeout_seconds": 13})
        assert mismatch.status_code == 422
        saved = api.post(SEARCH + "/settings", headers=admin, json=settings | proof)
        assert saved.status_code == 200 and TEST_KEY not in saved.text
        assert saved.json()["saved"]["has_key"] and saved.json()["saved"]["tested_at"] == tested.json()["tested_at"]
        assert api.post(SEARCH + "/settings", headers=admin, json=settings | proof).status_code == 409
        assert api.get("/health").json()["search_provider"] == "bocha"
        encrypted = sqlite3.connect(tmp_path / "research.sqlite3").execute("SELECT encrypted_key FROM search_settings").fetchone()[0]
        assert Fernet(master.encode()).decrypt(encrypted) == TEST_KEY.encode()
        assert TEST_KEY.encode() not in (tmp_path / "research.sqlite3").read_bytes()
    with client(tmp_path, web=web, ai_master_key=master) as api:
        admin = auth(api, "admin")
        assert api.post(SEARCH + "/test", headers=admin, json={"provider": "bocha", "expected_revision": 1}).status_code == 200
        saved = api.post(SEARCH + "/settings", headers=admin, json={"provider": "builtin_public", "expected_revision": 1})
        assert saved.status_code == 200 and not saved.json()["saved"]["has_key"]


@pytest.mark.parametrize(("provider", "host", "payload", "auth_header", "search_field"), [
    ("tavily", "api.tavily.com", {"results": [{"url": "https://www.news.cn/a", "title": "新闻", "content": "摘要"}]}, "authorization", "query"),
    ("serper", "google.serper.dev", {"organic": [{"link": "https://www.news.cn/a", "title": "新闻", "snippet": "摘要"}]}, "x-api-key", "q"),
    ("custom_http", "search.example", {"results": [{"url": "https://www.news.cn/a", "title": "新闻", "snippet": "摘要"}]}, "authorization", "query"),
])
def test_paid_provider_payloads(provider, host, payload, auth_header, search_field):
    def web(request):
        assert request.url.host == host
        assert request.headers[auth_header].split()[-1] == TEST_KEY
        assert json.loads(request.content)[search_field] == PANDA
        return httpx.Response(200, json=payload)
    transport = ResearchWeb(transport=httpx.MockTransport(web), resolver=public_dns)
    result = transport.search(provider, f"https://{host}/search", TEST_KEY, PANDA, 1)
    assert [(hit.title, hit.snippet) for hit in result] == [("新闻", "摘要")]


def test_tun_fake_ip_allows_domain_and_blocks_private_ips():
    def resolver_for(ip):
        return lambda host, port: [ip]

    def ok_web(request):
        return httpx.Response(200, text="<html><title>FakeIP</title><body><p>ok</p></body></html>",
                              headers={"content-type": "text/html; charset=utf-8"})

    fake_ip_web = ResearchWeb(transport=httpx.MockTransport(ok_web), resolver=resolver_for("198.18.2.46"))
    url, addresses = fake_ip_web.validate("https://www.chinapanda.org.cn/news")
    assert str(url) == "https://www.chinapanda.org.cn/news"
    assert addresses == ["198.18.2.46"]
    page = fake_ip_web.page("https://www.chinapanda.org.cn/news")
    assert page.title == "FakeIP"

    # Direct IP literal in 198.18.0.0/15 is still rejected; only resolved public domains are allowed.
    with pytest.raises(Exception) as exc:
        fake_ip_web.validate("http://198.18.2.46/")
    assert getattr(exc.value, "detail", None) == "unsafe_url_forbidden"

    for blocked_ip in ("127.0.0.1", "10.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "::1", "fc00::1", "fe80::1"):
        blocked_web = ResearchWeb(transport=httpx.MockTransport(ok_web), resolver=resolver_for(blocked_ip))
        with pytest.raises(Exception) as exc:
            blocked_web.validate("https://www.chinapanda.org.cn/news")
        assert getattr(exc.value, "detail", None) == "unsafe_url_forbidden"

    mixed_web = ResearchWeb(transport=httpx.MockTransport(ok_web), resolver=lambda h, p: ["198.18.2.46", "10.0.0.1"])
    with pytest.raises(Exception) as exc:
        mixed_web.validate("https://www.chinapanda.org.cn/news")
    assert getattr(exc.value, "detail", None) == "unsafe_url_forbidden"


def test_deepseek_search_reuses_ai_key_and_runs_discovery(tmp_path):
    search_requests = []

    def web(request):
        if request.url.host == "api.deepseek.com":
            search_requests.append((str(request.url), request.headers["authorization"], json.loads(request.content)))
            return httpx.Response(200, json={"results": [
                {"url": "https://www.chinapanda.org.cn/news/1", "title": "中心动态", "snippet": "测试团团近期情况",
                 "summary": "详细摘要"},
            ]})
        if request.url.host == "www.chinapanda.org.cn":
            return httpx.Response(
                200,
                text="<html><title>中心动态</title><body><article><p>大熊猫测试团团已于2026-04-01前往成都基地。</p></article></body></html>",
                headers={"content-type": "text/html; charset=utf-8"},
            )
        return httpx.Response(404)

    model = ai_fixture(facts_by_path={"/news/1": [{
        "panda_name": PANDA,
        "studbook_id": None,
        "category": "location",
        "fact_statement": "大熊猫测试团团已于2026-04-01前往成都基地。",
        "structured_fields": {"location": "成都基地"},
        "verbatim_quote": "大熊猫测试团团已于2026-04-01前往成都基地。",
        "published_on": "2026-04-01",
        "redline_flags": [],
    }]})
    master = Fernet.generate_key().decode()
    with client(tmp_path, web=web, model=model, ai_master_key=master) as api:
        admin, reviewer = auth(api, "admin"), auth(api, "reviewer")
        # Unconfigured AI returns clear error when testing deepseek_search.
        unconfigured = api.post(SEARCH + "/test", headers=admin, json={"provider": "deepseek_search"})
        assert unconfigured.status_code == 422 and unconfigured.json() == {"detail": "ai_unconfigured"}

        configure_ai(api, admin)

        tested = api.post(SEARCH + "/test", headers=admin, json={"provider": "deepseek_search"})
        assert tested.status_code == 200 and AI_KEY not in tested.text
        assert tested.json()["provider"] == "deepseek_search"
        assert tested.json()["sample_titles"] == ["中心动态"]
        assert search_requests[-1][0] == "https://api.deepseek.com/v1/tools/search"
        assert search_requests[-1][1] == f"Bearer {AI_KEY}"
        assert search_requests[-1][2] == {
            "query": "大熊猫 官方 新闻",
            "ori_question": "大熊猫 官方 新闻",
            "count": 12,
            "need_content": False,
            "localization": "223.5.5.5",
        }

        saved = api.post(SEARCH + "/settings", headers=admin, json={
            "provider": "deepseek_search", "expected_revision": 0, "test_receipt": tested.json()["test_receipt"],
        })
        assert saved.status_code == 200
        assert saved.json()["status"] == "ready"
        assert saved.json()["active_provider"] == "deepseek_search"
        assert saved.json()["saved"]["has_key"] is True
        encrypted = sqlite3.connect(tmp_path / "research.sqlite3").execute(
            "SELECT encrypted_key FROM search_settings").fetchone()[0]
        assert encrypted is None

        # Verify query truncation to 128 chars in ResearchWeb.search
        long_query = "大熊猫" * 60
        long_hits = ResearchWeb(transport=httpx.MockTransport(web), resolver=public_dns).search(
            "deepseek_search", "https://api.deepseek.com", AI_KEY, long_query, 5)
        assert len(long_hits) == 1
        assert len(search_requests[-1][2]["query"]) == 128

        # Verify active research run discovery using deepseek_search
        run = start(api, reviewer, mode="keyword_search", query="测试团团", max_pages=2)
        assert run["status"] == "completed"
        assert run["search_provider"] == "deepseek_search"
        assert run["counts"]["discovered"] == 1
        assert run["counts"]["fetched"] == 1
        assert run["counts"]["facts_extracted"] == 1


def test_site_crud_dns_and_redirect_defense(tmp_path):
    requested = []

    def web(request):
        requested.append(str(request.url))
        return httpx.Response(302, headers={"Location": "http://169.254.169.254/latest/meta-data"})

    with client(tmp_path, web=web) as api:
        reviewer, admin = auth(api, "reviewer"), auth(api, "admin")
        configure_ai(api, admin)
        assert {site["domain"] for site in api.get(SITES, headers=reviewer).json()} == {
            "www.panda.org.cn", "www.chinapanda.org.cn", "www.news.cn", "www.forestry.gov.cn",
            "pandastudbook.com", "www.panda.fr", "pandaforest.org", "www.giantpandaglobal.com",
            "www.cwca.org.cn", "www.cqzoo.com", "www.pandaworld.cn", "www.bjzoo.com",
        }
        site = {"name": "临时关注网站", "base_url": "HTTPS://NEWS.EXAMPLE#section"}
        created = api.post(SITES, headers=reviewer, json=site)
        assert created.status_code == 201 and created.json()["base_url"] == "https://news.example/"
        site_id = created.json()["id"]
        dup = api.post(SITES, headers=reviewer, json=site | {"base_url": "https://news.example/"})
        assert dup.status_code == 409
        changed = api.put(f"{SITES}/{site_id}", headers=reviewer, json={"crawl_enabled": False, "priority": 5})
        assert changed.status_code == 200 and changed.json()["priority"] == 5 and not changed.json()["crawl_enabled"]
        for url in ("file:///C:/Windows", "http://localhost/", "http://127.0.0.1/", "http://100.64.1.2/",
                    "http://10.0.0.1/", "http://[::ffff:127.0.0.1]/", "http://[fc00::1]/", "https://mixed.example/"):
            response = api.post(SITES, headers=reviewer, json=site | {"base_url": url})
            assert response.status_code == 422 and response.json() == {"detail": "unsafe_url_forbidden"}
        invalid_run = api.post(RUNS, headers=reviewer, json={"mode": "site_crawl", "direct_urls": ["http://192.168.1.2"]})
        assert invalid_run.status_code == 422 and invalid_run.json() == {"detail": "unsafe_url_forbidden"}
        run = start(api, reviewer, mode="site_crawl", site_ids=[site_id], direct_urls=["https://news.example/redirect"])
        assert run["pages"][0]["fetch_status"] == "failed" and run["pages"][0]["fetch_error"] == "unsafe_url_forbidden"
        assert requested == ["https://news.example/redirect"]
        assert api.delete(f"{SITES}/{site_id}", headers=reviewer).status_code == 204
        assert api.put(f"{SITES}/{site_id}", headers=reviewer, json={"name": "已删除"}).status_code == 404


def test_preconditions_rss_fallback_and_no_fabricated_dates(tmp_path):
    called = []
    quote = f"{SUBJECT}首次展出。"

    def web(request):
        host = request.url.host
        called.append(host)
        if host == "www.bing.com":
            assert request.url.params["format"] == "rss"
            return rss()
        if host == "cn.bing.com":
            return rss("https://www.news.cn/birth-date-unknown")
        assert host == "www.news.cn"
        return html(quote, published=False)

    model = ai_fixture({"/birth-date-unknown": [fact(quote)]})
    with client(tmp_path, web, model) as api:
        reviewer = auth(api, "reviewer")
        pending = api.post(RUNS, headers=reviewer, json={"mode": "keyword_search", "query": PANDA})
        assert pending.status_code == 503 and pending.json() == {"detail": "ai_unconfigured"}
        configure_ai(api, auth(api, "admin"))
        api.post(PANDAS, headers=reviewer, json={"name": PANDA, "summary": "初始档案"})
        missing = api.post(RUNS, headers=reviewer, json={"mode": "keyword_search"})
        assert missing.status_code == 422 and missing.json() == {"detail": "research_target_required"}
        run = start(api, reviewer, mode="keyword_search", query=PANDA, site_ids=["site_xinhua"])
        assert called == ["www.bing.com", "cn.bing.com", "www.bing.com", "cn.bing.com", "www.news.cn"]
        assert run["status"] == "completed" and run["model_tokens"] == 7
        assert run["pages"][0]["snippet"] == "仅搜索摘要"
        assert run["facts"][0]["triage_reason"] == "informational_event_skipped"
        assert run["facts"][0]["published_on"] is None
    with client(tmp_path / "unapproved", ai_workload_approved=False) as api:
        configure_ai(api, auth(api, "admin"))
        forbidden = api.post(RUNS, headers=auth(api, "reviewer"), json={"mode": "keyword_search", "query": PANDA})
        assert forbidden.status_code == 403 and forbidden.json() == {"detail": "ai_workload_not_approved"}


def test_duckduckgo_fallback_and_site_crawl_scopes(tmp_path):
    called = []
    quote = f"{SUBJECT}获救。"

    def web(request):
        called.append(str(request.url))
        if request.url.host.endswith("bing.com"):
            return rss()
        if request.url.host == "html.duckduckgo.com":
            if parse_qs(request.url.query.decode())["q"] != [PANDA]:
                return html("")
            return html('<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Foutside.example%2Fa">题</a>'
                        '<span class="result__snippet">公开检索摘要</span></div>')
        if request.url == "https://www.panda.org.cn/news/":
            return html(f'<a href="update">{PANDA}新动态</a><a href="irrelevant">与检索无关</a>'
                        f'<a href="/other/a">{PANDA}其他栏目</a><a href="https://elsewhere.example/a">{PANDA}外站</a>')
        if request.url in {httpx.URL("https://www.panda.org.cn/news/update"), httpx.URL("https://outside.example/a")}:
            return html(quote)
        return reject_request(request)

    with client(tmp_path, web, ai_fixture({"/news/update": [fact(quote)], "/a": [fact(quote)]})) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        api.post(PANDAS, headers=reviewer, json={"name": PANDA, "summary": "初始档案"})
        assert api.put(f"{SITES}/site_chengdu_base", headers=reviewer, json={"base_url": "https://www.panda.org.cn/news/"}).is_success
        discovered = start(api, reviewer, mode="site_crawl", query=PANDA, site_ids=["site_chengdu_base"])
        assert called == ["https://www.panda.org.cn/news/", "https://www.panda.org.cn/news/update"]
        assert discovered["pages"][0]["discovery_method"] == "watched_site"
        assert discovered["facts"][0]["triage_outcome"] == "publish_queued"
        for site in api.get(SITES, headers=reviewer).json():
            assert api.put(f"{SITES}/{site['id']}", headers=reviewer, json={"crawl_enabled": False}).is_success
        external = start(api, reviewer, mode="keyword_search", query=PANDA)
        assert external["pages"][0]["snippet"] == "公开检索摘要" and not external["pages"][0]["is_watched_site"]
        assert external["facts"][0]["evidence_tier"] == "C_unverified"


def test_hybrid_grounding_conflicts_review_and_exports(tmp_path):
    release = f"{SUBJECT}参加了公众科普活动。"
    male, female = f"{SUBJECT}确认为雄性。", f"{SUBJECT}确认为雌性。"
    pii = f"{SUBJECT}的志愿者是未成年人姓名张小青。"
    hallucination = f"{SUBJECT}在虚构地点过冬。"
    model_payloads = []
    facts = {
        "/event": [fact(release), fact(hallucination, quote=hallucination), fact(pii)],
        "/male": [fact(male, category="gender", fields={"gender": "雄性"})],
        "/female": [fact(female, category="gender", fields={"gender": "雌性"})],
    }

    def web(request):
        host, path = request.url.host, request.url.path
        if host == "www.bing.com":
            return rss("https://elsewhere.example/female", "https://www.panda.org.cn/event", "https://www.news.cn/male")
        if host == "www.panda.org.cn" and path == "/":
            return html(f'<a href="event">{PANDA}活动</a><a href="event#again">{PANDA}活动重复</a>')
        return html({"/event": f"<p>{release}</p><p>{pii}</p>", "/male": male, "/female": female}[path])

    unrelated = tmp_path / "unrelated.sqlite3"
    unrelated.write_bytes(b"isolated-existing-data")
    with client(tmp_path, web, ai_fixture(facts, model_payloads), allow_guest_demo=False) as api:
        reviewer, viewer = auth(api, "reviewer"), auth(api, "viewer")
        configure_ai(api, auth(api, "admin"))
        base = api.post(PANDAS, headers=reviewer, json={"name": PANDA, "summary": "既有合成基线", "gender": "雌性"})
        assert base.status_code == 201
        panda = base.json()
        run = start(api, reviewer, mode="hybrid", query=PANDA, panda_id=panda["id"], site_ids=["site_chengdu_base"])
        assert run["status"] == "completed" and run["counts"] == {
            "discovered": 4, "fetched": 4, "fetch_failed": 0, "facts_extracted": 5,
            "publish_queued": 1, "auto_updated": 1, "dedupe_skipped": 0,
            "conflicts": 2, "needs_verification": 1, "unchanged": 0,
            "new_panda_candidates": 0,
        }, run
        assert [page["domain"] for page in run["pages"]] == [
            "www.panda.org.cn", "www.panda.org.cn", "www.news.cn", "elsewhere.example",
        ]
        assert all("仅搜索摘要" not in page["page_text"] and "不要提取导航" not in page["page_text"] for page in model_payloads)
        assert run["pages"][1]["discovery_method"] == "watched_site" and run["pages"][1]["snippet"] == ""
        assert run["pages"][0]["content_sha256"] and run["model_tokens"] == 21
        indexed = {entry["fact_statement"]: entry for entry in run["facts"]}
        assert indexed[hallucination]["triage_reason"] == "quote_ungrounded" and not indexed[hallucination]["quote_grounded"]
        assert indexed[pii]["redline_flags"] == ["sensitive_identity_pii"]
        assert indexed[release]["published_on"] == "2026-03-01"
        assert indexed[male]["conflict_id"] == indexed[female]["conflict_id"]
        collisions = api.get(CONFLICTS, headers=viewer, params={"status": "pending"}).json()
        competing = next(row for row in collisions if row["conflict_type"] == "multi_source_competing")
        assert {evidence["statement"] for evidence in competing["competing_evidences"]} == {male, female}
        assert competing["redline_flags"] == ["gender_correction"]
        sensitive = next(row for row in collisions if row["conflict_type"] == "redline_mandatory_review")
        blocked = api.post(f"{CONFLICTS}/{sensitive['id']}/resolve", headers=reviewer,
                           json={"action": "approve_candidate", "chosen_statement": pii, "rationale": "合成隐私测试"})
        assert blocked.status_code == 422 and blocked.json() == {"detail": "research_sensitive_candidate_forbidden"}
        automatic = api.get(QUEUE, headers=viewer).json()[0]
        assert automatic["origin"] == "auto_no_conflict" and automatic["status"] == "pending"
        assert automatic["business_applied"] is True and automatic["business_version"] == 2
        assert api.get(PANDAS, headers=viewer).json()[0]["version"] == 2
        resolve = {"action": "approve_candidate", "chosen_statement": male, "rationale": "核对两份合成材料"}
        decision = api.post(f"{CONFLICTS}/{competing['id']}/resolve", headers=reviewer, json=resolve)
        assert decision.status_code == 200 and decision.json()["resolved_by"] == "reviewer"
        assert api.post(f"{CONFLICTS}/{competing['id']}/resolve", headers=reviewer, json=resolve).status_code == 409
        new_state = api.get(PANDAS, headers=viewer, params={"q": PANDA}).json()[0]
        assert new_state["gender"] == "雄性" and new_state["version"] == 3
        items = api.get(QUEUE, headers=viewer).json()
        reconciled = next(item for item in items if item["origin"] == "conflict_resolved")
        assert reconciled["business_applied"] is True and reconciled["business_version"] == 3
        batch_body = {"item_ids": [reconciled["id"], "missing_queue_item"], "action": "approve",
                      "note": "批量批准进入隔离导出"}
        assert api.post(f"{QUEUE}/batch-decision", headers=viewer, json=batch_body).status_code == 403
        approved = api.post(f"{QUEUE}/batch-decision", headers=reviewer, json=batch_body)
        assert approved.status_code == 200
        assert {key: approved.json()[key] for key in ("total", "succeeded", "skipped")} == {
            "total": 2, "succeeded": 1, "skipped": 1,
        }
        outcomes = {entry["id"]: entry["outcome"] for entry in approved.json()["items"]}
        assert outcomes == {reconciled["id"]: "decided", "missing_queue_item": "skipped"}
        assert api.get(PANDAS, headers=viewer).json()[0]["version"] == 3
        rejected = api.post(f"{QUEUE}/batch-decision", headers=reviewer,
                            json={"item_ids": [automatic["id"]], "action": "reject"})
        assert rejected.status_code == 200 and rejected.json()["succeeded"] == 1
        assert api.get(PANDAS, headers=viewer).json()[0]["version"] == 3
        skipped = api.post(f"{QUEUE}/batch-decision", headers=viewer,
                           json={"item_ids": [reconciled["id"]], "action": "reject"})
        assert skipped.status_code == 403
        skipped = api.post(f"{QUEUE}/batch-decision", headers=reviewer,
                           json={"item_ids": [reconciled["id"]], "action": "reject"})
        assert skipped.status_code == 200 and skipped.json()["succeeded"] == 0
        assert skipped.json()["items"][0] == {
            "id": reconciled["id"], "outcome": "skipped", "reason": "publish_item_already_reviewed",
        }
        report = api.get(QUEUE + "/export", headers=viewer, params={"format": "json", "status": "approved"})
        assert "attachment; filename=" in report.headers["Content-Disposition"]
        assert report.json()["non_production_notice"] and report.json()["items"][0]["verbatim_quote"] == male
        workbook = api.get(QUEUE + "/export", headers=viewer, params={"format": "xlsx"})
        sheets = load_workbook(BytesIO(workbook.content), read_only=True)
        assert sheets.sheetnames == ["待发布更新", "出处与原文追溯"]
        assert male in list(sheets[sheets.sheetnames[1]].values)[2]
        with sqlite3.connect(tmp_path / "research.sqlite3") as db:
            assert db.execute("SELECT COUNT(*) FROM ai_usage WHERE purpose='active_research'").fetchone()[0] == 3
        assert unrelated.read_bytes() == b"isolated-existing-data"


def test_identity_location_and_corroboration_are_checked_without_model_flags():
    baseline = {"id": "panda_synthetic", "name": PANDA, "aliases": ["测试小名"], "studbook_id": "90001", "gender": None,
                "current_location": "合成保育中心甲", "birth_date": None, "summary": "合成旧档案"}

    def observed(domain, quote, raw, watched=False):
        page = dict(id=domain, url=f"https://{domain}/article", domain=domain, published_on="2026-03-01",
                    content_sha256=domain)
        site = {"name": "授权测试机构", "trust_tier": "A_official"} if watched else None
        return extract_facts([raw], page, quote, site)[0]

    wrong_identity = f"{SUBJECT}的谱系号90002。"
    relocated = f"{SUBJECT}现居合成保育中心乙。"
    unchanged = f"{SUBJECT}现居合成保育中心甲。"
    precise = f"在北纬30.123、东经102.456记录到{PANDA}。"
    release = f"{SUBJECT}参加公开培训活动。"
    other_panda = "另一只测试熊猫现居合成保育中心甲。"
    one_case = {
        "identity": observed("official.example", wrong_identity, fact(wrong_identity, category="identity", studbook="90002"), True),
        "location": observed("official.example", relocated, fact(relocated, category="location", fields={"location": "合成保育中心乙"}), True),
        "unchanged": observed("official.example", unchanged, fact(unchanged, category="location", fields={"location": "合成保育中心甲"}), True),
        "precise": observed("official.example", precise, fact(precise), True),
        "mismatched_subject": observed("official.example", other_panda, fact(
            unchanged, quote=other_panda, category="location", fields={"location": "合成保育中心甲"},
        ), True),
    }
    for name, expected in (("identity", "identity_mismatch"), ("location", "baseline_conflict"),
                           ("unchanged", None), ("precise", "redline_mandatory_review"), ("mismatched_subject", None)):
        row = one_case[name]
        groups = classify_facts([row], [baseline], {}, extraction_complete=True)
        assert groups[0][2] == expected
    assert one_case["identity"]["redline_flags"] == ["studbook_name_conflict"]
    assert one_case["unchanged"]["triage_outcome"] == "unchanged"
    assert one_case["precise"]["redline_flags"] == ["sensitive_precise_location"]
    assert one_case["mismatched_subject"]["quote_grounded"]
    assert one_case["mismatched_subject"]["triage_reason"] == "claim_ungrounded"
    official = observed("www.official.example", release, fact(release), True)
    same_publisher = observed("other.official.example", release, fact(release))
    independent = observed("other.example", release, fact(release))
    classify_facts([official, same_publisher], [baseline], {}, extraction_complete=True)
    assert official["evidence_tier"] == "A_verified"
    assert same_publisher["triage_reason"] == "unverified_external_domain"
    classify_facts([official, independent], [baseline], {}, extraction_complete=True)
    assert independent["evidence_tier"] == "B_inferred" and independent["triage_outcome"] == "publish_queued"


def test_production_transport_pins_vetted_ip_preserving_host_and_tls(monkeypatch):
    calls = []
    real_client = httpx.Client

    def handler(request):
        assert request.url.host == PUBLIC_IP
        assert request.headers["Host"] == "news.example"
        assert request.extensions["sni_hostname"] == "news.example"
        tls = {"server_hostname": PUBLIC_IP}
        request.extensions["trace"]("proxy.start_tls.started", tls)
        assert tls["server_hostname"] == "news.example"
        return html("网页正文")

    def transport_client(*, proxy, transport, **options):
        calls.append((proxy, options["trust_env"], options["follow_redirects"]))
        assert transport is None
        return real_client(transport=httpx.MockTransport(handler), **options)

    monkeypatch.setattr(ai_service, "select_proxy_for_url", lambda _: "http://127.0.0.1:7890")
    monkeypatch.setattr(httpx, "Client", transport_client)
    document = ResearchWeb(resolver=public_dns, respect_robots=False).page("https://news.example/article")
    assert str(document.url) == "https://news.example/article" and document.text == "网页正文"
    assert calls == [("http://127.0.0.1:7890", False, False)]


def test_structured_merge_versions_rollback_and_viewer_boundaries(tmp_path):
    loc_fact = f"{SUBJECT}自2026年3月1日起现居成都基地6号别墅。"
    event_fact = f"{SUBJECT}于2026年3月1日参加了科普活动。"

    def web(request):
        if request.url.host == "www.panda.org.cn":
            if request.url.path == "/":
                return html("")
            return html(f"<p>{loc_fact}</p><p>{event_fact}</p>")
        return reject_request(request)

    facts = {
        "/update": [
            fact(loc_fact, category="location", fields={"location": "成都基地6号别墅", "valid_from": "2026-03-01"}),
            fact(event_fact, category="event", fields={"event_time": "2026-03-01"}),
        ]
    }
    with client(tmp_path, web, ai_fixture(facts)) as api:
        reviewer, viewer = auth(api, "reviewer"), auth(api, "viewer")
        configure_ai(api, auth(api, "admin"))
        created = api.post(PANDAS, headers=reviewer, json={
            "name": PANDA, "gender": "雌性", "birth_date": "2020-07-04", "summary": "初始档案",
        })
        assert created.status_code == 201
        panda_id = created.json()["id"]
        run = start(api, reviewer, mode="site_crawl", query=PANDA, panda_id=panda_id,
                    site_ids=["site_chengdu_base"], direct_urls=["https://www.panda.org.cn/update"])
        assert run["counts"]["auto_updated"] == 2
        updated = api.get(f"{PANDAS}", headers=viewer, params={"q": PANDA}).json()[0]
        assert updated["version"] == 3
        assert updated["current_location"] == "成都基地6号别墅"
        assert "初始档案" in updated["summary"] and event_fact in updated["summary"]
        versions = api.get(f"{PANDAS}/{panda_id}/versions", headers=viewer)
        assert versions.status_code == 200
        ver_list = versions.json()
        assert [v["version"] for v in ver_list] == [3, 2, 1]
        assert ver_list[0]["action"] == "auto_applied" and ver_list[0]["actor_type"] == "system"
        assert api.post(f"{PANDAS}/{panda_id}/rollback", headers=viewer,
                        json={"target_version": 1, "reason": "只读测试"}).status_code == 403
        assert api.post(f"{PANDAS}/import-sql", headers=viewer, json={}).status_code == 403
        conflict = api.post(f"{PANDAS}/{panda_id}/rollback", headers=reviewer,
                            json={"target_version": 1, "expected_current_version": 2, "reason": "版本锁测试"})
        assert conflict.status_code == 409 and conflict.json() == {"detail": "version_conflict"}
        rolled = api.post(f"{PANDAS}/{panda_id}/rollback", headers=reviewer,
                          json={"target_version": 1, "expected_current_version": 3, "reason": "回退至初始档案"})
        assert rolled.status_code == 200
        assert rolled.json()["panda"]["version"] == 4
        assert rolled.json()["panda"]["current_location"] is None
        assert rolled.json()["version_record"]["action"] == "rollback"
        assert rolled.json()["version_record"]["rolled_back_from_version"] == 1


def test_temporal_progression_semantic_counterexamples_and_dedupe(tmp_path):
    baseline = {
        "id": "panda_time", "name": "和花", "aliases": ["花花"], "studbook_id": "1237",
        "gender": "雌性", "current_location": "成都基地", "birth_date": "2020-07-04",
        "summary": "出生日期：2020-07-04；现居地：成都基地",
        "state_valid_from": {"current_location": "2023-01-01"},
    }
    page = dict(id="p1", url="https://www.panda.org.cn/news", domain="www.panda.org.cn",
                published_on="2026-03-01", content_sha256="sha1")
    site = {"name": "成都基地", "trust_tier": "A_official"}

    # 1. Temporal progression (newer valid_from/event_time) is NOT a conflict
    move_quote = "大熊猫和花（谱系号1237）于2025年5月1日迁居北京动物园。"
    move_fact = extract_facts([dict(
        panda_name="和花", studbook_id="1237", category="location",
        fact_statement=move_quote, structured_fields={"location": "北京动物园"},
        verbatim_quote=move_quote, event_time="2025-05-01", valid_from="2025-05-01",
    )], page, move_quote, site)
    groups = classify_facts(move_fact, [baseline], {}, extraction_complete=True)
    assert groups[0][2] is None and move_fact[0]["triage_outcome"] == "publish_queued"
    assert move_fact[0]["published_at"] == "2026-03-01" and move_fact[0]["event_time"] == "2025-05-01"

    # 2. Multi-subject counterexample
    multi_quote = "大熊猫和花性格温顺，大熊猫和叶现居北京动物园。"
    multi_fact = extract_facts([dict(
        panda_name="和花", category="location", fact_statement="大熊猫和花现居北京动物园。",
        structured_fields={"location": "北京动物园"}, verbatim_quote=multi_quote,
    )], page, multi_quote, site)
    classify_facts(multi_fact, [baseline], {}, extraction_complete=True)
    assert multi_fact[0]["triage_outcome"] == "needs_verification"

    # 3. Negation / speculation counterexample
    neg_quote = "网传大熊猫和花已迁往上海，但基地尚未确认该消息。"
    neg_fact = extract_facts([dict(
        panda_name="和花", category="location", fact_statement="大熊猫和花已迁往上海。",
        structured_fields={"location": "上海"}, verbatim_quote=neg_quote,
    )], page, neg_quote, site)
    classify_facts(neg_fact, [baseline], {}, extraction_complete=True)
    assert neg_fact[0]["triage_outcome"] == "needs_verification"

    # 4. Historical event misattributed as current location
    hist_quote = "大熊猫和花曾居雅安基地，现居成都基地。"
    hist_fact = extract_facts([dict(
        panda_name="和花", category="location", fact_statement="大熊猫和花现居雅安基地。",
        structured_fields={"location": "雅安基地"}, verbatim_quote=hist_quote,
    )], page, hist_quote, site)
    classify_facts(hist_fact, [baseline], {}, extraction_complete=True)
    assert hist_fact[0]["triage_outcome"] == "needs_verification"

    # 5. Same studbook_id, different name -> identity_mismatch conflict
    alias_quote = "大熊猫冒名者（谱系号1237）亮相。"
    alias_fact = extract_facts([dict(
        panda_name="冒名者", studbook_id="1237", category="identity",
        fact_statement=alias_quote, structured_fields={"studbook_id": "1237"}, verbatim_quote=alias_quote,
    )], page, alias_quote, site)
    groups = classify_facts(alias_fact, [baseline], {}, extraction_complete=True)
    assert groups[0][2] == "identity_mismatch" and alias_fact[0]["triage_outcome"] == "conflict_review"

    # 6. Cross-run dedupe skips duplicate LLM calls & duplicate queue/version entries
    llm_calls = []
    q = f"{SUBJECT}获评年度明星。"

    def web_dedupe(request):
        if request.url == "https://www.panda.org.cn/":
            return html("")
        if request.url == "https://www.panda.org.cn/star":
            return html(q)
        return reject_request(request)

    with client(tmp_path / "dedupe", web_dedupe, ai_fixture({"/star": [fact(q)]}, llm_calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        api.post(PANDAS, headers=reviewer, json={"name": PANDA, "summary": "初始档案"})
        r1 = start(api, reviewer, mode="site_crawl", query=PANDA,
                   site_ids=["site_chengdu_base"], direct_urls=["https://www.panda.org.cn/star"])
        assert r1["counts"]["auto_updated"] == 1 and len(llm_calls) == 1
        r2 = start(api, reviewer, mode="site_crawl", query=PANDA,
                   site_ids=["site_chengdu_base"], direct_urls=["https://www.panda.org.cn/star"])
        assert r2["counts"]["dedupe_skipped"] >= 1 and r2["counts"]["auto_updated"] == 0
        assert r2["termination_reason"] == "no_new_content"
        assert r2["model_tokens"] == 0 and len(llm_calls) == 1
        assert len(api.get(QUEUE, headers=reviewer).json()) == 1


def test_sql_import_robots_and_login_rate_limit(tmp_path):
    # 1. Missing SQL path returns gracefully
    with client(tmp_path / "sql") as api:
        reviewer = auth(api, "reviewer")
        missing = api.post(f"{PANDAS}/import-sql", headers=reviewer,
                           json={"sql_path": str(tmp_path / "nonexistent.sql")})
        assert missing.status_code == 201 and missing.json()["available"] is False

        # 2. Sanitized SQL snippet import (filters status/del_flag/apply_status, ignores user table)
        sql_file = tmp_path / "sanitized.sql"
        sql_file.write_text("""
CREATE TABLE `user` (
  `id` bigint(20) NOT NULL,
  `phone` varchar(20) NOT NULL
);
INSERT INTO `user` VALUES (1, '13800138000');
CREATE TABLE `zoo` (
  `id` bigint(20) NOT NULL,
  `status` char(1) NOT NULL,
  `del_flag` char(1) NOT NULL,
  `zoo_name` varchar(255) NOT NULL,
  `apply_status` char(1) NOT NULL
);
INSERT INTO `zoo` VALUES (10, '0', '0', '成都大熊猫繁育研究基地', '1');
CREATE TABLE `panda` (
  `id` bigint(20) NOT NULL,
  `status` char(1) NOT NULL,
  `del_flag` char(1) NOT NULL,
  `panda_name` varchar(255) NOT NULL,
  `pedigree` varchar(255) DEFAULT NULL,
  `birthday` datetime DEFAULT NULL,
  `area_id` bigint(20) DEFAULT NULL,
  `area_type` char(1) NOT NULL,
  `personality_traits` varchar(255) DEFAULT NULL,
  `biography` text,
  `gender` char(1) NOT NULL,
  `apply_status` char(1) NOT NULL
);
INSERT INTO `panda` VALUES
(101, '0', '0', '合成小花', '9101', '2020-07-04 00:00:00', 10, '1', '温顺', '公开资料', '0', '1'),
(102, '0', '0', '未审熊猫', '9102', '2021-01-01 00:00:00', 10, '1', '活泼', '未审核', '1', '0'),
(103, '0', '1', '已删熊猫', '9103', '2021-01-01 00:00:00', 10, '1', '活泼', '已删除', '1', '1');
""", encoding="utf-8")
        imported = api.post(f"{PANDAS}/import-sql", headers=reviewer, json={"sql_path": str(sql_file)})
        assert imported.status_code == 201
        body = imported.json()
        assert body["available"] is True and body["imported_count"] == 1
        assert body["pandas"][0]["legacy_panda_id"] == "101"
        assert body["pandas"][0]["current_location"] == "成都大熊猫繁育研究基地"
        assert body["pandas"][0]["gender"] == "雌性"
        # Idempotent second run
        again = api.post(f"{PANDAS}/import-sql", headers=reviewer, json={"sql_path": str(sql_file)})
        assert again.json()["imported_count"] == 0 and again.json()["skipped_count"] == 1

        # 3. Login rate limiting
        for _ in range(10):
            r = api.post(API + "/auth/login", json={"username": "viewer", "password": "wrong", "role": "viewer"})
            assert r.status_code == 401
        blocked = api.post(API + "/auth/login", json={"username": "viewer", "password": "wrong", "role": "viewer"})
        assert blocked.status_code == 429 and blocked.json() == {"detail": "too_many_login_attempts"}

    # 4. robots.txt disallow check
    def robots_web(request):
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /private/\n")
        return html("公开内容")

    rw = ResearchWeb(transport=httpx.MockTransport(robots_web), resolver=public_dns, respect_robots=True, min_host_interval=0)
    with pytest.raises(Exception) as exc:
        rw.page("https://news.example/private/secret")
    assert getattr(exc.value, "detail", None) == "robots_txt_disallowed"


def test_keyword_search_without_site_ids_skips_site_prefix(tmp_path):
    search_queries = []

    def web(request):
        if request.url.host == "www.bing.com":
            search_queries.extend(parse_qs(request.url.query.decode()).get("q", []))
            return rss("https://news.example/heye")
        if request.url == httpx.URL("https://news.example/heye"):
            return html("大熊猫和叶在成都基地健康成长。")
        return reject_request(request)

    with client(tmp_path, web, ai_fixture({"/heye": [fact("大熊猫和叶在成都基地健康成长。")]})) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        run = start(api, reviewer, mode="keyword_search", query="和叶", site_ids=[])
        assert run["status"] == "completed"
        assert search_queries == ["和叶"]
        assert all("site:" not in q for q in search_queries)


def test_studbook_only_run_searches_by_studbook(tmp_path):
    queries = []

    def web(request):
        if request.url.host == "www.bing.com":
            queries.extend(parse_qs(request.url.query.decode()).get("q", []))
            return rss("https://news.example/profile")
        if request.url == httpx.URL("https://news.example/profile"):
            return html("大熊猫于成都基地健康成长，谱系号1234。")
        return reject_request(request)

    with client(tmp_path, web) as api:
        configure_ai(api, auth(api, "admin"))
        run = start(api, auth(api, "reviewer"), mode="keyword_search", studbook_id="1234")
        assert run["status"] == "completed"
        assert run["studbook_id"] == "1234"
        assert queries == ["大熊猫 谱系号 1234"]


def test_discover_relevance_ranks_matching_news_above_unrelated_watched_site(tmp_path):
    def web(request):
        if request.url.host == "www.bing.com":
            items = "".join([
                "<item><title>大熊猫科普知识</title><link>https://www.panda.org.cn/science/1</link>"
                "<description>大熊猫是珍稀保护动物</description></item>",
                "<item><title>大熊猫和叶最新动态</title><link>https://news.example/heye</link>"
                "<description>和叶近期在成都基地展出</description></item>",
            ])
            return httpx.Response(200, text=f"<rss><channel>{items}</channel></rss>")
        if request.url == httpx.URL("https://news.example/heye"):
            return html("大熊猫和叶近期在成都基地展出。")
        if request.url == httpx.URL("https://www.panda.org.cn/science/1"):
            return html("大熊猫是珍稀保护动物。")
        return reject_request(request)

    with client(tmp_path, web, ai_fixture({"/heye": [fact("大熊猫和叶近期在成都基地展出。")]})) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        run_top1 = start(api, reviewer, mode="keyword_search", query="大熊猫 和叶", panda_name="和叶", max_pages=1)
        assert [page["url"] for page in run_top1["pages"]] == ["https://news.example/heye"]

        run_top2 = start(api, reviewer, mode="keyword_search", query="大熊猫 和叶", panda_name="和叶", max_pages=2)
        assert [page["url"] for page in run_top2["pages"]] == [
            "https://news.example/heye",
            "https://www.panda.org.cn/science/1",
        ]


def test_deepseek_search_chinese_localization_and_skips_binary_hits(tmp_path):
    search_bodies = []

    def web(request):
        if request.url.host == "api.deepseek.com":
            search_bodies.append(json.loads(request.content))
            return httpx.Response(200, json={"results": [
                {"url": "https://papers.example/panda.PDF", "title": "PDF Paper", "snippet": "测试团团"},
                {"url": "https://img.example/photo.jpg", "title": "Photo", "snippet": "测试团团"},
                {"url": "https://www.chinapanda.org.cn/news/2", "title": "中心动态", "snippet": "测试团团近期情况"},
            ]})
        if request.url == httpx.URL("https://www.chinapanda.org.cn/news/2"):
            return html("大熊猫测试团团在成都基地生活。")
        return reject_request(request)

    research_web = ResearchWeb(transport=httpx.MockTransport(web), resolver=public_dns)
    research_web.search("deepseek_search", "https://api.deepseek.com", AI_KEY, "panda news", 5)
    assert search_bodies[-1] == {
        "query": "panda news",
        "ori_question": "panda news",
        "count": 12,
        "need_content": False,
    }
    assert "localization" not in search_bodies[-1]

    master = Fernet.generate_key().decode()
    with client(tmp_path, web=web, model=ai_fixture({"/news/2": [fact("大熊猫测试团团在成都基地生活。")]}),
                ai_master_key=master) as api:
        admin, reviewer = auth(api, "admin"), auth(api, "reviewer")
        configure_ai(api, admin)
        tested = api.post(SEARCH + "/test", headers=admin, json={"provider": "deepseek_search"})
        assert tested.status_code == 200
        assert search_bodies[-1]["localization"] == "223.5.5.5"
        assert search_bodies[-1]["ori_question"] == "大熊猫 官方 新闻"

        saved = api.post(SEARCH + "/settings", headers=admin, json={
            "provider": "deepseek_search", "expected_revision": 0, "test_receipt": tested.json()["test_receipt"],
        })
        assert saved.status_code == 200

        run = start(api, reviewer, mode="keyword_search", query="测试团团", max_pages=5)
        assert run["status"] == "completed"
        assert [page["url"] for page in run["pages"]] == ["https://www.chinapanda.org.cn/news/2"]
        assert run["counts"]["discovered"] == 1


def test_enabled_community_site_auto_applies_verified_facts_and_flags_conflicts(tmp_path):
    clue = f"{SUBJECT}现居博瓦勒动物园。"
    conflict_claim = f"{SUBJECT}确认为雄性。"

    def web(request):
        if request.url == httpx.URL("https://pandastudbook.com/places"):
            return html(f'<p>{clue}</p><a href="/places/correction">{PANDA}性别更正</a>')
        if request.url == httpx.URL("https://pandastudbook.com/places/correction"):
            return html(f"<p>{conflict_claim}</p>")
        return reject_request(request)

    facts = {
        "/places": [fact(clue, category="location", fields={"location": "博瓦勒动物园"})],
        "/places/correction": [fact(conflict_claim, category="gender", fields={"gender": "雄性"})],
    }
    with client(tmp_path, web, ai_fixture(facts)) as api:
        reviewer, viewer = auth(api, "reviewer"), auth(api, "viewer")
        configure_ai(api, auth(api, "admin"))
        site = next(site for site in api.get(SITES, headers=reviewer).json() if site["id"] == "site_pandastudbook")
        assert site["trust_tier"] == "C_community"

        panda = api.post(PANDAS, headers=reviewer, json={
            "name": PANDA, "gender": "雌性", "summary": "既有档案",
        }).json()
        run = start(api, reviewer, mode="site_crawl", panda_id=panda["id"], site_ids=[site["id"]])
        assert run["counts"]["auto_updated"] == 1
        assert run["counts"]["publish_queued"] == 1
        by_stmt = {item["fact_statement"]: item for item in run["facts"]}
        assert by_stmt[clue]["evidence_tier"] == "B_inferred"
        assert by_stmt[clue]["triage_outcome"] == "publish_queued"
        assert by_stmt[clue]["corroboration_status"] is None
        assert by_stmt[conflict_claim]["triage_outcome"] == "conflict_review"
        assert api.get(PANDAS, headers=viewer).json()[0]["version"] == 2


def test_deterministic_directory_parsing_and_discovery_first_crawl(tmp_path):
    llm_calls = []

    def web(request):
        url = str(request.url)
        if url == "https://www.forestry.gov.cn/c/dxm/xxdt.jhtml":
            return html(
                '<table><tr><th>大熊猫</th><th>谱系号</th><th>场馆</th><th>出生日期</th></tr>'
                '<tr><td><a href="detail1.jhtml">和花</a></td><td>1237</td><td>成都大熊猫繁育研究基地</td><td>2020-07-04</td></tr></table>'
                '<a href="detail1.jhtml">大熊猫和叶动态</a><a href="brochure.pdf">PDF</a>'
            )
        if url == "https://www.forestry.gov.cn/c/dxm/detail1.jhtml":
            return html('<a href="detail2.jhtml">和叶详细档案</a><p>大熊猫和叶在成都基地健康成长。</p>')
        if url == "https://www.forestry.gov.cn/c/dxm/detail2.jhtml":
            return html(
                '<ul><li>和叶（谱系号1238）：成都大熊猫繁育研究基地，2020-07-04</li></ul>'
            )
        if url == "https://www.panda.fr/ou-voir-des-pandas.html":
            return html(
                '<ul><li>ZooParc de Beauval : Huan Huan (717, 2008), femelle</li></ul>'
            )
        return reject_request(request)

    # Verify ResearchWeb.page() deterministic directory_records directly
    rw = ResearchWeb(transport=httpx.MockTransport(web), resolver=public_dns, respect_robots=False)
    dir_page = rw.page("https://www.forestry.gov.cn/c/dxm/xxdt.jhtml")
    assert len(dir_page.directory_records) == 1
    assert dir_page.directory_records[0]["panda_name"] == "和花"
    assert dir_page.directory_records[0]["studbook_id"] == "1237"
    assert dir_page.directory_records[0]["location"] == "成都大熊猫繁育研究基地"
    assert dir_page.directory_records[0]["birth_date"] == "2020-07-04"
    assert dir_page.directory_records[0]["needs_ai"] is False

    fr_page = rw.page("https://www.panda.fr/ou-voir-des-pandas.html")
    assert len(fr_page.directory_records) == 1
    assert fr_page.directory_records[0]["needs_ai"] is True

    facts_by_path = {
        "/c/dxm/detail1.jhtml": [fact("大熊猫和叶在成都基地健康成长。") | {"panda_name": "和叶"}],
        "/ou-voir-des-pandas.html": [fact("欢欢现居法国博瓦勒动物园。",
                                          quote="ZooParc de Beauval : Huan Huan (717, 2008), femelle",
                                          category="location", fields={"location": "法国博瓦勒动物园"}) | {"panda_name": "欢欢"}],
    }
    with client(tmp_path, web, ai_fixture(facts_by_path, llm_calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        # Discovery-first mode follows detail links within max_pages.
        # and skips AI on complete Chinese deterministic table/list pages!
        run_gov = start(api, reviewer, mode="site_crawl", site_ids=["site_forestry_gov"], max_pages=10)
        assert run_gov["status"] == "completed"
        fetched_urls = {p["url"] for p in run_gov["pages"]}
        assert "https://www.forestry.gov.cn/c/dxm/xxdt.jhtml" in fetched_urls
        assert "https://www.forestry.gov.cn/c/dxm/detail1.jhtml" in fetched_urls
        assert "https://www.forestry.gov.cn/c/dxm/detail2.jhtml" in fetched_urls
        assert all(not u.endswith(".pdf") for u in fetched_urls)
        births = [item for item in run_gov["facts"] if item["category"] == "birth"]
        assert [item["structured_fields"]["birth_date"] for item in births] == ["2020-07-04"]
        assert births[0]["triage_outcome"] == "new_panda_candidate"
        # Only detail1.jhtml (prose without directory_records) called AI extraction;
        # xxdt.jhtml & detail2.jhtml used 0 extraction tokens. New-candidate cases may
        # still enter the LangGraph review loop, so count extraction payloads only.
        assert len([call for call in llm_calls if not call.get("agent_node")]) == 1

        # Foreign language page (French) triggers AI translation/extraction
        run_fr = start(api, reviewer, mode="site_crawl", site_ids=["site_panda_fr"], max_pages=10)
        assert run_fr["status"] == "completed"
        assert len([call for call in llm_calls if not call.get("agent_node")]) == 2


def test_joint_identity_matching_and_new_panda_candidate(tmp_path):
    from backend.research_triage import classify_facts, extract_facts, identified_panda

    pandas = [
        {"id": "p1", "name": "和花", "aliases": ["花花"], "studbook_id": "1237", "legacy_panda_id": "101",
         "birth_date": "2020-07-04", "current_location": "成都基地", "gender": "雌性", "summary": "母系：成功"},
        {"id": "p2", "name": "团团", "aliases": [], "studbook_id": "588", "legacy_panda_id": "102",
         "birth_date": "2004-09-01", "current_location": "台北动物园", "gender": "雄性", "summary": ""},
        {"id": "p3", "name": "团团", "aliases": [], "studbook_id": "999", "legacy_panda_id": "103",
         "birth_date": "2018-06-01", "current_location": "重庆动物园", "gender": "雄性", "summary": ""},
    ]
    # 1. Joint match by legacy_panda_id + name
    assert identified_panda({"panda_name": "花花", "studbook_id": None, "legacy_panda_id": "101"}, pandas)["id"] == "p1"
    # 2. Homonym disambiguated by birth_date / current_location
    assert identified_panda({"panda_name": "团团", "studbook_id": None,
                             "structured_fields": {"location": "重庆动物园"}}, pandas)["id"] == "p3"
    # 3. Single studbook match with mismatched name -> forbidden (returns None + forces conflict_review)
    assert identified_panda({"panda_name": "冒名者", "studbook_id": "1237"}, pandas) is None
    # 4. Homonym without auxiliary fields -> forbidden (returns None + forces conflict_review)
    assert identified_panda({"panda_name": "团团", "studbook_id": None, "structured_fields": {}}, pandas) is None

    page = dict(id="pg1", url="https://www.panda.org.cn/n1", domain="www.panda.org.cn",
                published_on="2026-04-01", content_sha256="sha1")
    site = {"name": "成都基地", "trust_tier": "A_official"}

    homonym_quote = "大熊猫团团今日参加体检。"
    homonym_facts = extract_facts([dict(
        panda_name="团团", studbook_id=None, category="event",
        fact_statement=homonym_quote, structured_fields={}, verbatim_quote=homonym_quote,
    )], page, homonym_quote, site)
    groups = classify_facts(homonym_facts, pandas, {}, extraction_complete=True)
    assert groups[0][2] == "identity_mismatch"
    assert homonym_facts[0]["triage_outcome"] == "conflict_review"

    # 5. Unlisted individual -> new_panda_candidate, persisted in counts, NOT written to research_pandas
    new_quote = "大熊猫新星宝贝于2026-04-01在成都基地首次亮相。"
    with client(tmp_path, lambda r: html(new_quote) if r.url.host == "www.panda.org.cn" else reject_request(r),
                ai_fixture({"/": [fact(new_quote) | {"panda_name": "新星宝贝"}]})) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        api.post(PANDAS, headers=reviewer, json={"name": "和花", "studbook_id": "1237", "summary": "既有档案"})
        run = start(api, reviewer, mode="site_crawl", site_ids=["site_chengdu_base"])
        assert run["status"] == "completed"
        assert run["counts"]["new_panda_candidates"] == 1
        assert run["counts"]["auto_updated"] == 0
        assert run["facts"][0]["triage_outcome"] == "new_panda_candidate"
        assert run["facts"][0]["triage_reason"] == "unlisted_individual_candidate"
        assert len(api.get(PANDAS, headers=reviewer).json()) == 1


def test_undated_watched_profile_label_facts_keep_observation_date(tmp_path):
    profile = (
        "<h1>Hu Chun</h1><p>湖春</p><dl><dt>BORN</dt><dd>September 8, 2010</dd>"
        "<dt>SEX</dt><dd>Female</dd><dt>LIFE STATUS</dt><dd>Living</dd></dl>"
        "<p>大熊猫湖春今日首次亮相。</p><ol><li><time datetime='2010-09-08'>2010-09-08</time></li></ol>"
    )
    raw = [
        fact("湖春出生于2010年9月8日", quote="BORN September 8, 2010", category="birth",
             fields={"birth_date": "2010-09-08"}),
        fact("湖春是雌性", quote="SEX Female", category="gender", fields={"gender": "female"}),
        fact("湖春目前在世", quote="LIFE STATUS Living", category="other", fields={"life_status": "Living"}),
        fact("大熊猫湖春今日首次亮相。"),
    ]
    model = ai_fixture({"/": [record | {"panda_name": "湖春"} for record in raw]})
    with client(tmp_path, lambda request: html(profile, published=False), model) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        registered = api.post(PANDAS, headers=reviewer, json={
            "name": "湖春", "birth_date": "2010-09-08", "summary": "大熊猫湖春",
        })
        assert registered.status_code == 201, registered.text
        run = start(api, reviewer, mode="site_crawl", site_ids=["site_panda_forest"])
        assert run["status"] == "completed", run
        assert run["pages"][0]["published_on"] is None
        observed = run["pages"][0]["observed_on"]
        by_category = {item["category"]: item for item in run["facts"]}
        for category, outcome in [("birth", "unchanged"), ("gender", "publish_queued"), ("other", "publish_queued")]:
            record = by_category[category]
            assert record["quote_grounded"] and record["subject_anchored_in_page"]
            assert record["triage_outcome"] == outcome, record
            assert record["evidence_tier"] == "B_inferred"
            assert record["published_at"] is None and record["observed_on"] == observed
        assert by_category["event"]["triage_outcome"] == "unchanged"
        assert by_category["event"]["triage_reason"] == "informational_event_skipped"
        assert by_category["birth"]["valid_from"] == "2010-09-08"
        assert run["counts"]["auto_updated"] == 2
        assert api.get(PANDAS, headers=reviewer).json()[0]["gender"] == "雌性"
        assert all(item["published_at"] is None and item["observed_on"] == observed
                   for item in api.get(QUEUE, headers=reviewer).json())


@pytest.mark.parametrize("quote,value", [
    ("SEX Female", "雌性"), ("femelle", "female"), ("male", "雄性"),
    ("性别：雌性", "femelle"), ("性别：雄性", "male"), ("Sexe : mâle", "male"),
])
def test_gender_profile_labels_require_matching_value_and_subject(quote, value):
    site = {"name": "档案站点", "trust_tier": "C_community"}
    page = dict(id="p", url="https://example.org/panda", domain="example.org", title="湖春 · 个体档案",
                published_on=None, content_sha256="fixture")
    raw = [fact("性别档案", quote=quote, category="gender", fields={"gender": value}) | {"panda_name": "湖春"}]
    for source, title, expected in [
        (site, page["title"], "unlisted_individual_candidate"),
        (None, page["title"], "missing_published_date"),
        (site, "其他熊猫 · 个体档案", "claim_ungrounded"),
    ]:
        facts = extract_facts(raw, page | {"title": title}, quote, source)
        classify_facts(facts, [], {}, extraction_complete=True)
        assert facts[0]["quote_grounded"] and facts[0]["triage_reason"] == expected

    opposite = "雄性" if quote in {"SEX Female", "femelle", "性别：雌性"} else "雌性"
    mismatched = extract_facts([raw[0] | {"structured_fields": {"gender": opposite}}], page, quote, site)
    classify_facts(mismatched, [], {}, extraction_complete=True)
    assert mismatched[0]["triage_reason"] == "claim_ungrounded"


def test_profile_labels_do_not_borrow_subject_from_another_profile_row():
    source = {"name": "档案站点", "trust_tier": "C_community"}
    page = dict(id="p", url="https://example.org/pandas", domain="example.org", title="熊猫档案",
                published_on=None, content_sha256="fixture")
    raw = [fact("湖春为雄性", quote="SEX Male", category="gender", fields={"gender": "male"}) | {"panda_name": "湖春"}]
    records = extract_facts(raw, page, "湖春\nSEX\nFemale\n彩陶\nSEX\nMale", source)
    classify_facts(records, [], {}, extraction_complete=True)
    assert records[0]["quote_grounded"] and not records[0]["subject_anchored_in_page"]
    assert records[0]["triage_reason"] == "claim_ungrounded"


def test_watched_english_profile_facts_are_grounded_and_published():
    page_text = (
        "Hu Chun\n湖春\nBorn\nSeptember 8, 2010\nSex\nFemale\nCurrent place\nTaman Safari Bogor\n"
        "Mother\nYeye\nFather\nWugang\nLife status\nLiving"
    )
    page = dict(id="pg_huchun", url="https://pandaforest.org/pandas/huchun-551", domain="pandaforest.org",
                title="Hu Chun - Panda Forest", published_on=None, content_sha256="sha-huchun")
    site = {"name": "Panda Forest", "trust_tier": "B_verified"}
    baseline = {"id": "panda_huchun", "name": "湖春", "aliases": ["Hu Chun"], "studbook_id": "551",
                "gender": None, "birth_date": "2010-09-08", "current_location": None, "summary": "湖春初始档案"}
    raw = [
        dict(panda_name="Hu Chun", category="gender", fact_statement="Hu Chun is female.",
             structured_fields={}, verbatim_quote="Sex Female"),
        dict(panda_name="Hu Chun", category="location",
             fact_statement="Hu Chun currently lives in Taman Safari Bogor.",
             structured_fields={}, verbatim_quote="Current place Taman Safari Bogor"),
        dict(panda_name="Hu Chun", category="birth",
             fact_statement="Hu Chun was born at Bifengxia Panda Base.",
             structured_fields={}, verbatim_quote="Born September 8, 2010"),
        dict(panda_name="Hu Chun", category="kinship", fact_statement="Hu Chun's mother is Yeye.",
             structured_fields={}, verbatim_quote="Mother Yeye"),
        dict(panda_name="Hu Chun", category="other", fact_statement="Hu Chun is alive.",
             structured_fields={}, verbatim_quote="Life status Living"),
    ]
    facts = extract_facts(raw, page, page_text, site)
    assert len(facts) == 5
    classify_facts(facts, [baseline], {}, extraction_complete=True)
    published = {}
    for record in facts:
        assert record["subject_anchored_in_page"] and record["quote_grounded"], record
        expected = "unchanged" if record["category"] == "birth" else "publish_queued"
        assert record["triage_outcome"] == expected, record
        assert record["evidence_tier"] == "B_inferred"
        published.update(publication_fields(record))
    assert published == {"gender": "雌性", "birth_date": "2010-09-08",
                         "current_location": "Taman Safari Bogor"}


def test_sentence_style_birth_quote_grounds_missing_birth_value():
    quote = "Tian Tian was born on August 24, 2003, at Beijing Zoo."
    page = dict(id="pg_tiantian", url="https://pandaforest.org/pandas/tian-tian-452", domain="pandaforest.org",
                title="Tian Tian - Panda Forest", published_on=None, content_sha256="sha-tiantian")
    site = {"name": "Panda Forest", "trust_tier": "B_verified"}
    baseline = {"id": "panda_tiantian", "name": "Tian Tian", "aliases": [], "studbook_id": "452",
                "gender": "雌性", "birth_date": "2003-08-24", "current_location": None, "summary": "Tian Tian 初始档案"}
    raw = [dict(panda_name="Tian Tian", category="birth",
                fact_statement="Tian Tian was born at Beijing Zoo in 2003.",
                structured_fields={}, verbatim_quote=quote)]
    facts = extract_facts(raw, page, quote, site)
    classify_facts(facts, [baseline], {}, extraction_complete=True)
    assert facts[0]["triage_outcome"] == "unchanged"
    assert publication_fields(facts[0]) == {"birth_date": "2003-08-24"}


def test_garbage_entities_and_policy_headlines_are_rejected():
    for name in ("news.sxrb.com", "https://pandaforest.org/pandas/huchun-551", "www.news.cn",
                 "Born", "Sex", "Location", "Current place", "Life status",
                 "大熊猫保护工作会", "党委理论学习中心组专题学习", "互联网视听服务自律公约",
                 "公务用车使用情况公示"):
        assert not is_valid_panda_name(name), name
    for name in ("和花", "Hu Chun", "Tian Tian", "Qizai", "湖春"):
        assert is_valid_panda_name(name), name

    page = dict(id="pg_noise", url="https://pandaforest.org/pandas/huchun-551", domain="pandaforest.org",
                title="Hu Chun - Panda Forest", published_on=None, content_sha256="sha-noise")
    site = {"name": "Panda Forest", "trust_tier": "B_verified"}
    noise_text = "Sources\nnews.sxrb.com\nBorn\nSex\nLocation\n党委理论学习中心组专题学习"
    raw = [
        dict(panda_name="news.sxrb.com", category="event", fact_statement="来源站点。",
             structured_fields={}, verbatim_quote="news.sxrb.com"),
        dict(panda_name="Born", category="birth", fact_statement="出生信息。",
             structured_fields={}, verbatim_quote="Born"),
        dict(panda_name="党委理论学习中心组专题学习", category="event", fact_statement="学习会议。",
             structured_fields={}, verbatim_quote="党委理论学习中心组专题学习"),
    ]
    assert extract_facts(raw, page, noise_text, site) == []


def test_js_fallback_provider_toggle_and_page_guards(monkeypatch):
    key = "fc-fixture-key"
    render_calls = []

    def shell(title="Panda Forest"):
        return httpx.Response(200, text=f"<html><head><title>{title}</title></head>"
                                        "<body><div id='app'>Loading...</div></body></html>",
                              headers={"Content-Type": "text/html; charset=utf-8"})

    def transport(request):
        if request.url == httpx.URL("https://api.firecrawl.dev/v1/scrape"):
            render_calls.append("firecrawl")
            assert request.headers["Authorization"] == f"Bearer {key}"
            return httpx.Response(200, json={"data": {"html": (
                "<html><head><title>Panda Forest</title></head><body><article>"
                + "大熊猫资料页正文。" * 40 + "</article></body></html>")}})
        if request.url.host == "pandaforest.org":
            return shell()
        if request.url.host == "www.news.cn":
            return shell("新华网" if request.url.path == "/" else "502 Bad Gateway")
        if request.url.host == "broken.example":
            return shell("404 Not Found")
        return reject_request(request)

    common = dict(transport=httpx.MockTransport(transport), resolver=public_dns, respect_robots=False)
    disabled = ResearchWeb(crawl_key_provider=lambda: key, crawl_provider_provider=lambda: "disabled", **common)
    assert "Loading" in disabled.page("https://pandaforest.org/").text
    assert render_calls == []

    firecrawl = ResearchWeb(crawl_key_provider=lambda: key, crawl_provider_provider=lambda: "firecrawl", **common)
    assert "大熊猫资料页正文" in firecrawl.page("https://pandaforest.org/").text
    assert render_calls == ["firecrawl"]

    for url in ("https://www.news.cn/", "https://www.news.cn/politics/2026/1231/c.html",
                "https://broken.example/", "https://broken.example/news/1"):
        assert "Loading" in firecrawl.page(url).text
    assert render_calls == ["firecrawl"]

    local = ResearchWeb(transport=None, resolver=public_dns, respect_robots=False, min_host_interval=0.0,
                        crawl_key_provider=lambda: key, crawl_provider_provider=lambda: "local_playwright")
    monkeypatch.setattr(local, "request", lambda method, url, **kw: (
        url, httpx.Headers({"content-type": "text/html; charset=utf-8"}),
        b"<html><head><title>Panda Forest</title></head><body><div id='app'></div></body></html>"))
    monkeypatch.setattr(local, "fetch_with_firecrawl",
                        lambda *args, **kwargs: pytest.fail("firecrawl must not run for local_playwright"))
    playwright_calls = []

    def fake_playwright(url, *, timeout_ms=15_000):
        playwright_calls.append(url)
        return WebPage(url=httpx.URL(url), links=[], title="Panda Forest",
                       text="大熊猫渲染正文。" * 30, published_on=None)

    monkeypatch.setattr(local, "fetch_with_playwright", fake_playwright)
    assert "大熊猫渲染正文" in local.page("https://pandaforest.org/").text
    assert playwright_calls == ["https://pandaforest.org/"]


def test_candidate_site_discovery_and_confirm(tmp_path):
    def web(request):
        if request.url.host == "www.bing.com":
            return rss("https://www.panda.org.cn/existing", "https://newzoo.example/pandas", "https://rejectme.example/info")
        return reject_request(request)

    with client(tmp_path, web) as api:
        reviewer, viewer = auth(api, "reviewer"), auth(api, "viewer")
        assert api.post(f"{SITES}/discover", headers=viewer, json={"query": "大熊猫 动物园"}).status_code == 403
        disc = api.post(f"{SITES}/discover", headers=reviewer, json={"query": "大熊猫 动物园", "max_candidates": 5})
        assert disc.status_code == 200
        # www.panda.org.cn is already in watched_sites, so only the 2 new domains are stored
        assert disc.json()["discovered_count"] == 2
        cands = api.get(f"{SITES}/candidates", headers=viewer)
        assert cands.status_code == 200 and len(cands.json()) == 2
        assert all(c["status"] == "pending" for c in cands.json())

        by_domain = {c["domain"]: c for c in cands.json()}
        approved = api.post(f"{SITES}/candidates/{by_domain['newzoo.example']['id']}/confirm", headers=reviewer,
                            json={"action": "approve", "trust_tier": "C_community", "name": "NewZoo"})
        assert approved.status_code == 200
        assert approved.json()["candidate"]["status"] == "approved"
        assert approved.json()["watched_site"]["trust_tier"] == "C_community"
        assert any(s["domain"] == "newzoo.example" for s in api.get(SITES, headers=viewer).json())

        rejected = api.post(f"{SITES}/candidates/{by_domain['rejectme.example']['id']}/confirm", headers=reviewer,
                            json={"action": "reject"})
        assert rejected.status_code == 200 and rejected.json()["candidate"]["status"] == "rejected"
        assert api.post(f"{SITES}/candidates/{by_domain['rejectme.example']['id']}/confirm", headers=reviewer,
                        json={"action": "approve"}).status_code == 409


def test_discovery_first_multi_site_round_robin(tmp_path):
    def web(request):
        url = str(request.url)
        if url == "https://www.forestry.gov.cn/c/dxm/xxdt.jhtml":
            links = "".join(f'<a href="n{i}.jhtml">动态{i}</a>' for i in range(1, 7))
            return html(f"<p>林草局动态</p>{links}")
        if url == "https://pandastudbook.com/places":
            links = "".join(f'<a href="/places/{i}">Place {i}</a>' for i in range(1, 7))
            return html(f"<p>Places</p>{links}")
        if url == "https://www.panda.fr/ou-voir-des-pandas.html":
            links = "".join(f'<a href="zoo-{i}.html">Zoo {i}</a>' for i in range(1, 7))
            return html(f"<p>Pandas</p>{links}")
        return html(f"<p>Detail page for {url}</p>")

    with client(tmp_path, web, ai_fixture({})) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        run = start(api, reviewer, mode="site_crawl",
                    site_ids=["site_forestry_gov", "site_pandastudbook", "site_panda_fr"], max_pages=6)
        assert run["status"] == "completed"
        domains = [p["domain"] for p in run["pages"]]
        assert len(domains) == 6
        assert domains.count("www.forestry.gov.cn") == 2
        assert domains.count("pandastudbook.com") == 2
        assert domains.count("www.panda.fr") == 2


def test_recommended_sites_sync_preserves_existing_settings(tmp_path):
    with client(tmp_path) as api:
        reviewer, viewer = auth(api, "reviewer"), auth(api, "viewer")
        existing = {row["id"]: row for row in api.get(SITES, headers=viewer).json()}
        for site_id in list(existing)[3:]:
            assert api.delete(f"{SITES}/{site_id}", headers=reviewer).status_code == 204
        base = api.put(f"{SITES}/site_chengdu_base", headers=reviewer, json={"crawl_enabled": False}).json()
        sync_url = f"{SITES}/sync-recommended"
        assert api.post(sync_url, headers=viewer).status_code == 403
        assert api.post(sync_url, headers=reviewer).json()["added_count"] == len(RECOMMENDED_SITES) - 3
        assert api.post(sync_url, headers=reviewer).json() == {"added_count": 0, "sites": []}
        restored = {row["id"]: row for row in api.get(SITES, headers=viewer).json()}
        assert restored.keys() == existing.keys() and restored[base["id"]] == base


def test_crawl_resumes_20_100_500_and_1000_page_runs_after_restart(tmp_path):
    requests = []
    ai_key = Fernet.generate_key().decode()

    def page_url(number):
        if number % 3 == 0:
            return f"/page/{number}/"
        if number % 3 == 1:
            return f"/index-{number}"
        return f"/?page={number}"

    def web(request):
        assert request.url.host == "pandaforest.org"
        path = request.url.raw_path.decode()
        requests.append(path)
        if path == "/":
            links = "".join(f'<a href="/detail/{n}">档案</a>' for n in range(1, 351))
            return html(f'<a rel="next" href="{page_url(2)}">▶</a>{links}')
        if path.startswith("/detail/"):
            return html('<a href="/">名录</a>')
        number = int(path.rstrip("/").split("/")[-1].split("=")[-1].split("-")[-1])
        links = '<a href="/#back">目录</a>'
        if number < 1270:
            links += f'<a href="{page_url(number + 1)}">下一页</a>'
        return html(links)

    for limit in (20, 100, 500, 1000):
        with client(tmp_path, web, ai_master_key=ai_key) as api:
            reviewer = auth(api, "reviewer")
            if limit == 20:
                configure_ai(api, auth(api, "admin"))
            before = len(requests)
            run = start(api, reviewer, mode="hybrid", query="熊猫", site_ids=["site_panda_forest"], max_pages=limit)
            assert len(requests) - before == run["counts"]["discovered"] == limit
            assert run["counts"]["fetched"] == limit and run["model_tokens"] == 0
            assert run["termination_reason"] == ("traversal_complete" if limit == 1000 else "max_pages_reached")
            if limit == 1000:
                assert api.post(RUNS, headers=reviewer, json={"mode": "site_crawl", "max_pages": 1001}).status_code == 422

    assert len(set(requests)) == 1620
    assert "/detail/350" in requests and requests[-1] == page_url(1270)


def test_crawl_visits_more_than_eight_sites_across_bounded_runs(tmp_path):
    requests = []

    def web(request):
        requests.append(request.url.host)
        return html("<p>合成页面。</p>")

    with client(tmp_path, web) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        added = api.post(SITES, headers=reviewer, json={"name": "第九站", "base_url": "https://ninth.example/", "priority": 0})
        assert added.status_code == 201
        total_sites = len(RECOMMENDED_SITES) + 1
        first = start(api, reviewer, mode="site_crawl", max_pages=8)
        second = start(api, reviewer, mode="site_crawl", max_pages=8)
        assert first["termination_reason"] == "max_pages_reached" and first["counts"]["discovered"] == 8
        assert second["termination_reason"] == "traversal_complete"
        assert second["counts"]["discovered"] == total_sites - 8
        assert len(set(requests)) == total_sites and requests[-1] == "ninth.example"


def test_crawl_retries_timeout_and_persists_failed_url(tmp_path):
    calls = []

    def web(request):
        calls.append(request.url.path)
        if request.url.path == "/":
            return html('<a href="/slow">迟到的正文</a>')
        if calls.count("/slow") <= 2:
            raise httpx.ReadTimeout("test timeout", request=request)
        return html("<p>迟到的正文。</p>")

    with client(tmp_path, web) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        run = start(api, reviewer, mode="site_crawl", site_ids=["site_panda_forest"], max_pages=20)
        assert run["termination_reason"] == "retry_pending"
        assert run["pages"][-1]["fetch_error"] == "page_fetch_timeout"
        resumed = start(api, reviewer, mode="site_crawl", site_ids=["site_panda_forest"], max_pages=20)
        assert resumed["termination_reason"] == "traversal_complete"
        assert calls == ["/", "/slow", "/slow", "/slow"]


def test_crawl_budget_stops_before_model_request_and_resumes_after_budget_increase(tmp_path):
    searches, model_pages = [], []
    release = f"{SUBJECT}参与公众活动。"
    presentation = f"{SUBJECT}参与公开展出。"

    def web(request):
        path = request.url.path
        searches.append(path)
        if path == "/":
            return html('<a href="/event">活动</a><a href="/presentation">展出</a>')
        return html({"/event": release, "/presentation": presentation}[path])

    fixture = ai_fixture({"/event": [fact(release)], "/presentation": [fact(presentation)]}, model_pages)

    def model(request):
        payload = json.loads(request.content)
        response = fixture(request)
        if payload["max_tokens"] == 32:
            return response
        message = json.loads(payload["messages"][1]["content"])
        # Only page extraction is "expensive"; agent supervision/review stays cheap so
        # the budget test targets the next *page* request, not internal agent retries.
        completion = 2 if message.get("agent_node") else 2400
        return httpx.Response(200, json=json.loads(response.content) | {
            "usage": {"prompt_tokens": 5, "completion_tokens": completion},
        })

    with client(tmp_path, web, model) as api:
        reviewer, admin = auth(api, "reviewer"), auth(api, "admin")
        configure_ai(api, admin, monthly_limit_yuan="0.06")
        assert api.post(PANDAS, headers=reviewer, json={"name": PANDA, "summary": "种子档案"}).status_code == 201
        run = start(api, reviewer, mode="site_crawl", site_ids=["site_panda_forest"], max_pages=1000)
        assert run["status"] == "completed" and run["error"] is None
        assert run["termination_reason"] == "ai_budget_exceeded" and run["counts"]["auto_updated"] == 1
        assert run["pages"][-1]["extraction_error"] == "ai_budget_exceeded"
        assert [item["page_url"] for item in model_pages] == ["https://pandaforest.org/event"]
        increased = api.post(f"{API}/ai-service/settings", headers=admin, json={
            "provider": "deepseek", "model": "deepseek-chat", "expected_revision": 1, "monthly_limit_yuan": "1.00",
        })
        assert increased.is_success, increased.text
        resumed = start(api, reviewer, mode="site_crawl", site_ids=["site_panda_forest"], max_pages=500)
        assert resumed["termination_reason"] == "traversal_complete" and resumed["counts"]["auto_updated"] == 1
        assert searches == ["/", "/event", "/presentation", "/presentation"]
        assert len(api.get(QUEUE, headers=reviewer).json()) == 2


@pytest.mark.parametrize("source, copied, expected", [
    ("https://www.panda.fr/confirmation.html", False, "publish_queued"),
    ("https://independent.example/confirmation.html", False, "publish_queued"),
    ("https://independent.example/confirmation.html", True, "needs_verification"),
])
def test_only_external_fact_triggers_evidence_search(tmp_path, source, copied, expected):
    claim = f"{SUBJECT}现居合成动物园。"
    alternate_quote = f"{SUBJECT}目前居住在合成动物园。"
    observed_quote = claim if copied else alternate_quote
    searches = []

    def web(request):
        if request.url == httpx.URL("https://pandaforest.org/"):
            return html(claim)
        if request.url.host == "www.bing.com":
            searches.append(request.url.params["q"])
            return rss(source)
        if request.url == httpx.URL(source):
            return html(observed_quote)
        return reject_request(request)

    def location(quote):
        return fact(claim, quote=quote, category="location", fields={"location": "合成动物园"})

    model = ai_fixture({"/": [location(claim)], "/confirmation.html": [location(observed_quote)]})
    with client(tmp_path, web, model) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        assert api.put(f"{SITES}/site_panda_forest", headers=reviewer, json={"crawl_enabled": False}).is_success
        assert api.post(PANDAS, headers=reviewer, json={"name": PANDA, "summary": "初始档案"}).is_success
        run = start(api, reviewer, mode="site_crawl", site_ids=["site_panda_forest"],
                    direct_urls=["https://pandaforest.org/"], max_pages=20)
        assert searches == [f"{PANDA} 合成动物园"]
        assert run["pages"][0]["is_watched_site"] is False
        external = next(row for row in run["facts"] if row["source_url"] == "https://pandaforest.org/")
        assert external["triage_outcome"] == expected and external["verbatim_quote"] == claim
        if copied:
            assert external["triage_reason"] == "unverified_external_domain"
            assert external["corroboration_status"] == "uncorroborated"
            assert run["counts"]["auto_updated"] == 0
        else:
            assert external["corroboration_status"] == "corroborated"
            assert external["corroboration_sources"][0]["url"] == source
            assert external["corroboration_sources"][0]["verbatim_quote"] == alternate_quote
            assert run["counts"]["auto_updated"] == 1


def test_directory_records_rejects_news_dates_and_admin_titles(tmp_path):
    news_html = (
        '<ul>'
        '<li><span>11-19</span> <a href="a1.jhtml">公务用车使用情况公示</a></li>'
        '<li><span>09-17</span> <a href="a2.jhtml">2025年度部门决算公开</a></li>'
        '<li><span>2026-10-23</span> <a href="a3.jhtml">关于召开大熊猫保护工作会的通知</a></li>'
        '<li><a href="a4.jhtml">11-19 - 业务培训及研讨喜报征集</a></li>'
        '<li><a href="a6.jhtml">和美未来可持续教育公益项目</a><time>2026-09-17</time></li>'
        '<li><a href="a7.jhtml">熊猫中心对标“四个务必”全面筑牢汛期安全防线</a><time>2026-08-12</time></li>'
        '<li><a href="a8.jhtml">熊猫和花首次亮相</a>：成都基地，雌性，2026-09-19</li>'
        '<li>和花（谱系号1237）：成都大熊猫繁育研究基地，2020-07-04</li>'
        '</ul>'
        '<table><tr><td>11-19</td><td><a href="a5.jhtml">政务公开</a></td></tr></table>'
    )

    def web(request):
        url = str(request.url)
        if url == "https://www.forestry.gov.cn/c/dxm/xxdt.jhtml":
            return html(news_html)
        if url.startswith("https://www.forestry.gov.cn/c/dxm/a"):
            return html("<p>本机构发布公务用车使用情况公示，无大熊猫个体信息。</p>")
        return reject_request(request)

    rw = ResearchWeb(transport=httpx.MockTransport(web), resolver=public_dns, respect_robots=False)
    page = rw.page("https://www.forestry.gov.cn/c/dxm/xxdt.jhtml")
    assert all(record["birth_date"] is None for record in page.directory_records)
    assert [record["panda_name"] for record in page.directory_records] == ["和花"]

    pure_news_html = (
        '<ul>'
        '<li><span>11-19</span> <a href="a1.jhtml">公务用车使用情况公示</a></li>'
        '<li><span>2026-10-23</span> <a href="a2.jhtml">大熊猫保护工作会议研讨</a></li>'
        '</ul>'
    )

    def web_pure_news(request):
        if str(request.url) == "https://www.forestry.gov.cn/c/dxm/xxdt.jhtml":
            return html(pure_news_html)
        return html("<p>本机构发布公务用车使用情况公示。</p>")

    with client(tmp_path, web_pure_news, ai_fixture({})) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        run = start(api, reviewer, mode="site_crawl", site_ids=["site_forestry_gov"], max_pages=5)
        assert run["status"] == "completed"
        assert run["counts"]["new_panda_candidates"] == 0
        assert run["facts"] == []


def test_model_headlines_and_derived_profile_fields_do_not_reach_review(tmp_path):
    project = "和美未来可持续教育公益项目 2026-09-17"
    policy = "熊猫中心对标“四个务必”全面筑牢汛期安全防线"
    debut = "大熊猫和花首次亮相 2026-09-19"
    birth_headline = "大熊猫和花出生 2026-09-21"
    genuine = "大熊猫和花入住成都基地。"
    raw = [
        fact(project, category="birth", fields={"birth_date": "2026-09-17"}) | {"panda_name": project},
        fact(f"{policy} 2026-08-12", category="birth", fields={"birth_date": "2026-08-12"}) | {"panda_name": policy},
        fact(debut, category="birth", fields={"birth_date": "2026-09-19"}) | {"panda_name": "和花"},
        fact("和花六岁", category="other", fields={"age": "6岁"}) | {"panda_name": "和花"},
        fact("和花到达时两岁", category="other", fields={"arrival_age": "2岁"}) | {"panda_name": "和花"},
        fact("和花出生于2020年", category="other", fields={"birth_year": "2020"}) | {"panda_name": "和花"},
        fact(genuine) | {"panda_name": "和花"},
        fact(birth_headline, category="birth", fields={"birth_date": "2026-09-21"}) | {"panda_name": "和花"},
    ]
    body = "".join(f"<p>{escape(item['verbatim_quote'])}</p>" for item in raw[:-1])
    body += "<ul><li><a href='/birth-news'>大熊猫和花出生</a><time>2026-09-21</time></li></ul>"
    with client(tmp_path, lambda request: html(body), ai_fixture({"/": raw})) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        run = start(api, reviewer, mode="site_crawl", site_ids=["site_xinhua"], max_pages=1)
        assert run["status"] == "completed"
        assert run["counts"]["needs_verification"] == 0
        assert run["counts"]["new_panda_candidates"] == 1
        assert [item["panda_name"] for item in run["facts"]] == ["和花"]
        assert run["facts"][0]["fact_statement"] == genuine


def test_single_page_invalid_ai_response_does_not_discard_other_pages(tmp_path):
    def web(request):
        url = str(request.url)
        if url == "https://www.panda.fr/ou-voir-des-pandas.html":
            return html('<p>Pandas</p><a href="good.html">Good</a><a href="bad.html">Bad</a>')
        if url == "https://www.panda.fr/bad.html":
            return html("<p>Long directory page with truncated AI JSON.</p>")
        if url == "https://www.panda.fr/good.html":
            return html("<p>大熊猫欢欢目前居住在法国博瓦勒动物园。</p>")
        return reject_request(request)

    def model(request):
        payload = json.loads(request.content)
        if payload["max_tokens"] == 32:
            value = "正常"
        else:
            page = json.loads(payload["messages"][1]["content"])
            path = httpx.URL(page["page_url"]).path
            if path.endswith("bad.html"):
                value = '{"facts": [{"panda_name": "欢欢"'  # truncated invalid JSON
            elif path.endswith("good.html"):
                value = json.dumps({"facts": [{
                    "panda_name": "欢欢",
                    "studbook_id": None,
                    "category": "location",
                    "fact_statement": "大熊猫欢欢目前居住在法国博瓦勒动物园",
                    "structured_fields": {"location": "法国博瓦勒动物园"},
                    "verbatim_quote": "大熊猫欢欢目前居住在法国博瓦勒动物园。",
                    "published_on": None,
                    "redline_flags": [],
                }]}, ensure_ascii=False)
            else:
                value = '{"facts": []}'
        return httpx.Response(200, json={
            "choices": [{"message": {"content": value}}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 2},
        })

    with client(tmp_path / "partial", web, model) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        run = start(api, reviewer, mode="site_crawl", site_ids=["site_panda_fr"], max_pages=3)
        assert run["status"] == "completed"
        assert run["error"] is None
        assert len(run["facts"]) == 1
        assert run["facts"][0]["panda_name"] == "欢欢"
        pages_by_url = {p["url"]: p for p in run["pages"]}
        assert pages_by_url["https://www.panda.fr/bad.html"]["extraction_error"] == "ai_invalid_research_response"

    def web_all_bad(request):
        if str(request.url) == "https://www.panda.fr/only-bad.html":
            return html("<p>Single page whose AI output is truncated.</p>")
        return reject_request(request)

    def model_all_bad(request):
        payload = json.loads(request.content)
        value = "正常" if payload["max_tokens"] == 32 else '{"facts": ['
        return httpx.Response(200, json={
            "choices": [{"message": {"content": value}}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 2},
        })

    with client(tmp_path / "all_bad", web_all_bad, model_all_bad) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        site = api.post(SITES, headers=reviewer, json={
            "name": "Panda.fr", "base_url": "https://www.panda.fr/only-bad.html",
            "trust_tier": "C_community", "priority": 55,
        }).json()
        run = start(api, reviewer, mode="site_crawl", site_ids=[site["id"]], max_pages=1)
        assert run["status"] == "failed"
        assert run["error"] == "ai_invalid_research_response"
        assert run["facts"] == []


def test_consolidate_field_comparisons_merges_same_field_sources():
    from backend.active_research import consolidate_field_comparisons

    rows = [
        {"field_key": "current_location", "field_label": "现居地", "candidate_value": "卧龙",
         "fact_id": "f1", "status": "conflict",
         "evidence": {"source_name": "S1", "source_url": "https://a.example/1",
                      "published_on": "2026-01-01", "verbatim_quote": "q1"}},
        {"field_key": "current_location", "field_label": "现居地", "candidate_value": "卧龙",
         "fact_id": "f2", "status": "conflict",
         "evidence": {"source_name": "S2", "source_url": "https://b.example/2",
                      "published_on": "2026-01-02", "verbatim_quote": "q2"}},
        {"field_key": "current_location", "field_label": "现居地", "candidate_value": "卧龙",
         "fact_id": "f3", "status": "conflict",
         "evidence": {"source_name": "S3", "source_url": "https://c.example/3",
                      "published_on": "2026-01-03", "verbatim_quote": "q3"}},
    ]
    merged = consolidate_field_comparisons(rows)
    assert len(merged) == 1
    assert merged[0]["field_key"] == "current_location"
    assert [source["source_name"] for source in merged[0]["supporting_sources"]] == ["S1", "S2", "S3"]
    assert merged[0]["supporting_sources"][0]["fact_id"] == "f1"


def test_cancel_endpoint_requires_review_scope_and_is_idempotent(tmp_path):
    with client(tmp_path) as api:
        reviewer, admin, viewer = auth(api, "reviewer"), auth(api, "admin"), auth(api, "viewer")
        configure_ai(api, admin)
        plan = api.app.state.research.start(RunInput(mode="site_crawl", max_pages=4), "reviewer")
        run_id = plan.run["id"]
        try:
            forbidden = api.post(f"{RUNS}/{run_id}/cancel", headers=viewer)
            assert forbidden.status_code == 403

            first = api.post(f"{RUNS}/{run_id}/cancel", headers=reviewer)
            assert first.status_code == 200 and first.json()["status"] == "stopping"
            second = api.post(f"{RUNS}/{run_id}/cancel", headers=reviewer)
            assert second.status_code == 200 and second.json()["status"] == "stopping"

            detail = api.get(f"{RUNS}/{run_id}", headers=reviewer).json()
            assert detail["cancel_requested"] is True
            assert [event["kind"] for event in detail["events"]].count("cancel") == 1
            assert detail["events"][-1]["actor"] == "system"
            assert api.post(f"{RUNS}/run_missing/cancel", headers=reviewer).status_code == 404
        finally:
            with active_research._CANCEL_LOCK:
                active_research._CANCEL_EVENTS.pop(run_id, None)


def test_cancelled_run_stops_at_checkpoint_preserving_results_and_events(tmp_path):
    def web(request):
        with active_research._CANCEL_LOCK:
            for event in active_research._CANCEL_EVENTS.values():
                event.set()
        return html("<p>团团今天吃了竹子，状态良好。</p>")

    with client(tmp_path, web) as api:
        reviewer, admin = auth(api, "reviewer"), auth(api, "admin")
        configure_ai(api, admin)
        created = api.post(SITES, headers=reviewer, json={
            "name": "取消测试站", "base_url": "https://cancel.example/", "priority": 9})
        assert created.status_code == 201

        run = start(api, reviewer, mode="site_crawl", site_ids=[created.json()["id"]], max_pages=10)
        assert run["status"] == "stopped"
        assert run["stop_reason"] == "user_cancelled"
        assert run["termination_reason"] == "user_cancelled"
        assert run["counts"]["fetched"] == 1
        assert run["counts"]["discovered"] == 1
        assert run["cost_rmb"] >= 0

        events = run["events"]
        assert [event["seq"] for event in events] == list(range(1, len(events) + 1))
        assert {"system", "crawler"} <= {event["actor"] for event in events}
        assert events[-1]["kind"] == "stopped"
        assert "保留 1 篇原文" in events[-1]["message"]

        again = api.post(f"{RUNS}/{run['id']}/cancel", headers=reviewer)
        assert again.status_code == 200 and again.json()["status"] == "stopped"
        assert api.get(f"{RUNS}/{run['id']}", headers=reviewer).json()["events"] == events


def _completed_cost_run(api, reviewer, site_name, base_url):
    created = api.post(SITES, headers=reviewer, json={"name": site_name, "base_url": base_url, "priority": 9})
    assert created.status_code == 201
    run = start(api, reviewer, mode="site_crawl", site_ids=[created.json()["id"]], max_pages=5)
    assert run["status"] in {"completed", "failed"}
    return run


def test_legacy_run_without_cost_start_reports_unknown_not_cumulative(tmp_path):
    def web(request):
        return html("<p>团团今天吃了竹子，状态良好。</p>")

    with client(tmp_path, web) as api:
        reviewer, admin = auth(api, "reviewer"), auth(api, "admin")
        configure_ai(api, admin)
        run = _completed_cost_run(api, reviewer, "费用历史站", "https://cost-legacy.example/")
        with sqlite3.connect(tmp_path / "research.sqlite3") as db:
            row = db.execute("SELECT data FROM research_runs WHERE id=?", (run["id"],)).fetchone()
            legacy = json.loads(row[0])
            legacy.pop("cost_micros_start", None)
            legacy.pop("cost_rmb", None)
            legacy.update(id="run_legacy", created_at="2020-01-01T00:00:00Z", status="completed")
            db.execute("INSERT INTO research_runs VALUES (?, ?, ?)",
                       (legacy["id"], legacy["created_at"], json.dumps(legacy, ensure_ascii=False)))
            # A buggy cumulative subtraction would surface this ~¥3.62 as the run's cost.
            db.execute("INSERT INTO ai_usage VALUES (?,?,?,?,?,?,?,?,?)",
                       ("legacy_usage", "2026-03", "deepseek", "deepseek-chat", "active_research", 0,
                        3_620_000, 1, 1))
        detail = api.get(f"{RUNS}/run_legacy", headers=reviewer)
        assert detail.status_code == 200
        assert detail.json()["cost_rmb"] is None
        listed = {item["id"]: item for item in api.get(RUNS, headers=reviewer).json()}
        assert listed["run_legacy"]["cost_rmb"] is None


def test_completed_run_freezes_cost_after_newer_usage_rows(tmp_path):
    def web(request):
        return html("<p>团团今天吃了竹子，状态良好。</p>")

    with client(tmp_path, web) as api:
        reviewer, admin = auth(api, "reviewer"), auth(api, "admin")
        configure_ai(api, admin)
        run = _completed_cost_run(api, reviewer, "费用冻结站", "https://cost-freeze.example/")
        assert run["cost_rmb"] is not None
        frozen = run["cost_rmb"]
        with sqlite3.connect(tmp_path / "research.sqlite3") as db:
            db.execute("INSERT INTO ai_usage VALUES (?,?,?,?,?,?,?,?,?)",
                       ("later_usage", "2026-03", "deepseek", "deepseek-chat", "active_research", 0,
                        12_000_000, 1, 1))
        detail = api.get(f"{RUNS}/{run['id']}", headers=reviewer).json()
        assert detail["cost_rmb"] == frozen
        listed = {item["id"]: item for item in api.get(RUNS, headers=reviewer).json()}
        assert listed[run["id"]]["cost_rmb"] == frozen
