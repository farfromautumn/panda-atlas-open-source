import io
import json
import socket
import threading
from datetime import UTC, datetime
from time import monotonic, sleep

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook
from pydantic import HttpUrl

from backend.auth import Account
from backend.demo import DEMO_SCOPE, demo_domain
from backend.domain import (
    TierRules, TrustedSource, candidate_grounding_check, date_iso, decompose, evaluate_statement, risk_flags,
)
from backend.main import Settings, create_app
from backend.models import Entry, Evidence
from backend.search import HttpSearchProvider
from backend.v4 import fixture_retrieve
from backend.workbooks import DISCLAIMER, SHEETS


def workbook_bytes():
    book = Workbook()
    sheet = book.active
    sheet.title = "自定义台账"
    sheet.append(["模拟数据的测试工作簿"])
    sheet.append(["Name", "Group", "Text", "Source", "Public date"])
    sheet.append(["竹风样例", "基础信息", "竹风样例原记雄性", "https://authorized.example/page", "2026-10"])
    name_sheet = book.create_sheet("名单")
    name_sheet.append(["中文名", "谱系号", "英文名"])
    name_sheet.append(["竹风样例", "990121", "Bamboo Wind"])
    output = io.BytesIO()
    book.save(output)
    book.close()
    return output.getvalue()


def authenticate(api, role, username=None):
    payload = {"role": role}
    if username:
        payload.update(username=username, password="isolated-fixture-passphrase")
    response = api.post("/api/v1/auth/login", json=payload)
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def approve(account_role="reviewer"):
    return Account(role=account_role, password="isolated-fixture-passphrase")


@pytest.mark.parametrize("index, statuses", [
    (0, ["unchanged", "unchanged"]),
    (2, ["unchanged", "update"]),
    (3, ["update"]),
    (4, ["conflict"]),
    (5, ["unchanged"]),
    (6, ["unchanged"]),
    (7, ["unchanged"]),
    (8, ["unchanged"]),
    (9, ["insufficient"]),
])
def test_domain_examples_preserve_identity_dates_and_claims(index, statuses):
    domain = demo_domain()
    assert domain.is_mock_sample and domain.dataset_scope == "public_demo"
    by_entity = {entity.id: entity for entity in domain.entities}
    statement = domain.statements[index]
    entity = by_entity[statement.entity_id]
    entry = Entry(id="example", batch_id="demo", code=statement.id, name=entity.name,
                  fields={"statement": statement.original_statement})
    evidence, _, errors = fixture_retrieve(entity, statement, entry, TierRules())
    assert not errors
    homonym = sum(item.name == entity.name for item in domain.entities) > 1
    result = evaluate_statement(statement, entity, evidence, homonym=homonym)
    assert [fact.change_status for fact in result.atomic_facts] == statuses
    assert all(item.evidence_kind in {"test_fixture", "search_snippet"} for item in evidence)
    if index == 4:
        assert set(result.risk_flags) == {"studbook_name_conflict", "multi_version_conflict"}
        assert {item.value for item in result.conflict_variants} == {"顿顿样例", "兰韵样例"}
        assert all(variant.evidence_ids for variant in result.conflict_variants)
        assert result.candidate_statement is None
    if index in {5, 6, 7, 8}:
        assert result.verdict != "conflict"
    if index == 0:
        assert result.evidence_tier == "B_inferred"
        assert len([item for item in domain.statements if item.entity_id == entity.id]) == 2
    if index == 9:
        assert result.evidence_tier == "C_unverified"


def test_grounding_date_and_four_red_lines():
    assert date_iso("2024年1月") == "2024-01"
    assert date_iso("2024年01月09日") == "2024-01-09"
    assert date_iso("2024") == "2024"
    assert date_iso("2024年13月") is None
    assert risk_flags("农户姓名某样例，具体野外观测点位处于示例区") == [
        "sensitive_identity_pii", "sensitive_precise_location",
    ]
    assert "sensitive_precise_location" in risk_flags("北纬30.1234 东经100.1000")
    domain = demo_domain()
    statement = domain.statements[3]
    entity = next(entity for entity in domain.entities if entity.id == statement.entity_id)
    entry = Entry(id="id", batch_id="demo", code=statement.id, name=entity.name, fields={"statement": statement.original_statement})
    evidence, _, _ = fixture_retrieve(entity, statement, entry, TierRules())
    result = evaluate_statement(statement, entity, evidence)
    assert result.candidate_grounding_check.passed
    assert candidate_grounding_check(statement.original_statement, result.candidate_statement, evidence).passed
    for unsupported in ("和叶样例2099年鉴定为雌性", "和叶样例2024年迁至新地点", "另一主体谱系号900199"):
        assert not candidate_grounding_check(statement.original_statement, unsupported, evidence).passed
    assert not candidate_grounding_check(statement.original_statement, "脚本构造的搜索摘要", evidence).passed


