"""Demo open read-only browsing: anonymous reads act as a viewer, writes stay blocked."""

from fastapi.testclient import TestClient

from backend.auth import Account
from backend.main import Settings, create_app

API = "/api/v1"
PASSWORD = "synthetic-demo-open-password"
ACCOUNTS = {name: Account(role=role, password=PASSWORD) for name, role in (
    ("open-admin", "admin"), ("open-reviewer", "reviewer"), ("open-viewer", "viewer"),
)}


def start(tmp_path, **options):
    defaults = dict(path=tmp_path / "demo-open.sqlite3", accounts=ACCOUNTS, demo_open_readonly=True)
    settings = Settings(**(defaults | options))
    return TestClient(create_app(settings), base_url="http://localhost"), settings


def login(api, username):
    response = api.post(f"{API}/auth/login", json={"username": username, "password": PASSWORD})
    assert response.status_code == 200, response.text
    return {"Authorization": "Bearer " + response.json()["access_token"]}


def test_settings_load_demo_open_readonly_variable(monkeypatch, tmp_path):
    monkeypatch.setenv("ENCYCLOPEDIA_DB", str(tmp_path / "settings.sqlite3"))
    monkeypatch.delenv("PANDA_DEMO_OPEN_READONLY", raising=False)
    assert Settings.load().demo_open_readonly is False
    monkeypatch.setenv("PANDA_DEMO_OPEN_READONLY", "true")
    assert Settings.load().demo_open_readonly is True


def test_health_reports_demo_open_readonly_flag(tmp_path):
    api, _ = start(tmp_path)
    with api:
        assert api.get("/health").json()["demo_open_readonly"] is True
    api, _ = start(tmp_path, path=tmp_path / "closed.sqlite3", demo_open_readonly=False)
    with api:
        assert api.get("/health").json()["demo_open_readonly"] is False


def test_anonymous_reads_identify_as_demo_viewer(tmp_path):
    api, _ = start(tmp_path, mirror_read_only=True)
    with api:
        me = api.get(f"{API}/auth/me")
        assert me.status_code == 200
        assert me.json() == {"username": "demo", "role": "viewer"}
        batches = api.get(f"{API}/batches")
        assert batches.status_code == 200 and batches.json() == []


def test_anonymous_writes_stay_blocked_by_mirror_read_only(tmp_path):
    api, _ = start(tmp_path, mirror_read_only=True)
    with api:
        for response in (
            api.post(f"{API}/experiences", json={}),
            api.post(f"{API}/watched-sites", json={}),
            api.put(f"{API}/watched-sites/site_x", json={}),
            api.delete(f"{API}/watched-sites/site_x"),
        ):
            assert response.status_code == 403, response.text
            assert response.json() == {"detail": "mirror_read_only"}
        # Logout stays whitelisted; the anonymous demo session is a no-op.
        assert api.post(f"{API}/auth/logout").status_code == 204


def test_anonymous_writes_stay_blocked_by_viewer_role_without_mirror(tmp_path):
    api, _ = start(tmp_path, mirror_read_only=False)
    with api:
        response = api.post(f"{API}/experiences", json={})
        assert response.status_code == 403
        assert response.json() == {"detail": "viewer_read_only"}


def test_admin_login_overrides_demo_identity_and_writes_stay_mirror_blocked(tmp_path):
    api, _ = start(tmp_path, mirror_read_only=True)
    with api:
        admin = login(api, "open-admin")
        assert api.get(f"{API}/auth/me", headers=admin).json() == {"username": "open-admin", "role": "admin"}
        assert api.get(f"{API}/batches", headers=admin).status_code == 200
        blocked = api.post(f"{API}/ai-service/settings", headers=admin, json={})
        assert blocked.status_code == 403
        assert blocked.json() == {"detail": "mirror_read_only"}
        # Logging out drops back to anonymous demo browsing on the next request.
        assert api.post(f"{API}/auth/logout", headers=admin).status_code == 204
        assert api.get(f"{API}/auth/me", headers=admin).status_code == 401
        assert api.get(f"{API}/auth/me").json() == {"username": "demo", "role": "viewer"}


def test_guest_demo_stays_disabled_with_demo_open_readonly(tmp_path):
    api, _ = start(tmp_path, mirror_read_only=True)
    with api:
        guest = api.post(f"{API}/auth/login", json={"role": "guest_demo"})
        assert guest.status_code == 403
        assert guest.json() == {"detail": "guest_demo_disabled"}


def test_invalid_token_header_is_not_downgraded_to_demo_viewer(tmp_path):
    api, _ = start(tmp_path, mirror_read_only=True)
    with api:
        response = api.get(f"{API}/auth/me", headers={"Authorization": "Bearer not-a-real-token"})
        assert response.status_code == 401
        assert response.json() == {"detail": "invalid_or_expired_token"}


def test_disabled_flag_keeps_anonymous_requests_unauthenticated(tmp_path):
    api, _ = start(tmp_path, demo_open_readonly=False)
    with api:
        response = api.get(f"{API}/batches")
        assert response.status_code == 401
        assert response.json() == {"detail": "bearer_token_required"}
        assert api.get("/health").json()["demo_open_readonly"] is False
