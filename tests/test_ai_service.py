from concurrent.futures import ThreadPoolExecutor
import importlib
import json
import ssl
from threading import Event

from cryptography.fernet import Fernet
import httpx
from fastapi.testclient import TestClient
import pytest

import backend.ai_service as ai_service_mod
from backend.ai_service import chat_completions_url, normalize_proxy_url, select_proxy_for_url
from backend.main import Settings, create_app
from backend.store import StoreError
from tests.test_v4 import approve, authenticate, import_workbook


BASE = "/api/v1/ai-service"
KEY = "synthetic-key-for-local-malformed-response-proof"
CONFIG = {"provider": "qwen", "model": "qwen-flash", "api_key": KEY}


def test_admin_connect_save_secrecy_and_restart(tmp_path):
    path = tmp_path / "ai.sqlite"
    master = Fernet.generate_key().decode()
    calls = []

    def provider(request):
        data = json.loads(request.content)
        calls.append(data)
        assert request.url == "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
        assert request.headers["Authorization"] == f"Bearer {KEY}"
        assert data["messages"] == [{"role": "user", "content": "请只回复：正常。"}]
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "正常"}}],
            "usage": {"prompt_tokens": 9, "completion_tokens": 2},
        })

    settings = Settings(path=path, ai_master_key=master, allow_guest_demo=True,
                        accounts={"admin": approve("admin"), "review": approve()})
    transport = httpx.MockTransport(provider)
    with TestClient(create_app(settings, test_ai_transport=transport), base_url="http://localhost") as api:
        assert api.get("/health").json()["ai_service_status"] == "unconfigured"
        assert api.get(BASE + "/settings").status_code == 401
        guest = authenticate(api, "guest_demo")
        reviewer = authenticate(api, "reviewer", "review")
        for headers in (guest, reviewer):
            assert api.get(BASE + "/settings", headers=headers).status_code == 403
            assert api.post(BASE + "/test", headers=headers, json=CONFIG).status_code == 403
        admin = authenticate(api, "admin", "admin")
        invalid = api.post(BASE + "/test", headers=admin, json={**CONFIG, "api_key": KEY * 20})
        assert invalid.status_code == 422 and KEY not in invalid.text
        assert api.post(BASE + "/settings", headers=admin, json=CONFIG).json() == {"detail": "ai_test_required"}
        tested = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert tested.is_success and KEY not in tested.text and len(calls) == 1
        proof = {"test_receipt": tested.json()["test_receipt"]}
        changed = api.post(BASE + "/settings", headers=admin, json={**CONFIG, **proof, "model": "qwen-plus"})
        assert changed.status_code == 422 and len(calls) == 1
        saved = api.post(BASE + "/settings", headers=admin, json={**CONFIG, **proof})
        assert saved.is_success and KEY not in saved.text
        assert saved.json()["saved"]["has_key"] and saved.json()["saved"]["revision"] == 1
        assert saved.json()["connection_mode"] == "simulated"
        assert saved.json()["usage"]["input_tokens"] == 9
        assert api.get("/health").json()["ai_service_status"] == "test_only"
        assert api.post(BASE + "/settings", headers=admin, json={**CONFIG, **proof}).status_code == 409
        assert KEY.encode() not in path.read_bytes()

    with TestClient(create_app(settings, test_ai_transport=transport), base_url="http://localhost") as api:
        admin = authenticate(api, "admin", "admin")
        stored = api.get(BASE + "/settings", headers=admin)
        assert stored.json()["saved"]["has_key"] and KEY not in stored.text
        cap_zero = api.post(BASE + "/settings", headers=admin, json={
            **CONFIG, "api_key": None, "expected_revision": 1, "monthly_limit_yuan": 0,
        })
        assert cap_zero.is_success
        limit = api.post(BASE + "/test", headers=admin, json={
            **CONFIG, "api_key": None, "expected_revision": 2, "monthly_limit_yuan": 20,
        })
        assert limit.status_code == 409 and limit.json() == {"detail": "ai_budget_exceeded"}
        assert len(calls) == 1
        assert api.get("/health").json()["ai_service_status"] == "budget_reached"