def test_same_event_versions_remain_side_by_side():
    domain = demo_domain()
    entity = domain.entities[0]
    original = f"{entity.name}2018年获救"
    statement = domain.statements[0].model_copy(update={
        "original_statement": original, "atomic_facts": decompose(original, entity),
    })
    evidence = [
        Evidence(
            id=f"fixture-{index}", source_key=f"s{index}", source_name="构造的消息来源",
            source_url=f"https://synthetic.example/{index}", published_on=None, retrieved_at=datetime.now(UTC),
            document_sha256="fixture-only", excerpt=f"{entity.name}2018年5月{index}日获救",
            value=f"2018-05-{index:02}", evidence_kind="test_fixture", evidence_tier="B_inferred",
        )
        for index in (1, 2)
    ]
    field = evaluate_statement(statement, entity, evidence)
    assert field.verdict == "conflict"
    assert field.risk_flags == ["multi_version_conflict"]
    assert field.candidate_statement is None
    assert [(row.value, row.evidence_ids) for row in field.conflict_variants] == [
        ("2018-05-01", ["fixture-1"]), ("2018-05-02", ["fixture-2"]),
    ]


def test_dynamic_provider_whitelist_and_snippet_body_separation(tmp_path):
    captured = []
    pages = []
    authorized = TrustedSource(domain="authorized.example", name="Fixture authoritative source",
                               trust_tier="authoritative", authorized=True)

    def api_search(request):
        assert request.headers["Authorization"] == "Bearer locally-configured-fixture"
        captured.append(json.loads(request.content)["query"])
        return httpx.Response(200, json={"results": [
            {"url": "https://unauthorized.example/top", "snippet": "Never retained"},
            {"url": "https://authorized.example/missing", "snippet": "竹风样例鉴定为雄性。"},
            {"url": "https://authorized.example/body", "snippet": "仅为检索摘要。", "published_on": "2026-03-22"},
        ]})

    def source_transport(request):
        pages.append(str(request.url))
        if request.url.path == "/missing":
            return httpx.Response(404)
        return httpx.Response(200, text=(
            '<html><head><meta property="article:published_time" content="2026-04-07T08:00:00Z"></head>'
            '<main><p>竹风样例谱系号990121。竹风样例2026年鉴定为雌性。</p></main></html>'
        ), headers={"content-type": "text/html; charset=utf-8"})

    with httpx.Client(transport=httpx.MockTransport(api_search)) as search_client:
        provider = HttpSearchProvider(search_client, HttpUrl("https://fake-search.example/api"), "locally-configured-fixture")
        app = create_app(Settings(tmp_path / "dynamic.db", trusted_sources=(authorized,), auth_required=False,
                                  allow_guest_demo=True),
                         test_search_provider=provider, test_source_transport=httpx.MockTransport(source_transport))
        with TestClient(app, base_url="http://localhost") as api:
            batch = import_workbook(api, "institution_official")
            entry = batch["entries"][0]["id"]
            job = api.post(f"/api/v1/entries/{entry}/verify", json={"retrieval_mode": "dynamic_search"})
            assert job.status_code == 202, job.text
            result = api.get(f"/api/v1/entries/{entry}").json()["runs"][0]["fields"][0]
            assert result["verdict"] == "update" and result["evidence_tier"] == "A_verified"
            snippets = [row for row in result["evidence"] if row["evidence_kind"] == "search_snippet"]
            assert len(snippets) == 2 and all(row["evidence_tier"] == "C_unverified" for row in snippets)
            assert all(row["id"] not in result["atomic_facts"][0]["evidence_ids"] for row in snippets)
            fetched = [row for row in result["evidence"] if row["evidence_kind"] == "fetched_evidence"]
            assert fetched and all(row["published_on"] == "2026-04-07" for row in fetched)
        assert pages == ["https://authorized.example/missing", "https://authorized.example/body"]
        assert all(term in captured[0] for term in ["竹风样例", "990121", "Bamboo Wind", "基础信息", "2026"])


def import_workbook(api, scope, headers=None):
    file = workbook_bytes()
    response = api.post("/api/v1/batches/import-excel", headers=headers, files={"file": ("fixture.xlsx", file)}, data={
        "title": "访问控制测试样例", "dataset_scope": scope, "is_mock_sample": str(scope == "public_demo").lower(),
        "column_mapping": json.dumps({"category": "Group", "statement": "Text",
                                      "ledger_source": "Source", "as_of": "Public date"}),
        "sheet_name": "自定义台账",
    })
    assert response.status_code == 201, response.text
    return response.json()


