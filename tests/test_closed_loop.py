import json
import os
import subprocess
import sys
from hashlib import sha256
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from langgraph.checkpoint.sqlite import SqliteSaver

from backend.main import Settings, create_app, run_job
from backend.models import BatchInput, Profile
from backend.store import JobPlan, Store
from backend.verification import ClosedAudit, Extraction, Routes, Verifier


def profile():
    return Profile.model_validate({
        "entry_type": "fixture_park", "fields": {"date": "Opening date"},
        "field_time_semantics": {"date": "First public opening, excluding construction and relocation"},
        "sources": {"park-0": [
            {"key": "first", "name": "Fixture Directory", "url": "https://first.test/park"},
            {"key": "irrelevant", "name": "Fixture Tours", "url": "https://tours.test/park"},
            {
                "key": "archive", "name": "Fixture Archive", "url": "https://archive.test/park",
                "institution_id": "archive_org", "published_on": "2020-09-10", "covers": ["date"],
            },
        ]},
    })


def batch_input():
    return BatchInput.model_validate({
        "title": "Test fixture", "entry_type": "fixture_park",
        "entries": [
            {"code": f"park-{i}", "name": f"Fixture Park {i}", "fields": {"date": "1950"}}
            for i in range(10)
        ],
    })


class ReviewModel:
    def __init__(self, crash=False):
        self.calls = []
        self.crash = crash

    def with_structured_output(self, schema, **_options):
        def invoke(messages, **_config):
            data = json.loads(messages[1][1])
            self.calls.append((schema, data))
            if schema is Routes:
                if not data["requested_gaps"]:
                    return Routes(sources=["first"])
                assert data["requested_gaps"][0]["reason"] == "time_semantics"
                assert data["available_sources"][0]["key"] == "archive"
                return Routes(sources=["archive"])
            if schema is Extraction:
                passage, excerpt = next(iter(data["passages"].items()))
                if self.crash and passage.startswith("archive"):
                    os._exit(23)
                value = "1955" if passage.startswith("first") else "1960"
                return Extraction(quotes=[{"field": "date", "passage": passage, "excerpt": excerpt, "value": value}])
            assert schema is ClosedAudit
            assert data["field_time_semantics"]["date"].startswith("First public opening")
            if data["round"] == 1:
                return ClosedAudit(supported=[], gaps=[{"field_key": "date", "reason": "time_semantics"}])
            valid = [item for item in data["candidates"] if item["institution"] == "archive_org"]
            assert all(item["published_on"] == "2020-09-10" for item in valid)
            return ClosedAudit(supported=[item["id"] for item in valid], gaps=[])

        return SimpleNamespace(invoke=invoke)


def transport(visits):
    def fetch(request):
        host = request.url.host
        visits.append(host)
        pages = {"first.test": "Fixture Park construction began in 1955.", "archive.test": "Fixture Park first opened to visitors in 1960."}
        return httpx.Response(200, text=pages[host], headers={"content-type": "text/plain"})

    return httpx.MockTransport(fetch)


def test_review_drives_supplement_and_reserves_final_audit(tmp_path):
    store = Store(tmp_path / "loop.db")
    store.setup()
    entry = store.import_batch(batch_input()).entries[0]
    visits = []
    model = ReviewModel()
    with httpx.Client(transport=transport(visits)) as client, SqliteSaver.from_conn_string(str(store.path)) as saver:
        verifier = Verifier(profile(), model, client, version="v2", saver=saver, store=store)
        limited = verifier.run(entry, 5, "limited")
        assert limited["calls"] == 3 and limited["termination_reason"] == "budget_limit"
        assert limited["results"][0].verdict == "insufficient"
        state = verifier.run(entry, 7, "full")
        assert state["calls"] == 6
        assert state["termination_reason"] == "audit_sufficient"
        assert state["results"][0].verdict == "update"
        assert [item.value for item in state["results"][0].evidence] == ["1960"]
        assert [item.round for item in state["feedback"]] == [1, 2]
        assert verifier.run(entry, 7, "full")["results"] == state["results"]
        assert len(model.calls) == 9
        assert visits == ["first.test", "first.test", "archive.test"]
        assert verifier.graph.get_state({"configurable": {"thread_id": "limited"}}).values["calls"] == 3


@pytest.mark.parametrize("crash_mode", ["before_call", "during_call"])
def test_job_resumes_after_process_exit_without_repeating_model_call(tmp_path, crash_mode):
    store = Store(tmp_path / "restart.db")
    store.setup()
    batch = store.import_batch(batch_input())
    entry = batch.entries[0]
    configured = profile()
    binding = sha256(repr([None, None, "v2", configured.model_dump(mode="json")]).encode()).hexdigest()
    job = store.start_job(batch.id, 1, "test_fixture", JobPlan(
        entry_ids=[entry.id], limit=7, configuration=binding,
    ))
    child = subprocess.run([
        sys.executable, "-c", "import runpy; runpy.run_path('tests/test_closed_loop.py', run_name='__main__')",
        str(store.path), job.id, crash_mode,
    ], cwd=Path(__file__).resolve().parents[1], capture_output=True, timeout=35)
    assert child.returncode == 23, child.stderr.decode(errors="replace")
    assert store.job(job.id).status == "running"
    visits = []
    model = ReviewModel()
    with httpx.Client(transport=transport(visits)) as client, SqliteSaver.from_conn_string(str(store.path)) as saver:
        verifier = Verifier(configured, model, client, version="v2", saver=saver, store=store)
        app = create_app(Settings(store.path, configured, job_call_limit=100, auth_required=False,
                                  allow_guest_demo=True), verifier)
        with TestClient(app, base_url="http://localhost") as api:
            prefix = f"/api/v1/jobs/{job.id}"
            assert api.get(prefix).json()["status"] == "interrupted"
            assert api.post(prefix + "/resume").status_code == 202
            assert api.post(prefix + "/resume").json()["status"] == "completed"
            assert api.get(prefix).json()["completed"] == 1
    run, = store.entry(entry.id).runs
    if crash_mode == "before_call":
        assert run.model_calls == 6
        assert run.termination_reason == "audit_sufficient"
        assert run.fields[0].verdict == "update"
        assert [schema for schema, _ in model.calls] == [Extraction, ClosedAudit]
    else:
        assert run.model_calls == 5
        assert run.termination_reason == "uncertain_model_call"
        assert run.fields[0].verdict == "insufficient"
        assert not model.calls
    assert visits == []
    repeated = store.save_run(job, entry, [], 0, {}, [])
    assert repeated.id == run.id
    assert store.job(job.id).completed == 1


class CrashBeforeExtraction(Verifier):
    def extract_evidence(self, state):
        if state["rounds"] == 2:
            os._exit(23)
        return super().extract_evidence(state)


if __name__ == "__main__":
    store = Store(Path(sys.argv[1]))
    job = store.job(sys.argv[2])
    plan = store.job_plan(job.id)
    entries = [entry for entry in store.batch(job.batch_id).entries if entry.id in plan.entry_ids]
    crash_during = sys.argv[3] == "during_call"
    verifier_class = Verifier if crash_during else CrashBeforeExtraction
    with httpx.Client(transport=transport([])) as client, SqliteSaver.from_conn_string(str(store.path)) as saver:
        verifier = verifier_class(profile(), ReviewModel(crash=crash_during), client, version="v2", saver=saver, store=store)
        run_job(store, verifier, job, entries, plan.limit)
