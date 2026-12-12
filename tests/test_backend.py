import json
from collections import Counter
from hashlib import sha256
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from langchain.chat_models import init_chat_model
from pydantic import ValidationError

from backend.main import Settings, create_app
from backend.models import BatchInput, Entry, Profile, Source
from backend.store import Store, StoreError
from backend.verification import Audit, Extraction, Routes, Verifier


FIELDS = {"status": "Status", "opened": "Opened", "district": "District", "area": "Area"}
ORIGINAL = {"status": "open", "opened": "1880", "district": "West", "area": None}
PAGE_A = b"""<article>
<p>Fixture Garden Status is <b>open</b>.</p>
<p>Fixture Garden Opened in 1890.</p>
<p>Fixture Garden District is East.</p>
<p>The budget of Fixture Garden was 1200 units.</p>
</article>"""
PAGE_B = b"Fixture Garden District is West."


def payload():
    return {
        "title": "Test fixture only", "entry_type": "fixture_garden",
        "entries": [
            {"code": f"garden-{number}", "name": f"Fixture Garden {number}", "fields": ORIGINAL.copy()}
            for number in range(1, 11)
        ],
    }


def profile():
    return Profile.model_validate({
        "entry_type": "fixture_garden", "fields": FIELDS,
        "sources": {"garden-1": [
            {"key": "a", "name": "Fixture A", "url": "https://first.test/garden", "published_on": "2026-06-01"},
            {"key": "b", "name": "Fixture B", "url": "https://second.test/garden"},
        ]},
    })


def make_entry():
    return Entry(id="entry", batch_id="batch", **payload()["entries"][0])


def fixture_model(schema, data):
    if schema is Routes:
        key = data["available_sources"][0]["key"]
        return {"sources": [key]}
    if schema is Extraction:
        quotes = []
        claims = [
            ("status", "Fixture Garden Status is open", "open"),
            ("opened", "Fixture Garden Opened in 1890", "1890"),
            ("district", "Fixture Garden District is East", "East"),
            ("district", "Fixture Garden District is West", "West"),
            ("area", "The budget of Fixture Garden was 1200 units.", "1200"),
            ("area", "The budget of Fixture Garden was 1200 units.", "200"),
        ]
        for field, excerpt, value in claims:
            key = next((key for key, text in data["passages"].items() if excerpt in text), None)
            if key:
                quotes.append({"field": field, "passage": key, "excerpt": excerpt, "value": value})
        quotes.append({
            "field": "area", "passage": next(iter(data["passages"])),
            "excerpt": "made up evidence about Fixture Garden's area", "value": "made up",
        })
        return {"quotes": quotes}
    assert schema is Audit
    assert all(item["value"] not in {"200", "made up"} for item in data["candidates"])
    return {"supported": [item["id"] for item in data["candidates"] if item["field"] != "area"]}


class FixtureModel:
    def __init__(self):
        self.calls = Counter()

    def with_structured_output(self, schema, **kwargs):
        def invoke(messages, **config):
            self.calls[schema.__name__] += 1
            return schema.model_validate(fixture_model(schema, json.loads(messages[1][1])))
        return SimpleNamespace(invoke=invoke)


@pytest.fixture
def service(tmp_path):
    requested = []

    def fetch(request):
        requested.append(str(request.url))
        if request.url.host == "first.test":
            return httpx.Response(200, content=PAGE_A, headers={"content-type": "text/html; charset=utf-8"})
        assert request.url.host == "second.test"
        return httpx.Response(200, content=PAGE_B, headers={"content-type": "text/plain"})

    approved = profile()
    model = FixtureModel()
    settings = Settings(tmp_path / "test.sqlite3", approved, export_enabled=True, auth_required=False,
                        allow_guest_demo=True)
    with httpx.Client(transport=httpx.MockTransport(fetch)) as source_client:
        verifier = Verifier(approved, model, source_client)
        with TestClient(create_app(settings, verifier), base_url="http://localhost") as client:
            yield client, requested, model, settings


