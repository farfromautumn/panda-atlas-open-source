from collections import defaultdict

import pytest
from fastapi.testclient import TestClient

from backend.demo import demo_domain
from backend.main import Settings, create_app
from backend.v6 import workload_metrics
from tests.test_v4 import approve, authenticate


@pytest.fixture
def demo_api(tmp_path):
    app = create_app(Settings(
        path=tmp_path / "v6.sqlite3", seed_demo=True, allow_guest_demo=True,
        accounts={"review_fixture": approve(), "admin_fixture": approve("admin")},
    ))
    with TestClient(app, base_url="http://localhost") as api:
        headers = authenticate(api, "reviewer", "review_fixture")
        guest = authenticate(api, "guest_demo")
        batch, = api.get("/api/v1/batches", headers=headers).json()
        yield api, headers, guest, batch


def entries(api, headers, batch, name):
    return [api.get(f"/api/v1/entries/{entry['id']}", headers=headers).json()
            for entry in batch["entries"] if entry["name"] == name]


def assistant_path(entry):
    return f"/api/v1/runs/{entry['runs'][0]['id']}/fields/statement/assistant"


@pytest.mark.parametrize("instruction, template", [
    ("精简并保留有证据事实", "concise"),
    ("仅保留 A/B 级实证推断陈述", "ab_evidence_only"),
    ("按最新时间整合事件", "custom"),
    ("精简陈述，无需补检", "custom"),
])
def test_assistant_returns_grounded_text_with_citations_and_trace(demo_api, instruction, template):
    api, headers, guest, batch = demo_api
    entry, = entries(api, headers, batch, "和叶样例")
    path = assistant_path(entry)
    payload = {"instruction": instruction, "template": template, "rationale": "复核测试"}
    assert api.post(path, json=payload).status_code == 401
    assert api.post(path, headers=guest, json=payload).status_code == 403
    response = api.post(path, headers=headers, json=payload)
    assert response.status_code == 200, response.text
    turn = response.json()
    assert turn["suggested_statement"] == "和叶样例2024年1月鉴定为雌性。"
    assert turn["grounding_check"] == {"passed": True, "unsupported_clauses": []}
    assert turn["citations"] and all(item["evidence_tier"] == "B_inferred" for item in turn["citations"])
    assert turn["reviewer"] == "review_fixture" and turn["request"] == {**payload, "action": None}
    assert api.get(path, headers=headers).json() == [turn]
    assert api.get(path, headers=guest).status_code == 403
    admin = authenticate(api, "admin", "admin_fixture")
    assert api.get(path, headers=admin).status_code == 200


def test_assistant_parallel_recheck_and_invalid_request(demo_api):
    api, headers, _, batch = demo_api
    entry, = entries(api, headers, batch, "顿顿样例")
    path = assistant_path(entry)
    invalid = api.post(path, headers=headers, json={"instruction": "虚构2099年事件"})
    assert invalid.status_code == 422 and invalid.json()["detail"] == "assistant_instruction_unsupported"
    assert api.post(path, headers=headers, json={"instruction": "  "}).status_code == 422
    insufficient, = entries(api, headers, batch, "昂坪样例")
    invalid = api.post(assistant_path(insufficient), headers=headers, json={"instruction": "精简"})
    assert invalid.status_code == 422 and invalid.json()["detail"] == "assistant_evidence_unavailable"
    result = api.post(path, headers=headers, json={"instruction": "并列展示冲突版本"}).json()
    assert "顿顿样例" in result["suggested_statement"] and "兰韵样例" in result["suggested_statement"]
    assert result["grounding_check"]["passed"]
    assert {item["source_name"] for item in result["citations"]} == {"模拟档案 A", "模拟档案 B"}
    recheck = api.post(path, headers=headers, json={"instruction": "单条补检", "action": "recheck"}).json()
    assert recheck["action_taken"] == "recheck_queued" and recheck["suggested_statement"] is None
    job = api.get(f"/api/v1/jobs/{recheck['job_id']}", headers=headers).json()
    assert (job["status"], job["total"], job["source_kind"]) == ("completed", 1, "test_fixture")
    assert api.get(path, headers=headers).json() == [result, recheck]
    refreshed, = entries(api, headers, batch, "顿顿样例")
    assert refreshed["runs"][1]["candidate_history"][-1]["job_id"] == job["id"]
    assert api.post(path, headers=headers, json={"instruction": "精简"}).status_code == 409