def test_budget_reservation_and_authorized_jobs(tmp_path):
    started = Event()
    unblock = Event()
    responses = []
    work_requests = []

    def vendor(request):
        data = json.loads(request.content)
        if data["max_tokens"] == 32:
            return response("正常")
        work_requests.append(data)
        if len(work_requests) == 2:
            started.set()
            assert unblock.wait(5)
        statement = json.loads(data["messages"][1]["content"])["statement"]
        return response(json.dumps({"clauses": [statement]}, ensure_ascii=False))

    def response(content):
        responses.append(content)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": content}}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 2},
        })

    settings = Settings(path=tmp_path / "approved.sqlite", ai_master_key=Fernet.generate_key().decode(),
                        ai_workload_approved=True, allow_guest_demo=True,
                        accounts={"admin": approve("admin"), "review": approve()})
    with TestClient(create_app(settings, test_ai_transport=httpx.MockTransport(vendor)), base_url="http://localhost") as api:
        admin = authenticate(api, "admin", "admin")
        reviewer = authenticate(api, "reviewer", "review")
        config = {**CONFIG, "monthly_limit_yuan": "0.02"}
        ticket = api.post(BASE + "/test", headers=admin, json=config).json()
        assert api.post(BASE + "/settings", headers=admin, json={**config, "test_receipt": ticket["test_receipt"]}).is_success
        assert api.get("/health").json()["ai_service_status"] == "ready"

        fixture = api.post("/api/v1/batches/demo", headers=reviewer).json()
        assert api.post(f"/api/v1/batches/{fixture['id']}/verify", headers=reviewer).status_code == 202
        assert not work_requests

        official = import_workbook(api, "institution_official", admin)
        queued = api.post(f"/api/v1/batches/{official['id']}/verify", headers=reviewer)
        assert queued.status_code == 202
        entry = api.get(f"/api/v1/entries/{official['entries'][0]['id']}", headers=reviewer).json()
        assert entry["runs"][0]["model_tokens"] == 5 and len(work_requests) == 1

        service = api.app.state.ai_service
        data = json.dumps({"statement": "合成句子" * 100})
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(service.decompose, data, revision=1)
            try:
                assert started.wait(5)
                with pytest.raises(StoreError, match="ai_budget_exceeded"):
                    service.decompose(data, revision=1)
            finally:
                unblock.set()
            assert first.result(timeout=5)[1] == 5
        assert len(responses) == 3
        assert api.get(BASE + "/settings", headers=admin).json()["usage"]["requests"] == 3


@pytest.mark.parametrize("provider_status, expected", [(401, "ai_provider_auth"), (429, "ai_provider_limit"), (503, "ai_provider_error")])
def test_chinese_error_codes_never_expose_upstream_content(tmp_path, provider_status, expected):
    def vendor(_request):
        return httpx.Response(provider_status, json={"error": KEY})

    config = Settings(path=tmp_path / "error.db", ai_master_key=Fernet.generate_key().decode(),
                      accounts={"admin": approve("admin")})
    with TestClient(create_app(config, test_ai_transport=httpx.MockTransport(vendor)), base_url="http://localhost") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert result.status_code == 502 and result.json() == {"detail": expected}
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
        assert usage["unconfirmed"] == (1 if provider_status >= 500 else 0)


def test_readonly_fields_rejected_and_saved_config_retest_flow(tmp_path):
    calls = []

    def provider(request):
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "正常"}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2},
        })

    settings = Settings(path=tmp_path / "retest.sqlite", ai_master_key=Fernet.generate_key().decode(),
                        accounts={"admin": approve("admin")})
    with TestClient(create_app(settings, test_ai_transport=httpx.MockTransport(provider)), base_url="http://localhost") as api:
        admin = authenticate(api, "admin", "admin")
        blank_before_save = api.post(BASE + "/test", headers=admin, json={
            "provider": "deepseek", "model": "deepseek-chat", "api_key": "",
        })
        assert blank_before_save.status_code == 422 and blank_before_save.json() == {"detail": "ai_key_required"}

        ds_cfg = {"provider": "deepseek", "model": "deepseek-chat", "api_key": KEY}
        for extra_field in ("has_key", "revision", "tested_at"):
            bad = api.post(BASE + "/test", headers=admin, json={**ds_cfg, extra_field: 1})
            assert bad.status_code == 422 and bad.json() == {"detail": "ai_invalid_settings"}
            assert KEY not in bad.text

        tested = api.post(BASE + "/test", headers=admin, json=ds_cfg)
        assert tested.is_success
        receipt = tested.json()["test_receipt"]
        bad_save = api.post(BASE + "/settings", headers=admin, json={**ds_cfg, "test_receipt": receipt, "has_key": True})
        assert bad_save.status_code == 422 and bad_save.json() == {"detail": "ai_invalid_settings"}

        saved = api.post(BASE + "/settings", headers=admin, json={**ds_cfg, "test_receipt": receipt})
        assert saved.is_success
        assert saved.json()["saved"]["monthly_limit_yuan"] == "20.00"
        assert saved.json()["saved"]["revision"] == 1

        retest_none = api.post(BASE + "/test", headers=admin, json={
            "provider": "deepseek", "model": "deepseek-chat", "api_key": None,
            "monthly_limit_yuan": "20.00", "timeout_seconds": 15, "expected_revision": 1,
        })
        assert retest_none.is_success

        retest_blank = api.post(BASE + "/test", headers=admin, json={
            "provider": "deepseek", "model": "deepseek-flash", "api_key": "   ",
            "monthly_limit_yuan": "30.00", "timeout_seconds": 20, "expected_revision": 1,
        })
        assert retest_blank.is_success
        saved_two = api.post(BASE + "/settings", headers=admin, json={
            "provider": "deepseek", "model": "deepseek-flash", "api_key": "",
            "monthly_limit_yuan": "30.00", "timeout_seconds": 20, "expected_revision": 1,
            "test_receipt": retest_blank.json()["test_receipt"],
        })
        assert saved_two.is_success
        assert saved_two.json()["saved"]["revision"] == 2
        assert saved_two.json()["saved"]["monthly_limit_yuan"] == "30.00"
        assert len(calls) == 3