def test_excel_auth_scope_revision_and_five_sheet_export(tmp_path):
    settings = Settings(
        tmp_path / "excel.db", export_enabled=True, auth_secret="synthetic-auth-secret-for-isolated-test",
        accounts={"reviewer-fixture": approve(), "admin-fixture": approve("admin")},
        allow_guest_demo=True,
    )
    with TestClient(create_app(settings), base_url="http://localhost") as api:
        assert api.get("/health").json()["auth_enabled"]
        assert api.get("/api/v1/batches").status_code == 401
        assert api.post("/api/v1/auth/login", json={"role": "reviewer"}).status_code == 401
        admin = authenticate(api, "admin", "admin-fixture")
        reviewer = authenticate(api, "reviewer", "reviewer-fixture")
        guest = authenticate(api, "guest_demo")
        assert api.get("/api/v1/auth/me", headers=guest).json()["role"] == "guest_demo"
        excel = api.post("/api/v1/batches/preview-excel", headers=reviewer, files={"file": ("fixture.xlsx", workbook_bytes())})
        assert excel.status_code == 200, excel.text
        assert [(s["sheet_name"], s["header_row"]) for s in excel.json()["sheets"]] == [("自定义台账", 2), ("名单", 1)]
        assert excel.json()["sheets"][0]["rows"][0]["source_row_index"] == 3
        csv = "主体,类别,陈述\n虚构主体,基础信息,虚构陈述\n".encode("utf-8")
        csv_preview = api.post("/api/v1/batches/preview-excel", headers=reviewer, files={"file": ("fixture.csv", csv)})
        assert csv_preview.json()["sheets"][0]["suggested_column_mapping"]["statement"] == "陈述"
        official = import_workbook(api, "institution_official", admin)
        secured = f'/api/v1/batches/{official["id"]}'
        domain = api.get(secured + "/domain", headers=reviewer).json()
        assert domain["statements"][0]["as_of"] == "2026-10"
        assert domain["statements"][0]["raw_row"]["Group"] == "基础信息"
        assert domain["statements"][0]["source_row_index"] == 3
        assert domain["entities"][0]["studbook_id"] == "990121"
        assert domain["entities"][0]["aliases"] == ["Bamboo Wind"]
        bad_search = api.post(secured + "/verify", headers=admin, json={"retrieval_mode": "dynamic_search"})
        assert bad_search.status_code == 503 and bad_search.json() == {"detail": "search_provider_unconfigured"}
        seeded = api.post("/api/v1/batches/demo", headers=reviewer).json()
        assert all(seeded[key] == value for key, value in DEMO_SCOPE.items())
        public = f'/api/v1/batches/{seeded["id"]}'
        assert api.post(public + "/verify", headers=reviewer, json={"retrieval_mode": "test_fixture"}).status_code == 202
        assert [row["id"] for row in api.get("/api/v1/batches", headers=guest).json()] == [seeded["id"]]
        official_entry = official["entries"][0]["id"]
        for path in (secured, secured + "/export?format=xlsx", secured + "/metrics", f"/api/v1/entries/{official_entry}"):
            assert api.get(path, headers=guest).status_code == 403
        for path in (secured + "/verify", public + "/verify", "/api/v1/sources", "/api/v1/experiences",
                     "/api/v1/batches/import-excel"):
            assert api.post(path, headers=guest, json={}).status_code == 403
        he = next(item for item in seeded["entries"] if item["name"] == "和叶样例")
        entry_path = f'/api/v1/entries/{he["id"]}'
        run = api.get(entry_path, headers=guest).json()["runs"][0]
        candidate_path = f'/api/v1/runs/{run["id"]}/fields/statement/candidate-revision'
        draft = api.post(candidate_path, headers=reviewer, json={"action": "save_edit",
            "candidate_statement": "和叶样例2024年1月鉴定为雌性。", "rationale": "核对模拟原文", "reviewer": "spoof"})
        assert draft.status_code == 201, draft.text
        assert draft.json()["reviewer"] == "reviewer-fixture"
        assert api.post(candidate_path, headers=reviewer, json={"action": "save_edit",
            "candidate_statement": "和叶样例2024年3月迁至未确认地点。", "rationale": "测试错误候选"}).status_code == 422
        review_path = candidate_path.replace("candidate-revision", "reviews")
        assert api.post(review_path, headers=reviewer, json={
            "outcome": "needs_recheck", "reviewer": "ignored", "rationale": "复核日期",
        }).status_code == 201
        assert api.get(entry_path, headers=guest).json()["runs"][0]["fields"][0]["review_status"] == "needs_recheck"
        xlsx = api.get(public + "/export?format=xlsx", headers=guest)
        assert xlsx.status_code == 200, xlsx.text
        assert xlsx.headers["content-type"] == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        exported = load_workbook(io.BytesIO(xlsx.content))
        try:
            assert exported.sheetnames == list(SHEETS)
            assert any(row[3] == "基础信息" and row[0] for row in exported[SHEETS[0]].values)
            assert any(row[3] == "test_fixture" and row[6].startswith("https://") for row in exported[SHEETS[1]].values)
            assert len(list(exported[SHEETS[2]].values)) >= 3
            assert any(row[5] == "needs_recheck" for row in exported[SHEETS[3]].values)
            assert any(row[3] == "save_edit" and row[7] == DISCLAIMER for row in exported[SHEETS[4]].values)
        finally:
            exported.close()
        metric = api.get(public + "/metrics", headers=guest).json()
        assert metric["conflict_count"] >= 1 and metric["mandatory_human_review_count"] >= 1
        assert metric["model_calls"] == 0 and metric["page_visits"] >= 8
        rejected = api.post(candidate_path, headers=reviewer, json={
            "action": "reject_candidate", "rationale": "退回拟稿",
        })
        assert rejected.status_code == 201
        field = api.get(entry_path, headers=guest).json()["runs"][0]["fields"][0]
        assert field["candidate_statement"] is None and field["review_status"] == "rejected"
        recheck = api.post(candidate_path, headers=reviewer, json={"action": "request_recheck", "rationale": "需要兼容操作"})
        assert recheck.status_code == 201, recheck.text
        assert api.get(f"/api/v1/jobs/{recheck.json()['job_id']}", headers=guest).json()["status"] == "completed"
        assert len(api.get(entry_path, headers=guest).json()["runs"]) == 2
        history_file = api.get(public + "/export?format=xlsx", headers=guest)
        with io.BytesIO(history_file.content) as stream:
            history_book = load_workbook(stream, read_only=True)
            try:
                assert {row[10] for row in history_book[SHEETS[1]].values if row[0] == "和叶样例"} == {1, 2}
                assert any(row[3] == "request_recheck" and row[12] == recheck.json()["job_id"]
                           for row in history_book[SHEETS[4]].values)
            finally:
                history_book.close()
        assert api.post("/api/v1/auth/logout", headers=guest).status_code == 204
        assert api.get("/api/v1/auth/me", headers=guest).status_code == 401