def test_batch_review_reverify_and_reopen(service):
    api, requested, model, settings = service
    imported = api.post("/api/v1/batches", json=payload())
    assert imported.status_code == 201, imported.text
    batch = imported.json()
    batch_url = f'/api/v1/batches/{batch["id"]}'
    entry_url = f'/api/v1/entries/{batch["entries"][0]["id"]}'
    assert api.get("/health").json()["verification_mode"] == "test_fixture"
    assert api.get("/api/v1/batches").json() == [batch]
    queued = api.post(batch_url + "/verify")
    assert queued.status_code == 202, queued.text
    job = api.get(f'/api/v1/jobs/{queued.json()["id"]}').json()
    assert (job["status"], job["completed"], job["total"]) == ("completed", 10, 10)
    assert api.get(batch_url + "/jobs").json() == [job]
    assert requested == ["https://first.test/garden", "https://second.test/garden"]
    assert model.calls == {"Routes": 2, "Extraction": 2, "Audit": 1}
    run = api.get(entry_url).json()["runs"][0]
    assert run["source_kind"] == "test_fixture"
    assert run["model_calls"] == 5
    assert [item["url"] for item in run["visited_sources"]] == requested
    results = {field["key"]: field for field in run["fields"]}
    assert {key: field["verdict"] for key, field in results.items()} == {
        "status": "unchanged", "opened": "update", "district": "conflict", "area": "insufficient",
    }
    assert not results["area"]["evidence"]
    assert {item["value"] for item in results["district"]["evidence"]} == {"East", "West"}
    first = results["district"]["evidence"][0]
    assert first["source_url"] == requested[0]
    assert first["excerpt"] == "Fixture Garden District is East"
    assert first["document_sha256"] == sha256(PAGE_A).hexdigest()
    assert first["published_on"] == "2026-06-01"
    assert first["retrieved_at"]
    review_base = f'/api/v1/runs/{run["id"]}'
    review = {"reviewer": "Test reviewer", "rationale": "Checked test excerpt", "outcome": "accepted"}
    conflict = review_base + "/fields/district/reviews"
    assert api.post(conflict, json=review).status_code == 422
    opened = results["opened"]["evidence"][0]
    assert api.post(conflict, json={**review, "evidence_id": opened["id"]}).status_code == 422
    accepted = api.post(conflict, json={**review, "evidence_id": first["id"]})
    assert accepted.status_code == 201, accepted.text
    assert accepted.json()["chosen_value"] == "East"
    assert api.post(conflict, json={**review, "evidence_id": first["id"]}).status_code == 409
    reset = api.post(conflict, json={**review, "outcome": "reset", "previous_id": accepted.json()["id"]})
    assert reset.status_code == 201
    reviews = api.post(conflict, json={**review, "outcome": "rejected", "previous_id": reset.json()["id"]})
    assert reviews.status_code == 201
    area = review_base + "/fields/area/reviews"
    assert api.post(area, json=review).status_code == 422
    assert api.post(area, json={**review, "outcome": "deferred"}).status_code == 201
    confirm = {key: review[key] for key in ["reviewer", "rationale"]}
    confirm_path = review_base + "/confirm-unchanged"
    assert api.post(confirm_path, json={**confirm, "field_keys": ["status", "district"]}).status_code == 422
    assert api.post(confirm_path, json={**confirm, "field_keys": ["status"]}).status_code == 201
    assert api.post(confirm_path, json={**confirm, "field_keys": ["status"]}).status_code == 409
    assert api.post(entry_url + "/verify").status_code == 202
    runs = api.get(entry_url).json()["runs"]
    assert [item["number"] for item in runs] == [2, 1]
    assert len(runs[1]["review_history"]) == 5 and not runs[0]["review_history"]
    assert api.post(conflict, json=review).status_code == 409
    exported = api.get(batch_url + "/export")
    assert exported.status_code == 200
    assert exported.json()["runs"][:2] == runs
    assert len(exported.json()["runs"]) == 11
    with TestClient(create_app(settings), base_url="http://localhost") as restarted:
        assert restarted.get(entry_url).json()["runs"] == runs


def test_missing_authorizations_and_invalid_import(tmp_path):
    settings = Settings(tmp_path / "run.sqlite3", profile(), auth_required=False, allow_guest_demo=True)
    with TestClient(create_app(settings), base_url="http://localhost") as api:
        invalid = payload()
        invalid["entries"][0]["fields"]["outside"] = "unexpected"
        assert api.post("/api/v1/batches", json=invalid).status_code == 422
        invalid = payload()
        invalid["entries"].pop()
        assert api.post("/api/v1/batches", json=invalid).status_code == 422
        invalid = payload()
        invalid["entry_type"] = "unapproved_type"
        assert api.post("/api/v1/batches", json=invalid).status_code == 422
        batch = api.post("/api/v1/batches", json=payload()).json()
        path = f'/api/v1/batches/{batch["id"]}'
        assert api.get("/health").json()["verification_mode"] == "disabled"
        assert api.post(path + "/verify").status_code == 503
        assert api.get(path + "/export").status_code == 403