def test_deepseek_url_path_default_model_and_payload(tmp_path):
    assert chat_completions_url("https://api.deepseek.com") == "https://api.deepseek.com/chat/completions"
    assert chat_completions_url("https://api.deepseek.com/") == "https://api.deepseek.com/chat/completions"

    captured = []

    def provider(request):
        captured.append((str(request.url), json.loads(request.content)))
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "正常"}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 1},
        })

    settings = Settings(path=tmp_path / "deepseek.sqlite", ai_master_key=Fernet.generate_key().decode(),
                        accounts={"admin": approve("admin")})
    with TestClient(create_app(settings, test_ai_transport=httpx.MockTransport(provider)), base_url="http://localhost") as api:
        admin = authenticate(api, "admin", "admin")
        initial = api.get(BASE + "/settings", headers=admin).json()
        deepseek = next(item for item in initial["providers"] if item["id"] == "deepseek")
        assert deepseek["base_url"] == "https://api.deepseek.com"
        assert deepseek["models"][0] == "deepseek-chat"
        assert set(["deepseek-chat", "deepseek-flash", "deepseek-v4-pro"]) <= set(deepseek["models"])

        res = api.post(BASE + "/test", headers=admin, json={
            "provider": "deepseek", "model": deepseek["models"][0], "api_key": KEY,
        })
        assert res.is_success
        assert captured[0][0] == "https://api.deepseek.com/chat/completions"
        assert captured[0][1]["model"] == "deepseek-chat"
        assert captured[0][1]["thinking"] == {"type": "disabled"}
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
        assert usage["input_tokens"] == 10 and usage["output_tokens"] == 1


@pytest.mark.parametrize(
    "provider_status, body, expected_detail, expected_unconfirmed",
    [
        (400, {"error": {"message": f"Model Not Exist {KEY}"}}, "ai_provider_model", 0),
        (400, {"error": {"message": f"bad param {KEY}"}}, "ai_provider_bad_request", 0),
        (402, {"error": f"insufficient balance {KEY}"}, "ai_provider_balance", 0),
        (404, {"error": f"not found {KEY}"}, "ai_provider_model", 0),
        (302, {"error": f"redirect {KEY}"}, "ai_provider_redirect", 1),
        (503, {"error": f"down {KEY}"}, "ai_provider_error", 1),
    ],
)
def test_upstream_http_errors_sanitized_with_status_header(
    tmp_path, provider_status, body, expected_detail, expected_unconfirmed
):
    def vendor(_request):
        return httpx.Response(provider_status, json=body)

    settings = Settings(path=tmp_path / "upstream.sqlite", ai_master_key=Fernet.generate_key().decode(),
                        accounts={"admin": approve("admin")})
    with TestClient(create_app(settings, test_ai_transport=httpx.MockTransport(vendor)), base_url="http://localhost") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json={"provider": "deepseek", "model": "deepseek-chat", "api_key": KEY})
        assert result.status_code == 502
        assert result.json() == {"detail": expected_detail}
        assert result.headers.get("X-AI-Upstream-Status") == str(provider_status)
        assert KEY not in result.text
        assert all(KEY not in value for value in result.headers.values())
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
        assert usage["unconfirmed"] == expected_unconfirmed