def test_timeline_aggregates_entity_rows_and_preserves_date_precision(demo_api):
    api, headers, guest, batch = demo_api
    batch_path = f"/api/v1/batches/{batch['id']}"
    domain = api.get(f"{batch_path}/domain", headers=guest).json()
    by_name = defaultdict(list)
    for entity in domain["entities"]:
        assert entity["id"] == entity["entity_key"]
        by_name[entity["name"]].append(entity["entity_key"])

    def timeline(name, index=0):
        response = api.get(f"{batch_path}/entities/{by_name[name][index]}/timeline", headers=guest)
        assert response.status_code == 200, response.text
        return response.json()["events"]

    events = timeline("丁丁样例")
    assert len({item["entry_id"] for item in events}) == 2
    assert len({item["source_row_index"] for item in events}) == 2
    assert events[0]["date"] == "2010-02-01" and events[0]["time_precision"] == "day"
    assert events[-1]["date"] is None and events[-1]["time_precision"] == "unknown"
    assert {item["date"] for item in timeline("七仔样例") if item["date"]} == {"2011", "2018"}
    assert timeline("和叶样例")[0]["time_precision"] == "month"
    assert timeline("和叶样例")[0]["date"] == "2024-01"
    assert timeline("和叶样例")[0]["sources"][0]["excerpt"]
    assert timeline("顿顿样例")[0]["is_conflict"]
    assert {item["date"] for item in timeline("Ping Ping")} == {"2012"}
    assert {item["date"] for item in timeline("Ping Ping", 1)} == {"2019"}
    assert api.get(f"{batch_path}/entities/missing/timeline", headers=headers).status_code == 404


def test_feedback_reliability_scopes_experience_evidence_and_workload(demo_api):
    api, headers, guest, batch = demo_api
    entry, = entries(api, headers, batch, "顿顿样例")
    run = entry["runs"][0]
    path = f"/api/v1/runs/{run['id']}/fields/statement"
    variant = run["fields"][0]["conflict_variants"][0]
    evidence_id = variant["evidence_ids"][0]
    review = api.post(f"{path}/reviews", headers=headers, json={
        "outcome": "accepted", "reviewer": "override", "rationale": "测试接受冲突版本",
        "evidence_id": evidence_id, "chosen_fact_value": variant["value"],
    }).json()
    assert review["reviewer"] == "review_fixture"

    feedback_path = f"{path}/evidence/{evidence_id}/feedback"
    feedback = api.post(feedback_path, headers=headers, json={
        "quality": "valid", "review_id": review["id"], "reviewer": "override", "rationale": "测试有效反馈",
    })
    assert feedback.status_code == 201, feedback.text
    scores = api.get("/api/v1/sources/reliability", headers=guest).json()
    scored, = [item for item in scores if item["feedback_total"]]
    assert (scored["beta_score"], scored["valid_count"], scored["invalid_count"]) == (0.6, 1, 0)
    assert api.get("/api/v1/sources/reliability?dataset_scope=institution_official", headers=guest).status_code == 403
    revoke = api.post(f"/api/v1/evidence-feedback/{feedback.json()['id']}/revoke", headers=headers, json={
        "reviewer": "override", "rationale": "撤销测试评价",
    })
    assert revoke.status_code == 201
    assert all(item["feedback_total"] == 0 for item in api.get("/api/v1/sources/reliability", headers=guest).json())

    proposal = api.post("/api/v1/experiences", headers=headers, json={
        "run_id": run["id"], "field_key": "statement", "review_id": review["id"],
        "evidence_ids": [evidence_id], "error_type": "same_name",
        "scenario": "同一谱系号码", "correction": "人工核对", "rule": "保持并列",
    })
    assert proposal.status_code == 201, proposal.text
    rule_path = f"/api/v1/experiences/{proposal.json()['id']}"
    assert api.get(f"{rule_path}/evidence", headers=guest).json()[0]["id"] == evidence_id
    decision = {"outcome": "confirmed", "expected_version": 1, "reviewer": "override", "rationale": "确认规则"}
    assert api.post(f"{rule_path}/decisions", headers=guest, json=decision).status_code == 403
    assert api.post(f"{rule_path}/decisions", headers=headers, json=decision).status_code == 201
    assert api.post(f"{rule_path}/decisions", headers=headers, json={
        **decision, "outcome": "revoked", "expected_version": 2,
    }).status_code == 201
    assert [item["status"] for item in api.get(rule_path, headers=guest).json()] == ["pending", "confirmed", "revoked"]
    assert api.get(f"{rule_path}/evidence?dataset_scope=institution_official", headers=headers).status_code == 404

    metrics = api.get(f"/api/v1/batches/{batch['id']}/metrics", headers=guest).json()
    workload = metrics["reviewer_workload"]
    assert workload["reviewers"] == [{
        "reviewer": "review_fixture", "decision_count": 1, "pending_review_count": 0,
        "conflict_resolution_rate": 1.0,
    }]
    assert workload["completed_review_count"] == workload["resolved_conflict_count"] == 1
    assert workload["pending_review_count"] == workload["unassigned_pending_count"] == 9
    assert metrics["model_calls"] == metrics["model_tokens"] == metrics["estimated_cost_cny"] == 0
    assert metrics["cost_mode"] == "offline_fixture" and metrics["avg_duration_ms"] >= 0 and metrics["pages_fetched"] > 0