def test_redirect_is_not_followed_and_evidence_is_conservative():
    calls = []

    def fetch(request):
        calls.append(str(request.url))
        if request.url.host == "first.test":
            return httpx.Response(302, headers={"Location": "https://outside.test/"})
        return httpx.Response(200, content=PAGE_B, headers={"content-type": "text/plain"})

    with httpx.Client(transport=httpx.MockTransport(fetch), follow_redirects=True) as source_client:
        state = Verifier(profile(), FixtureModel(), source_client).run(make_entry(), 5)
    assert calls == ["https://first.test/garden", "https://second.test/garden"]
    assert state["errors"] == {"a": "http_302"}
    assert all(field.verdict == "insufficient" for field in state["results"])
    with pytest.raises(ValidationError):
        Source(key="a", name="unsafe", url="http://first.test/garden")


def test_job_slot_and_restart(tmp_path):
    store = Store(tmp_path / "restart.sqlite3")
    store.setup()
    batch = store.import_batch(BatchInput.model_validate(payload()))
    first = store.start_job(batch.id, 1, "test_fixture")
    assert store.mark_running(first.id)
    with pytest.raises(StoreError, match="verification_already_running"):
        store.start_job(batch.id, 1, "test_fixture")
    store.setup()
    assert store.job(first.id).status == "interrupted"
    assert store.start_job(batch.id, 1, "test_fixture").status == "queued"


def test_job_budget_preserves_completed_entry(tmp_path):
    approved = profile()
    approved.sources["garden-2"] = approved.sources["garden-1"]
    settings = Settings(tmp_path / "budget.sqlite3", approved, job_call_limit=3, auth_required=False,
                        allow_guest_demo=True)

    def fetch(request):
        assert request.url.host == "first.test"
        return httpx.Response(200, content=PAGE_A, headers={"content-type": "text/html; charset=utf-8"})

    with httpx.Client(transport=httpx.MockTransport(fetch)) as source_client:
        verifier = Verifier(approved, FixtureModel(), source_client)
        with TestClient(create_app(settings, verifier), base_url="http://localhost") as api:
            batch = api.post("/api/v1/batches", json=payload()).json()
            queued = api.post(f'/api/v1/batches/{batch["id"]}/verify').json()
            result = api.get(f'/api/v1/jobs/{queued["id"]}').json()
            assert (result["status"], result["error"], result["completed"]) == (
                "failed", "model_call_budget_exhausted", 1,
            )
            first = api.get(f'/api/v1/entries/{batch["entries"][0]["id"]}').json()
            second = api.get(f'/api/v1/entries/{batch["entries"][1]["id"]}').json()
            assert [run["model_calls"] for run in first["runs"]] == [3]
            assert second["runs"] == []


def test_langchain_adapter_with_simulated_provider():
    def fake_provider(request):
        body = json.loads(request.content)
        assert body["model"] == "fixture-model"
        assert body.get("max_completion_tokens", body.get("max_tokens")) == 900
        tool_name = body["tools"][0]["function"]["name"]
        schema = {"Routes": Routes, "Extraction": Extraction, "Audit": Audit}[tool_name]
        output = fixture_model(schema, json.loads(body["messages"][1]["content"]))
        return httpx.Response(200, json={
            "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture-model",
            "choices": [{
                "index": 0, "finish_reason": "tool_calls", "message": {
                    "role": "assistant", "content": None,
                    "tool_calls": [{
                        "id": "fixture-tool", "type": "function",
                        "function": {"name": tool_name, "arguments": json.dumps(output)},
                    }],
                },
            }],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        })

    def fetch(request):
        assert request.url.host == "first.test"
        return httpx.Response(200, content=PAGE_A, headers={"content-type": "text/html; charset=utf-8"})

    with (
        httpx.Client(transport=httpx.MockTransport(fake_provider)) as provider,
        httpx.Client(transport=httpx.MockTransport(fetch)) as source_client,
    ):
        model = init_chat_model(
            "fixture-model", model_provider="openai", base_url="https://provider.test/v1",
            api_key="test-fixture-key", http_client=provider, max_tokens=900, max_retries=0,
            use_responses_api=False,
        )
        state = Verifier(profile(), model, source_client).run(make_entry(), 3)
    assert state["calls"] == 3
    assert state["visited"] == ["a"]
    assert [item.verdict for item in state["results"]] == ["unchanged", "update", "update", "insufficient"]