def test_v4_http_smoke(tmp_path):
    from backend.backup_sqlite import backup

    app = create_app(Settings(tmp_path / "http.db", accounts={"http-reviewer": approve()}))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            deadline = monotonic() + 10
            while not server.started and monotonic() < deadline:
                sleep(0.02)
            assert server.started
            with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False, timeout=15) as api:
                assert api.get("/health").status_code == 200
                headers = authenticate(api, "reviewer", "http-reviewer")
                csv = ("主体,类别,陈述,数据来源,谱系号\n"
                       "和叶样例,基础信息,和叶样例原记雄性,https://panda-fixtures.example/he-sex,900103\n").encode()
                files = {"file": ("synthetic.csv", csv)}
                assert api.post("/api/v1/batches/preview-excel", headers=headers, files=files).status_code == 200
                imported = api.post("/api/v1/batches/import-excel", headers=headers, files=files, data={
                    "title": "HTTP 模拟端到端", "dataset_scope": "public_demo", "is_mock_sample": "true",
                })
                assert imported.status_code == 201, imported.text
                batch = imported.json()
                batch_url = f'/api/v1/batches/{batch["id"]}'
                entry_url = f'/api/v1/entries/{batch["entries"][0]["id"]}'
                queued = api.post(batch_url + "/verify", headers=headers, json={"retrieval_mode": "test_fixture"})
                assert queued.status_code == 202
                job_url = f'/api/v1/jobs/{queued.json()["id"]}'
                deadline = monotonic() + 8
                while monotonic() < deadline:
                    job = api.get(job_url, headers=headers).json()
                    if job["status"] not in {"queued", "running"}:
                        break
                    sleep(0.05)
                assert job["status"] == "completed", job
                run = api.get(entry_url, headers=headers).json()["runs"][0]
                edited = api.post(f'/api/v1/runs/{run["id"]}/fields/statement/candidate-revision', headers=headers, json={
                    "action": "save_edit", "candidate_statement": "和叶样例2024年1月鉴定为雌性。", "rationale": "HTTP 模拟复核",
                })
                assert edited.status_code == 201, edited.text
                exported = api.get(batch_url + "/export?format=xlsx", headers=headers)
                book = load_workbook(io.BytesIO(exported.content), read_only=True)
                try:
                    assert exported.status_code == 200 and book.sheetnames == list(SHEETS)
                finally:
                    book.close()
            backup(tmp_path / "http.db", tmp_path / "restored-copy.db")
            assert (tmp_path / "restored-copy.db").is_file()
            print("Uvicorn TCP: health 200, login 200, preview 200, import 201, verify 202/completed, candidate 201, XLSX 200/5 sheets")
        finally:
            server.should_exit = True
            thread.join(5)