def test_restricted_experience_uses_batch_scope_not_run_kind(demo_api):
    api, headers, guest, _ = demo_api
    store = api.app.state.v4
    private = demo_domain().model_copy(update={"dataset_scope": "institution_official", "is_mock_sample": False})
    batch = store.import_batch("Synthetic scope fixture", private)
    assert api.get(f"/api/v1/batches/{batch.id}/entities/{private.entities[0].id}/timeline", headers=guest).status_code == 403
    assert api.post(f"/api/v1/batches/{batch.id}/verify", headers=headers).status_code == 202
    run = api.app.state.store.entry(batch.entries[0].id).runs[0]
    path = f"/api/v1/runs/{run.id}/fields/statement"
    reviewed = api.post(f"{path}/reviews", headers=headers, json={
        "outcome": "deferred", "reviewer": "override", "rationale": "隔离范围测试",
    })
    assert reviewed.status_code == 201, reviewed.text
    pending = api.post("/api/v1/experiences", headers=headers, json={
        "run_id": run.id, "field_key": "statement", "review_id": reviewed.json()["id"],
        "error_type": "insufficient_evidence", "scenario": "受限模拟规则", "correction": "人工核查", "rule": "延期",
    })
    assert pending.status_code == 201, pending.text
    rule_path = f"/api/v1/experiences/{pending.json()['id']}"
    assert api.get(rule_path, headers=headers).status_code == 200
    assert api.get(rule_path, headers=guest).status_code == 404
    assert api.get(f"{rule_path}/evidence", headers=guest).status_code == 404
    assert api.get("/api/v1/experiences", headers=guest).json() == []
    assert api.get("/api/v1/experiences?dataset_scope=institution_official", headers=guest).status_code == 403


def test_cost_reports_unavailable_usage_without_assuming_zero(demo_api):
    api, _, _, batch = demo_api
    export = api.app.state.store.export(batch["id"])
    live_run = export.runs[0].model_copy(update={"source_kind": "live", "model_calls": 1, "model_tokens": None})
    paid = export.model_copy(update={"runs": [live_run]})
    missing = workload_metrics(paid, 2.0)
    assert (missing["cost_mode"], missing["model_tokens"], missing["estimated_cost_cny"]) == ("unavailable", None, None)
    paid.runs[0] = live_run.model_copy(update={"model_tokens": 100})
    estimated = workload_metrics(paid, 2.0)
    assert (estimated["cost_mode"], estimated["model_tokens"], estimated["estimated_cost_cny"]) == ("estimated", 100, 0.2)
