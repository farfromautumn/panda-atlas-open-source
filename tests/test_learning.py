import json
from types import SimpleNamespace

import httpx
from fastapi.testclient import TestClient
from langgraph.checkpoint.sqlite import SqliteSaver

from backend.learning import Knowledge, LearningStore
from backend.main import Settings, create_app
from backend.store import Store, now
from backend.verification import ClosedAudit, Extraction, Routes, Verifier

from test_closed_loop import batch_input, profile, transport


class AdaptiveModel:
    def __init__(self):
        self.calls = []

    def with_structured_output(self, schema, **_options):
        def invoke(messages, **_config):
            data = json.loads(messages[1][1])
            self.calls.append((schema, data))
            if schema is Routes:
                return Routes(sources=[data["available_sources"][0]["key"]])
            if schema is Extraction:
                passage, excerpt = next(iter(data["passages"].items()))
                value = "1955" if passage.startswith("first") else "1960"
                return Extraction(quotes=[{"field": "date", "passage": passage, "excerpt": excerpt, "value": value}])
            assert schema is ClosedAudit
            return ClosedAudit(supported=[item["id"] for item in data["candidates"]], gaps=[])

        return SimpleNamespace(invoke=invoke)


def test_human_feedback_and_memory_change_future_jobs_and_can_be_revoked(tmp_path):
    configured = profile()
    configured.sources["park-0"] = [source for source in configured.sources["park-0"] if source.key != "irrelevant"]
    configured.sources["park-1"] = configured.sources["park-0"]
    store = Store(tmp_path / "learning.db")
    learning = LearningStore(store)
    model = AdaptiveModel()
    settings = Settings(store.path, configured, adaptive_scoring=True, experience_memory=True, auth_required=False,
                        allow_guest_demo=True)
    visits = []
    with httpx.Client(transport=transport(visits)) as client, SqliteSaver.from_conn_string(str(store.path)) as saver:
        verifier = Verifier(configured, model, client, version="v2", saver=saver, store=store)
        with TestClient(create_app(settings, verifier), base_url="http://localhost") as api:
            batch = api.post("/api/v1/batches", json=batch_input().model_dump()).json()
            seed_id, target_id = [item["id"] for item in batch["entries"][:2]]
            seed_path = f"/api/v1/entries/{seed_id}"
            target_path = f"/api/v1/entries/{target_id}"
            assert api.post(seed_path + "/verify").status_code == 202
            origin = api.get(seed_path).json()["runs"][0]
            evidence_id = origin["fields"][0]["evidence"][0]["id"]
            review_base = f'/api/v1/runs/{origin["id"]}/fields/date'
            reviewer = {"reviewer": "Fixture reviewer", "rationale": "Construction was confused with public opening."}
            review = api.post(review_base + "/reviews", json={**reviewer, "outcome": "rejected"}).json()
            assert not learning.snapshot(configured.entry_type, "test_fixture", now()).quality
            feedback_url = f"{review_base}/evidence/{evidence_id}/feedback"
            feedback_payload = {**reviewer, "quality": "invalid", "review_id": review["id"], "request_id": "fixture-request"}
            quality = api.post(feedback_url, json=feedback_payload)
            assert quality.status_code == 201, quality.text
            feedback_id = quality.json()["id"]
            assert api.post(feedback_url, json=feedback_payload).json()["id"] == feedback_id
            duplicate_payload = {**feedback_payload, "request_id": "second-request"}
            assert api.post(feedback_url, json=duplicate_payload).json()["id"] == feedback_id
            assert api.post(feedback_url, json={**feedback_payload, "quality": "valid"}).status_code == 409
            old = learning.snapshot(configured.entry_type, "test_fixture", now())
            assert len(old.quality) == 1
            target = store.entry(target_id)
            extra = target.model_copy(update={"fields": {"date": "1950", "area": None}})
            stats = old.for_entry(extra, configured.sources["park-1"], False, True).scores
            assert stats["first"] == {"date": 0.4, "area": 0.4}
            assert stats["archive"] == {"date": 0.5, "area": 0.5}
            assert Knowledge(alpha=3, beta=1).for_entry(extra, configured.sources["park-1"], False, True).scores[
                "first"
            ]["date"] == 0.75
            assert not learning.snapshot(configured.entry_type, "live", now()).quality

            proposed = api.post("/api/v1/experiences", json={
                "run_id": origin["id"], "field_key": "date", "review_id": review["id"], "evidence_ids": [evidence_id],
                "error_type": "date_semantics", "scenario": "Historic public opening",
                "correction": "Fixture correction value must stay outside prompts",
                "rule": "Use the first public opening date and exclude construction.",
                "keywords": ["fixture park"], "proposed_by": "model",
            })
            assert proposed.status_code == 201, proposed.text
            experience_id = proposed.json()["id"]
            assert not learning.snapshot(configured.entry_type, "test_fixture", now()).experiences
            assert api.post(target_path + "/verify").status_code == 202
            assert visits[-1] == "archive.test"
            assert "confirmed_rules" not in model.calls[-1][1]
            decision_path = f"/api/v1/experiences/{experience_id}/decisions"
            confirmed = api.post(decision_path, json={**reviewer, "outcome": "confirmed", "expected_version": 1})
            assert confirmed.json()["version"] == 2

            assert api.post(target_path + "/verify").status_code == 202
            run = api.get(target_path).json()["runs"][0]
            assert run["applied_experiences"] == [f"{experience_id}:2"]
            supervisor_data, audit_data = model.calls[-3][1], model.calls[-1][1]
            assert [row["key"] for row in supervisor_data["available_sources"]] == ["archive", "first"]
            assert supervisor_data["confirmed_rules"] == audit_data["confirmed_rules"]
            assert "Fixture correction value" not in json.dumps(supervisor_data)

            before_revocation = now()
            revoke_path = f"/api/v1/evidence-feedback/{feedback_id}/revoke"
            revoked = api.post(revoke_path, json=reviewer).json()
            assert revoked["quality"] == "revoked"
            assert api.post(revoke_path, json=reviewer).json() == revoked
            assert api.post(feedback_url, json=duplicate_payload).json()["id"] == feedback_id
            assert [row["quality"] for row in api.get(feedback_url).json()] == ["invalid", "revoked"]
            assert api.post(decision_path, json={**reviewer, "outcome": "revoked", "expected_version": 2}).json()[
                "status"
            ] == "revoked"
            assert [row["version"] for row in api.get(f"/api/v1/experiences/{experience_id}").json()] == [1, 2, 3]
            historical = learning.snapshot(configured.entry_type, "test_fixture", before_revocation)
            assert len(historical.quality) == len(historical.experiences) == 1
            current = learning.snapshot(configured.entry_type, "test_fixture", now())
            assert not current.quality and not current.experiences
            assert api.post(target_path + "/verify").status_code == 202
            assert visits[-1] == "first.test"
            assert "confirmed_rules" not in model.calls[-1][1]

        with TestClient(create_app(Settings(store.path, configured, auth_required=False, allow_guest_demo=True),
                                   verifier), base_url="http://localhost") as api:
            assert api.post(target_path + "/verify").status_code == 202
            assert visits[-1] == "first.test"
            assert "quality_priority" not in model.calls[-3][1]["available_sources"][0]
            assert "confirmed_rules" not in model.calls[-1][1]
