import json
import ssl

from cryptography.fernet import Fernet
import httpx
from fastapi.testclient import TestClient
import pytest

from backend.main import Settings, create_app
from tests.test_v4 import approve, authenticate


BASE = "/api/v1/ai-service"
KEY = "synthetic-diagnostic-fixture-key"
CONFIG = {"provider": "deepseek", "model": "deepseek-chat", "api_key": KEY}
SECRET_URL = "https://user:secret@example.invalid/private"
ALLOWED_DIAGNOSTICS = {
    "upstream_http", "response_too_large", "non_json", "invalid_shape", "json_error",
    "empty_content", "truncated", "content_filtered", "unclassified",
    "timeout", "timeout_connect", "timeout_read", "timeout_write", "timeout_pool",
    "proxy_error", "tls_error", "connect_error", "network_error",
}
ALLOWED_FINISH_REASONS = {"stop", "length", "content_filter", "tool_calls", "insufficient_system_resource"}


def make_api(tmp_path, handler, name):
    settings = Settings(path=tmp_path / name, ai_master_key=Fernet.generate_key().decode(),
                        accounts={"admin": approve("admin")})
    return TestClient(create_app(settings, test_ai_transport=httpx.MockTransport(handler)),
                      base_url="http://localhost")


def assert_diagnostics_whitelisted(result):
    diagnostic = result.headers.get("X-AI-Diagnostic")
    if diagnostic is not None:
        assert diagnostic in ALLOWED_DIAGNOSTICS
    finish_reason = result.headers.get("X-AI-Finish-Reason")
    if finish_reason is not None:
        assert finish_reason in ALLOWED_FINISH_REASONS
    status = result.headers.get("X-AI-Upstream-Status")
    if status is not None:
        assert len(status) == 3 and status.isdigit() and 100 <= int(status) <= 599


def assert_no_leak(result, *fragments):
    for fragment in fragments:
        assert fragment not in result.text
        assert all(fragment not in value for value in result.headers.values())


def test_connection_test_legal_receipt_and_budget_roundtrip(tmp_path):
    seen = []

    def vendor(request):
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "正常。"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 12, "completion_tokens": 3},
        })

    with make_api(tmp_path, vendor, "receipt.sqlite") as api:
        admin = authenticate(api, "admin", "admin")
        tested = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert tested.status_code == 200
        receipt = tested.json()["test_receipt"]
        assert receipt and "X-AI-Diagnostic" not in tested.headers
        assert_no_leak(tested, KEY)
        assert seen[0]["max_tokens"] == 32
        assert seen[0]["messages"] == [{"role": "user", "content": "请只回复：正常。"}]

        saved = api.post(BASE + "/settings", headers=admin, json={**CONFIG, "test_receipt": receipt})
        assert saved.status_code == 200
        assert saved.json()["saved"]["revision"] == 1
        usage = saved.json()["usage"]
        assert (usage["requests"], usage["input_tokens"], usage["output_tokens"]) == (1, 12, 3)
        assert usage["unconfirmed"] == 0 and usage["charged_micros"] > 0
        assert_no_leak(saved, KEY)


@pytest.mark.parametrize("status, body, detail, unconfirmed", [
    (400, {"error": {"message": f"Model Not Exist {KEY} {SECRET_URL}"}}, "ai_provider_model", 0),
    (401, {"error": {"message": f"Invalid API key {KEY}"}}, "ai_provider_auth", 0),
    (402, {"error": f"insufficient balance {KEY}"}, "ai_provider_balance", 0),
    (429, {"error": f"rate limited {KEY}"}, "ai_provider_limit", 0),
    (500, {"error": f"upstream down {KEY} {SECRET_URL}"}, "ai_provider_error", 1),
    (302, {"error": f"redirect {KEY}"}, "ai_provider_redirect", 1),
])
def test_upstream_http_diagnostics_are_sanitized(tmp_path, status, body, detail, unconfirmed):
    def vendor(_request):
        return httpx.Response(status, json=body)

    with make_api(tmp_path, vendor, f"http-{status}.sqlite") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert result.status_code == 502 and result.json() == {"detail": detail}
        assert result.headers.get("X-AI-Upstream-Status") == str(status)
        assert result.headers.get("X-AI-Diagnostic") == "upstream_http"
        assert_diagnostics_whitelisted(result)
        assert_no_leak(result, KEY, SECRET_URL)
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
        assert usage["unconfirmed"] == unconfirmed


@pytest.mark.parametrize("response_kwargs, category", [
    ({"text": "<html>gateway error synthetic body</html>", "headers": {"Content-Type": "text/html"}}, "non_json"),
    ({"json": {"error": {"message": "wrapped failure", "code": "synthetic_code"}}}, "json_error"),
])
def test_200_body_diagnostics_never_expose_body(tmp_path, response_kwargs, category):
    body_text = response_kwargs.get("text", json.dumps(response_kwargs.get("json")))

    def vendor(_request):
        return httpx.Response(200, **response_kwargs)

    with make_api(tmp_path, vendor, f"body-{category}.sqlite") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert result.status_code == 502 and result.json() == {"detail": "ai_provider_response"}
        assert result.headers.get("X-AI-Diagnostic") == category
        assert result.headers.get("X-AI-Upstream-Status") == "200"
        assert_diagnostics_whitelisted(result)
        assert_no_leak(result, KEY, SECRET_URL, body_text)


