import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

from fastapi.testclient import TestClient

from backend.auth import Account
from backend.main import Settings, create_app


PATH = "/api/v1/intake/demo"


def auth_header(api, **credentials):
    response = api.post("/api/v1/auth/login", json=credentials)
    assert response.status_code == 200
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def test_start_scan_dedupe_and_review_in_separate_database(tmp_path):
    path = tmp_path / "workbench.sqlite3"
    settings = Settings(path=path, intake_demo_enabled=True, allow_guest_demo=True,
                        accounts={"fixture-reviewer": Account(role="reviewer", password="fixture-password")})
    with TestClient(create_app(settings), base_url="http://localhost") as api:
        assert api.get("/health").json()["intake_demo_enabled"]
        assert api.get(PATH).status_code == 401
        guest = auth_header(api, role="guest_demo")
        assert api.get(PATH, headers=guest).status_code == 403
        assert api.post(PATH + "/scan", headers=guest).status_code == 403
        headers = auth_header(api, username="fixture-reviewer", password="fixture-password")
        assert api.get(PATH, headers=headers).json()["latest"] is None

        response = api.post(PATH + "/scan", headers=headers)
        assert response.status_code == 200
        data = response.json()
        assert data["mode"] == "test_fixture"
        assert data["latest"]["actor"] == "fixture-reviewer"
        assert data["latest"]["errors"] == []
        assert sorted(outcome for _, outcome in data["latest"]["results"]) == [
            "auto_applied", "review", "review", "review", "unchanged",
        ]
        updated = next(item for item in data["decisions"] if item["outcome"] == "auto_applied")
        assert (updated["base_version"], updated["version"], updated["actor"]) == (1, 2, "system")
        assert (updated["evidence"]["event_date"], updated["published_on"]) == ("2026-04-03", "2026-04-09")
        conflicts = [item for item in data["decisions"] if item["reason"] == "competing_same_date"]
        assert {item["evidence"]["new_place"] for item in conflicts} == {"测试场馆乙", "测试场馆丙"}
        assert {item["evidence"]["baseline"] for item in conflicts} == {"测试场馆甲"}

        def repeat():
            r = api.post(PATH + "/scan", headers=headers)
            assert r.status_code == 200
            assert {outcome for _, outcome in r.json()["latest"]["results"]} == {"duplicate_document"}
            assert len(r.json()["decisions"]) == 5

        with ThreadPoolExecutor(max_workers=2) as workers:
            list(workers.map(lambda _: repeat(), range(2)))

        review_route = PATH + f"/decisions/{conflicts[0]['id']}/review"
        assert api.post(review_route, headers=headers, json={"outcome": "deferred", "rationale": "  "}).status_code == 422
        review = api.post(review_route, headers=headers, json={"outcome": "deferred", "rationale": "合成争议待考"})
        assert review.status_code == 200
        assert api.post(review_route, headers=headers, json={"outcome": "rejected", "rationale": "第二次裁决"}).status_code == 409
        assert api.post(PATH + f"/decisions/{updated['id']}/review", headers=headers,
                        json={"outcome": "deferred", "rationale": "不能当作待审项"}).status_code == 404

    fixture_path = path.with_name(path.name + ".intake-demo.sqlite3")
    with closing(sqlite3.connect(fixture_path)) as db:
        assert db.execute("SELECT entity_id, version FROM versions ORDER BY 1, 2").fetchall() == [
            ("demo-01", 1), ("demo-01", 2), ("demo-02", 1), ("demo-03", 1),
        ]
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT name FROM sqlite_master WHERE name = 'versions'").fetchone() is None
    with TestClient(create_app(settings), base_url="http://localhost") as api:
        headers = auth_header(api, username="fixture-reviewer", password="fixture-password")
        result = api.get(PATH, headers=headers).json()
        assert len(result["decisions"]) == 5
        assert any(item["human_actor"] == "fixture-reviewer" for item in result["decisions"])


def test_intake_is_disabled_by_default(tmp_path):
    path = tmp_path / "workbench.sqlite3"
    with TestClient(create_app(Settings(path=path, auth_required=False, allow_guest_demo=True)),
                    base_url="http://localhost") as api:
        assert not api.get("/health").json()["intake_demo_enabled"]
        assert api.post(PATH + "/scan").status_code == 404
    assert not path.with_name(path.name + ".intake-demo.sqlite3").exists()