def test_proxy_normalization_selection_and_network_error_mapping(tmp_path, monkeypatch):
    assert importlib.import_module("socksio") is not None
    assert normalize_proxy_url("socks://127.0.0.1:7890") == "socks5://127.0.0.1:7890"
    assert normalize_proxy_url("https://127.0.0.1:7890") == "http://127.0.0.1:7890"
    assert normalize_proxy_url("socks5://127.0.0.1:7890") == "socks5://127.0.0.1:7890"
    assert normalize_proxy_url("127.0.0.1:7890") == "http://127.0.0.1:7890"

    monkeypatch.setattr(ai_service_mod.urllib.request, "getproxies_environment", lambda: {"no": "127.0.0.1,localhost"})
    monkeypatch.setattr(ai_service_mod.urllib.request, "getproxies_registry", lambda: {"https": "https://127.0.0.1:7890"})
    assert select_proxy_for_url("https://api.deepseek.com/chat/completions") == "http://127.0.0.1:7890"
    assert select_proxy_for_url("https://api.deepseek.com/chat/completions", {
        "https": "http://127.0.0.1:7890", "no": "*deepseek.com;localhost",
    }) is None

    real_client = httpx.Client

    class ErrorTransport(httpx.BaseTransport):
        def __init__(self, exc):
            self.exc = exc

        def handle_request(self, request):
            raise self.exc

    case_counter = 0

    def run_live_failure(proxy_url, client_builder):
        nonlocal case_counter
        case_counter += 1

        def fake_client(**kwargs):
            if "proxy" not in kwargs:
                return real_client(**kwargs)
            return client_builder(**kwargs)

        monkeypatch.setattr(ai_service_mod.httpx, "Client", fake_client)
        monkeypatch.setattr(ai_service_mod, "select_proxy_for_url", lambda _url: proxy_url)
        settings = Settings(path=tmp_path / f"net-{case_counter}.sqlite",
                            ai_master_key=Fernet.generate_key().decode(),
                            accounts={"admin": approve("admin")})
        with TestClient(create_app(settings), base_url="http://localhost") as api:
            admin = authenticate(api, "admin", "admin")
            res = api.post(BASE + "/test", headers=admin, json={"provider": "deepseek", "model": "deepseek-chat", "api_key": KEY})
            usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
            return res, usage

    def client_raising(exc):
        def _factory(**_kwargs):
            return real_client(transport=ErrorTransport(exc))
        return _factory

    res, usage = run_live_failure("socks5://127.0.0.1:7890", client_raising(httpx.ProxyError("proxy down")))
    assert res.status_code == 502 and res.json() == {"detail": "ai_provider_proxy"} and usage["unconfirmed"] == 0

    ssl_err = httpx.ConnectError("tls failed")
    ssl_err.__cause__ = ssl.SSLCertVerificationError(1, "bad cert")
    res, usage = run_live_failure("socks5://127.0.0.1:7890", client_raising(ssl_err))
    assert res.status_code == 502 and res.json() == {"detail": "ai_provider_tls"} and usage["unconfirmed"] == 0

    res, usage = run_live_failure("http://127.0.0.1:7890", client_raising(httpx.ConnectError("proxy refused")))
    assert res.status_code == 502 and res.json() == {"detail": "ai_provider_proxy"} and usage["unconfirmed"] == 0

    res, usage = run_live_failure(None, client_raising(httpx.ConnectError("refused")))
    assert res.status_code == 502 and res.json() == {"detail": "ai_provider_connection"} and usage["unconfirmed"] == 0

    def missing_socksio(**_kwargs):
        raise ImportError("socksio missing")

    res, usage = run_live_failure("socks5://127.0.0.1:7890", missing_socksio)
    assert res.status_code == 502 and res.json() == {"detail": "ai_provider_proxy"} and usage["unconfirmed"] == 0


def test_linux_without_registry_helper_uses_direct_connection(tmp_path, monkeypatch):
    # Linux CPython has no registry helper; lookup must fall back to an empty registry.
    monkeypatch.delattr(ai_service_mod.urllib.request, "getproxies_registry", raising=False)
    monkeypatch.setattr(ai_service_mod.urllib.request, "getproxies_environment", lambda: {})
    assert select_proxy_for_url("https://api.deepseek.com/chat/completions") is None
    assert select_proxy_for_url("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions") is None

    calls = []

    def provider(request):
        calls.append(request)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "正常"}}],
            "usage": {"prompt_tokens": 8, "completion_tokens": 2},
        })

    real_client = httpx.Client
    client_kwargs = []

    def fake_client(**kwargs):
        if "proxy" not in kwargs:
            return real_client(**kwargs)
        client_kwargs.append(kwargs)
        return real_client(transport=httpx.MockTransport(provider))

    monkeypatch.setattr(ai_service_mod.httpx, "Client", fake_client)
    settings = Settings(path=tmp_path / "linux-direct.sqlite",
                        ai_master_key=Fernet.generate_key().decode(),
                        accounts={"admin": approve("admin")})
    with TestClient(create_app(settings), base_url="http://localhost") as api:
        admin = authenticate(api, "admin", "admin")
        response = api.post(BASE + "/test", headers=admin,
                            json={"provider": "deepseek", "model": "deepseek-chat", "api_key": KEY})
        assert response.status_code == 200
        assert "X-AI-Diagnostic" not in response.headers
        assert "X-AI-Upstream-Status" not in response.headers
        assert KEY not in response.text
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
    assert len(client_kwargs) == 1
    assert client_kwargs[0]["proxy"] is None
    assert client_kwargs[0]["trust_env"] is False
    assert len(calls) == 1
    assert str(calls[0].url) == "https://api.deepseek.com/chat/completions"
    assert usage["unconfirmed"] == 0