@pytest.mark.parametrize("choices, category, finish_header", [
    ([{"message": {"content": ""}, "finish_reason": "length"}], "truncated", "length"),
    ([{"message": {"content": "   "}, "finish_reason": "content_filter"}], "content_filtered", "content_filter"),
    ([{"message": {"content": None}, "finish_reason": "stop"}], "empty_content", "stop"),
    ([{"message": {"content": ""}, "finish_reason": "vendor_specific_unknown"}], "empty_content", None),
    ([], "invalid_shape", None),
    ({"message": {"content": "正常。"}}, "invalid_shape", None),
    ([{"finish_reason": "stop"}], "invalid_shape", None),
    ([{"message": {"content": ["正常。"]}, "finish_reason": "stop"}], "invalid_shape", None),
])
def test_empty_content_and_finish_reason_diagnostics(tmp_path, choices, category, finish_header):
    def vendor(_request):
        return httpx.Response(200, json={"choices": choices})

    with make_api(tmp_path, vendor, f"content-{category}-{finish_header}.sqlite") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert result.status_code == 502 and result.json() == {"detail": "ai_provider_response"}
        assert result.headers.get("X-AI-Diagnostic") == category
        assert result.headers.get("X-AI-Upstream-Status") == "200"
        assert result.headers.get("X-AI-Finish-Reason") == finish_header
        assert_diagnostics_whitelisted(result)
        assert_no_leak(result, KEY)


@pytest.mark.parametrize("exc, category", [
    (httpx.ConnectTimeout("connect timed out"), "timeout_connect"),
    (httpx.ReadTimeout("read timed out"), "timeout_read"),
    (httpx.WriteTimeout("write timed out"), "timeout_write"),
    (httpx.PoolTimeout("pool timed out"), "timeout_pool"),
    (httpx.TimeoutException("generic timeout"), "timeout"),
])
def test_timeout_phase_diagnostics_keep_unconfirmed_usage(tmp_path, exc, category):
    def vendor(_request):
        raise exc

    with make_api(tmp_path, vendor, f"timeout-{category}.sqlite") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert result.status_code == 502 and result.json() == {"detail": "ai_provider_timeout"}
        assert result.headers.get("X-AI-Diagnostic") == category
        assert result.headers.get("X-AI-Upstream-Status") is None
        assert_diagnostics_whitelisted(result)
        assert_no_leak(result, KEY)
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
        assert usage["requests"] == 1
        assert usage["input_tokens"] == 0 and usage["output_tokens"] == 0
        assert usage["unconfirmed"] == 1 and usage["charged_micros"] == 0


def test_connection_and_proxy_error_diagnostics_settle_zero_cost(tmp_path):
    def connect(_request):
        raise httpx.ConnectError("synthetic connect failure")

    with make_api(tmp_path, connect, "connect.sqlite") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert result.status_code == 502 and result.json() == {"detail": "ai_provider_connection"}
        assert result.headers.get("X-AI-Diagnostic") == "connect_error"
        assert_diagnostics_whitelisted(result)
        assert_no_leak(result, KEY)
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
        assert usage["unconfirmed"] == 0 and usage["charged_micros"] == 0

    def proxy(_request):
        raise httpx.ProxyError("synthetic proxy failure")

    with make_api(tmp_path, proxy, "proxy.sqlite") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert result.status_code == 502 and result.json() == {"detail": "ai_provider_proxy"}
        assert result.headers.get("X-AI-Diagnostic") == "proxy_error"
        assert_diagnostics_whitelisted(result)
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
        assert usage["unconfirmed"] == 0 and usage["charged_micros"] == 0


def test_tls_error_diagnostic(tmp_path):
    failure = httpx.ConnectError("synthetic tls failure")
    failure.__cause__ = ssl.SSLCertVerificationError(1, "synthetic certificate failure")

    def tls(_request):
        raise failure

    with make_api(tmp_path, tls, "tls.sqlite") as api:
        admin = authenticate(api, "admin", "admin")
        result = api.post(BASE + "/test", headers=admin, json=CONFIG)
        assert result.status_code == 502 and result.json() == {"detail": "ai_provider_tls"}
        assert result.headers.get("X-AI-Diagnostic") == "tls_error"
        assert_diagnostics_whitelisted(result)
        assert_no_leak(result, KEY, "synthetic certificate failure")
        usage = api.get(BASE + "/settings", headers=admin).json()["usage"]
        assert usage["unconfirmed"] == 0 and usage["charged_micros"] == 0
