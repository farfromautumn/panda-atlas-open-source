"""Environment-provided AI defaults: used only when ai_settings has no row."""

import json

from cryptography.fernet import Fernet
import httpx
from fastapi.testclient import TestClient
import pytest

from backend.ai_service import AIEnvDefaults
from backend.main import Settings, create_app
from backend.store import StoreError
from tests.test_v4 import approve, authenticate

BASE = "/api/v1/ai-service"
ENV_KEY = "synthetic-env-key-for-cold-start-tests"
DB_KEY = "synthetic-db-key-for-cold-start-tests"
QWEN_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
DEEPSEEK_URL = "https://api.deepseek.com/chat/completions"


def env_defaults(**overrides):
    values = dict(provider="qwen", model="qwen-flash", api_key=ENV_KEY)
    values.update(overrides)
    return AIEnvDefaults(**values)


def clear_env(monkeypatch):
    for name in (
        "PANDA_AI_PROVIDER", "PANDA_AI_MODEL", "PANDA_AI_BASE_URL", "PANDA_AI_API_KEY",
        "PANDA_AI_MONTHLY_LIMIT_MICROS", "PANDA_AI_TIMEOUT_SECONDS",
    ):
        monkeypatch.delenv(name, raising=False)


def vendor(calls):
    def handler(request):
        calls.append((str(request.url), request.headers.get("Authorization")))
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "正常"}}],
            "usage": {"prompt_tokens": 9, "completion_tokens": 2},
        })
    return handler


def start(tmp_path, transport, *, name="cloud.sqlite3", **options):
    settings = Settings(**(dict(path=tmp_path / name, accounts={"admin": approve("admin")}) | options))
    return TestClient(create_app(settings, test_ai_transport=transport), base_url="http://localhost"), settings


def test_settings_load_ai_environment(monkeypatch, tmp_path):
    clear_env(monkeypatch)
    monkeypatch.setenv("ENCYCLOPEDIA_DB", str(tmp_path / "env.sqlite3"))
    assert Settings.load().ai_env is None
    monkeypatch.setenv("PANDA_AI_PROVIDER", "deepseek")
    monkeypatch.setenv("PANDA_AI_MODEL", "deepseek-chat")
    monkeypatch.setenv("PANDA_AI_API_KEY", ENV_KEY)
    loaded = Settings.load()
    assert loaded.ai_env.provider == "deepseek"
    assert loaded.ai_env.model == "deepseek-chat"
    assert loaded.ai_env.limit_micros == 20_000_000
    assert loaded.ai_env.timeout_seconds == 15
    assert loaded.ai_env.base_url is None
    assert ENV_KEY not in repr(loaded)
    monkeypatch.setenv("PANDA_AI_BASE_URL", "https://proxy.example.com/v1")
    monkeypatch.setenv("PANDA_AI_MONTHLY_LIMIT_MICROS", "5000000")
    monkeypatch.setenv("PANDA_AI_TIMEOUT_SECONDS", "20")
    tuned = Settings.load().ai_env
    assert tuned.base_url == "https://proxy.example.com/v1"
    assert tuned.limit_micros == 5_000_000
    assert tuned.timeout_seconds == 20


@pytest.mark.parametrize("name, value, message", [
    ("PANDA_AI_BASE_URL", "ftp://example.com/v1", "PANDA_AI_BASE_URL"),
    ("PANDA_AI_BASE_URL", "notaurl", "PANDA_AI_BASE_URL"),
    ("PANDA_AI_MONTHLY_LIMIT_MICROS", "-1", "PANDA_AI_MONTHLY_LIMIT_MICROS"),
    ("PANDA_AI_MONTHLY_LIMIT_MICROS", "abc", "PANDA_AI_MONTHLY_LIMIT_MICROS"),
    ("PANDA_AI_TIMEOUT_SECONDS", "0", "PANDA_AI_TIMEOUT_SECONDS"),
    ("PANDA_AI_TIMEOUT_SECONDS", "120", "PANDA_AI_TIMEOUT_SECONDS"),
    ("PANDA_AI_PROVIDER", "openai", "PANDA_AI_PROVIDER"),
    ("PANDA_AI_MODEL", "qwen-plus-unlisted", "PANDA_AI_MODEL"),
])
def test_settings_reject_invalid_ai_environment(monkeypatch, tmp_path, name, value, message):
    clear_env(monkeypatch)
    monkeypatch.setenv("ENCYCLOPEDIA_DB", str(tmp_path / "env.sqlite3"))
    monkeypatch.setenv("PANDA_AI_PROVIDER", "qwen")
    monkeypatch.setenv("PANDA_AI_MODEL", "qwen-flash")
    monkeypatch.setenv("PANDA_AI_API_KEY", ENV_KEY)
    monkeypatch.setenv(name, value)
    with pytest.raises(ValueError) as raised:
        Settings.load()
    assert message in str(raised.value)
    assert ENV_KEY not in str(raised.value)