def test_windows_registry_fallback_and_no_proxy_precedence(monkeypatch):
    environment = {"no": "api.deepseek.com"}
    registry = {"https": "https://127.0.0.1:7890", "no": "dashscope.aliyuncs.com"}
    monkeypatch.setattr(ai_service_mod.urllib.request, "getproxies_environment", lambda: dict(environment))
    monkeypatch.setattr(ai_service_mod.urllib.request, "getproxies_registry", lambda: dict(registry))

    # Registry supplies the proxy when the environment has none (Windows fallback).
    assert select_proxy_for_url("https://tokenhub.tencentmaas.com/v1/chat/completions") == "http://127.0.0.1:7890"
    # NO_PROXY entries from the environment and the registry are merged.
    assert select_proxy_for_url("https://api.deepseek.com/chat/completions") is None
    assert select_proxy_for_url("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions") is None

    # Environment proxies take priority; the registry helper is not consulted.
    def forbidden():
        raise AssertionError("registry consulted despite environment proxy")

    monkeypatch.setattr(ai_service_mod.urllib.request, "getproxies_environment",
                        lambda: {"https": "http://env-proxy.local:8080", "no": "dashscope.aliyuncs.com"})
    monkeypatch.setattr(ai_service_mod.urllib.request, "getproxies_registry", forbidden)
    assert select_proxy_for_url("https://api.deepseek.com/chat/completions") == "http://env-proxy.local:8080"
    assert select_proxy_for_url("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions") is None


@pytest.mark.parametrize(
    "url, no_proxy, expected",
    [
        ("https://api.deepseek.com/chat/completions", "deepseek.com", None),
        ("https://api.deepseek.com/chat/completions", "*.deepseek.com", None),
        ("https://api.deepseek.com/chat/completions", "api.deepseek.com:443", None),
        ("https://api.deepseek.com/chat/completions", "other.example", "http://127.0.0.1:7890"),
        ("https://intranet/health", "<local>", None),
        ("https://intranet.example.com/health", "<local>", "http://127.0.0.1:7890"),
        ("https://any.example/", "*", None),
    ],
)
def test_no_proxy_matching_rules(url, no_proxy, expected):
    proxies = {"https": "http://127.0.0.1:7890", "no": no_proxy}
    assert select_proxy_for_url(url, proxies) == expected


def test_extract_research_facts_max_tokens_and_text_truncation(tmp_path):
    calls = []

    def provider(request):
        data = json.loads(request.content)
        calls.append(data)
        if data["max_tokens"] == 32:
            content = "正常"
        else:
            content = json.dumps({"facts": []}, ensure_ascii=False)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": content}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5},
        })

    settings = Settings(
        path=tmp_path / "ai-extract.sqlite",
        ai_master_key=Fernet.generate_key().decode(),
        ai_workload_approved=True,
        accounts={"admin": approve("admin")},
    )
    with TestClient(create_app(settings, test_ai_transport=httpx.MockTransport(provider)), base_url="http://localhost") as api:
        admin = authenticate(api, "admin", "admin")
        tested = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert tested.is_success
        saved = api.post(BASE + "/settings", headers=admin, json={**CONFIG, "test_receipt": tested.json()["test_receipt"]})
        assert saved.is_success

        long_text = "A" * 10000
        facts, tokens = api.app.state.ai_service.extract_research_facts(
            page_url="https://example.org/pandas",
            source_name="Example",
            page_title="Pandas",
            page_published_on="2026-01-01",
            page_text=long_text,
            query="大熊猫",
        )
        assert facts == []
        assert tokens == 15
        extract_call = calls[-1]
        assert extract_call["max_tokens"] == 4000
        user_payload = json.loads(extract_call["messages"][1]["content"])
        assert len(user_payload["page_text"]) == 10000