def test_settings_require_complete_and_clean_ai_environment(monkeypatch, tmp_path):
    clear_env(monkeypatch)
    monkeypatch.setenv("ENCYCLOPEDIA_DB", str(tmp_path / "env.sqlite3"))
    monkeypatch.setenv("PANDA_AI_PROVIDER", "qwen")
    with pytest.raises(ValueError) as partial:
        Settings.load()
    assert "PANDA_AI" in str(partial.value) and ENV_KEY not in str(partial.value)
    monkeypatch.setenv("PANDA_AI_MODEL", "qwen-flash")
    spaced = "key with spaces that must not be echoed"
    monkeypatch.setenv("PANDA_AI_API_KEY", spaced)
    with pytest.raises(ValueError) as malformed:
        Settings.load()
    assert "PANDA_AI_API_KEY" in str(malformed.value)
    assert spaced not in str(malformed.value)


def test_environment_defaults_reported_without_secrets(tmp_path):
    calls = []
    api, _ = start(tmp_path, httpx.MockTransport(vendor(calls)), ai_env=env_defaults())
    with api:
        health = api.get("/health")
        assert health.status_code == 200
        assert health.json()["ai_service_status"] == "test_only"
        assert health.json()["ai_provider"] == "qwen"
        assert health.json()["ai_model"] == "qwen-flash"
        assert health.json()["ai_has_key"] is True
        assert ENV_KEY not in health.text
        admin = authenticate(api, "admin", "admin")
        body = api.get(BASE + "/settings", headers=admin)
        assert body.status_code == 200
        data = body.json()
        assert data["saved"] is None
        assert data["environment"] == {
            "provider": "qwen", "model": "qwen-flash", "has_key": True,
            "monthly_limit_yuan": "20.00", "timeout_seconds": 15,
        }
        assert ENV_KEY not in body.text
        assert calls == []


def test_connection_test_uses_environment_key(tmp_path):
    calls = []
    api, _ = start(tmp_path, httpx.MockTransport(vendor(calls)), ai_env=env_defaults())
    with api:
        admin = authenticate(api, "admin", "admin")
        tested = api.post(BASE + "/test", headers=admin, json={"provider": "qwen", "model": "qwen-flash"})
        assert tested.status_code == 200, tested.text
        assert tested.json()["test_receipt"] is None
        assert ENV_KEY not in tested.text
        assert calls == [(QWEN_URL, f"Bearer {ENV_KEY}")]
        missing = api.post(BASE + "/test", headers=admin, json={"provider": "deepseek", "model": "deepseek-chat"})
        assert missing.status_code == 422 and missing.json() == {"detail": "ai_key_required"}
        assert len(calls) == 1


def test_database_configuration_wins_over_environment(tmp_path):
    calls = []
    master = Fernet.generate_key().decode()
    api, _ = start(tmp_path, httpx.MockTransport(vendor(calls)), ai_env=env_defaults(), ai_master_key=master)
    with api:
        admin = authenticate(api, "admin", "admin")
        env_test = api.post(BASE + "/test", headers=admin, json={"provider": "qwen", "model": "qwen-flash"})
        assert env_test.status_code == 200
        assert calls[-1] == (QWEN_URL, f"Bearer {ENV_KEY}")

        db_cfg = {"provider": "deepseek", "model": "deepseek-chat", "api_key": DB_KEY}
        tested = api.post(BASE + "/test", headers=admin, json=db_cfg)
        assert tested.is_success
        saved = api.post(BASE + "/settings", headers=admin, json={**db_cfg, "test_receipt": tested.json()["test_receipt"]})
        assert saved.is_success
        assert saved.json()["saved"]["provider"] == "deepseek"
        assert saved.json()["environment"] == {
            "provider": "qwen", "model": "qwen-flash", "has_key": True,
            "monthly_limit_yuan": "20.00", "timeout_seconds": 15,
        }
        assert DB_KEY not in saved.text and ENV_KEY not in saved.text
        assert api.get("/health").json()["ai_provider"] == "deepseek"
        assert api.get("/health").json()["ai_model"] == "deepseek-chat"

        retest = api.post(BASE + "/test", headers=admin, json={
            "provider": "deepseek", "model": "deepseek-chat", "api_key": None, "expected_revision": 1,
        })
        assert retest.status_code == 200
        assert calls[-1] == (DEEPSEEK_URL, f"Bearer {DB_KEY}")

        env_retest = api.post(BASE + "/test", headers=admin, json={
            "provider": "qwen", "model": "qwen-flash", "expected_revision": 1,
        })
        assert env_retest.status_code == 200
        assert calls[-1] == (QWEN_URL, f"Bearer {ENV_KEY}")


def test_environment_base_url_override(tmp_path):
    calls = []
    env = env_defaults(base_url="http://127.0.0.1:9000/v1/")
    api, _ = start(tmp_path, httpx.MockTransport(vendor(calls)), ai_env=env)
    with api:
        admin = authenticate(api, "admin", "admin")
        tested = api.post(BASE + "/test", headers=admin, json={"provider": "qwen", "model": "qwen-flash"})
        assert tested.status_code == 200, tested.text
        assert calls[-1] == ("http://127.0.0.1:9000/v1/chat/completions", f"Bearer {ENV_KEY}")


def test_environment_supports_approved_workloads(tmp_path):
    calls = []

    def handler(request):
        payload = json.loads(request.content)
        calls.append((str(request.url), request.headers.get("Authorization")))
        content = "正常" if payload["max_tokens"] == 32 else json.dumps({"clauses": ["原文片段"]}, ensure_ascii=False)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": content}}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 2},
        })

    api, _ = start(tmp_path, httpx.MockTransport(handler), ai_env=env_defaults(), ai_workload_approved=True)
    with api:
        assert api.get("/health").json()["ai_service_status"] == "ready"
        service = api.app.state.ai_service
        assert service.managed_revision() == 0
        assert service.require_workload_ready() == 0
        clauses, tokens = service.decompose(json.dumps({"statement": "原文"}), revision=0)
        assert clauses == {"clauses": ["原文片段"]}
        assert tokens == 7
        assert calls[-1] == (QWEN_URL, f"Bearer {ENV_KEY}")
        with pytest.raises(StoreError, match="ai_settings_changed"):
            service.decompose("{}", revision=1)

    blocked, _ = start(tmp_path, httpx.MockTransport(handler), name="blocked.sqlite3",
                        ai_env=env_defaults(), ai_workload_approved=False)
    with blocked:
        assert blocked.get("/health").json()["ai_service_status"] == "test_only"
        with pytest.raises(StoreError, match="ai_workload_not_approved"):
            blocked.app.state.ai_service.require_workload_ready()


def test_environment_key_never_logged(tmp_path, caplog):
    calls = []
    api, _ = start(tmp_path, httpx.MockTransport(vendor(calls)), ai_env=env_defaults())
    with caplog.at_level("DEBUG"):
        with api:
            admin = authenticate(api, "admin", "admin")
            api.post(BASE + "/test", headers=admin, json={"provider": "qwen", "model": "qwen-flash"})
            api.get(BASE + "/settings", headers=admin)
            api.get("/health")
    assert ENV_KEY not in caplog.text
