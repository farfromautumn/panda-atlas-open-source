import json
import sqlite3

import httpx
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from backend.auth import Account
from backend.main import Settings, create_app


API = "/api/v1"
PANDAS = API + "/library/pandas"
RUNS = API + "/research/runs"
CONFLICTS = API + "/research/conflicts"
CHAT = API + "/research/copilot/chat"
QUEUE = API + "/publish-queue"
AI_KEY = "copilot-fixture-key"
PUBLIC_IP = "93.184.216.34"


def public_dns(host, port):
    return [PUBLIC_IP]


def reject_request(request):
    return httpx.Response(404, text=f"unexpected outbound request to {request.url.host}{request.url.path}")


def html(body):
    meta = "<meta property='article:published_time' content='2026-03-01T15:00:00+08:00'>"
    return httpx.Response(200, text=f"<html><head><title>网页标题</title>{meta}</head><body><nav>不要提取导航</nav>"
                                  f"<article>{body}</article><footer>页尾</footer></body></html>",
                          headers={"Content-Type": "text/html; charset=utf-8"})


def rss(*paths):
    from xml.sax.saxutils import escape
    content = "".join(f"<item><title>检索标题</title><link>{escape(path)}</link><description>仅搜索摘要</description></item>"
                      for path in paths)
    return httpx.Response(200, text=f"<rss version='2.0'><channel>{content}</channel></rss>")


def htmlish_fact(statement, *, quote=None, category="event", fields=None, studbook=None, name="测试团团"):
    return dict(panda_name=name, studbook_id=studbook, category=category, fact_statement=statement,
                structured_fields=fields or {}, verbatim_quote=statement if quote is None else quote,
                published_on="2099-01-01", redline_flags=[])


def copilot_model(facts_by_path, agent_script, copilot_script, calls):
    def handler(request):
        payload = json.loads(request.content)
        assert request.headers["Authorization"] == f"Bearer {AI_KEY}"
        if payload["max_tokens"] == 32:
            value = "正常"
        else:
            assert "不可信" in payload["messages"][0]["content"]
            message = json.loads(payload["messages"][1]["content"])
            calls.append(message)
            if message.get("copilot_step"):
                value = json.dumps(copilot_script(message), ensure_ascii=False)
            elif message.get("agent_node"):
                value = json.dumps(agent_script(message), ensure_ascii=False)
            else:
                facts = facts_by_path.get(httpx.URL(message["page_url"]).path, [])
                value = json.dumps({"facts": facts}, ensure_ascii=False)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": value}}], "usage": {"prompt_tokens": 5, "completion_tokens": 2},
        })
    return handler


def client(tmp_path, web, model):
    config = Settings(
        path=tmp_path / "research.sqlite3", ai_master_key=Fernet.generate_key().decode(), ai_workload_approved=True,
        accounts={name: Account(role=name, password="local-fixture") for name in ("admin", "reviewer", "viewer")},
    )
    return TestClient(create_app(
        config, test_research_resolver=public_dns, test_ai_transport=httpx.MockTransport(model),
        test_research_transport=httpx.MockTransport(web),
    ), base_url="http://localhost")


def auth(api, role):
    response = api.post(API + "/auth/login", json={"role": role, "username": role, "password": "local-fixture"})
    assert response.status_code == 200, response.text
    return {"Authorization": "Bearer " + response.json()["access_token"]}


def configure_ai(api, headers, **overrides):
    ai = API + "/ai-service"
    settings = {"provider": "deepseek", "model": "deepseek-chat", "api_key": AI_KEY} | overrides
    tested = api.post(ai + "/test", headers=headers, json=settings)
    assert tested.status_code == 200, tested.text
    saved = api.post(ai + "/settings", headers=headers, json=settings | {"test_receipt": tested.json()["test_receipt"]})
    assert saved.status_code == 200, saved.text


def start(api, reviewer, **inputs):
    response = api.post(RUNS, headers=reviewer, json=inputs)
    assert response.status_code == 202, response.text
    detail = api.get(f"{RUNS}/{response.json()['id']}", headers=reviewer)
    assert detail.status_code == 200, detail.text
    return detail.json()


def table_counts(tmp_path):
    with sqlite3.connect(tmp_path / "research.sqlite3") as db:
        return {table: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                for table in ("research_pandas", "research_conflicts", "publish_queue")}


RELOC_QUOTE = "大熊猫测试团团（谱系号90001）现居卧龙神树坪基地。"
RELOC_FACTS = {"/reloc": [htmlish_fact(RELOC_QUOTE, quote=RELOC_QUOTE, category="location",
                                      fields={"location": "卧龙神树坪基地"}, studbook="90001")]}


def baseline_conflict_script(message):
    if message["agent_node"] == "supervisor":
        return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "进入复核"}
    return {"identity_decision": "matched_single", "matched_panda_id": message["candidate_ids"][0],
            "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
            "fact_decisions": [{"fact_id": item["id"], "verdict": "conflict",
                                "chinese_summary": "现居地与底库不一致，保留人工裁决。"} for item in message["facts"]],
            "gaps": [], "analysis_reason": "官方公告现居地与底库记录不一致，需人工对照原文裁决。", "confidence": "medium"}


def baseline_conflict_web(request):
    if request.url.host == "www.panda.org.cn" and request.url.path == "/reloc":
        return html(RELOC_QUOTE)
    return reject_request(request)


def setup_baseline_conflict(tmp_path, copilot_script, calls):
    with client(tmp_path, baseline_conflict_web, copilot_model(RELOC_FACTS, baseline_conflict_script, copilot_script, calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        created = api.post(PANDAS, headers=reviewer, json={
            "name": "测试团团", "studbook_id": "90001", "current_location": "成都基地", "summary": "既有档案",
        })
        assert created.status_code == 201, created.text
        run = start(api, reviewer, mode="site_crawl", query="测试团团",
                    direct_urls=["https://www.panda.org.cn/reloc"], max_pages=20)
        assert run["status"] == "completed" and run["counts"]["conflicts"] == 1
        card = api.get(API + "/research/review-cards", headers=reviewer, params={"status": "pending"}).json()[0]
        assert card["conflict_type"] == "baseline_conflict" and card["agent_trace"]
        yield api, reviewer, run, card


# --------------------------------------------------------------------- 1. explain trace + query_db


def test_chat_explains_agent_trace_and_queries_library_readonly(tmp_path):
    calls = []

    def copilot_script(message):
        if message["copilot_step"] == "plan":
            assert message["context"]["conflict_found"] is True
            assert message["context"]["conflict_card"]["agent_trace"]["case_id"]
            return {"action": "query_db", "db_queries": [{"name": "测试团团", "studbook_id": "90001"}]}
        card = message["context"]["conflict_card"]
        matched = message["db_results"][0]
        return {
            "answer": "该冲突源于官方公告现居地与底库不一致；复核轨迹显示身份已匹配底库档案，但字段冲突保留人工裁决。",
            "citations": [
                {"type": "conflict", "id": card["id"], "label": "待裁决冲突", "url": None, "quote": None},
                {"type": "panda", "id": matched["id"], "label": "底库档案", "url": None, "quote": None},
                {"type": "agent_trace", "id": card["agent_trace"]["case_id"], "label": "复核轨迹", "url": None, "quote": None},
            ],
            "suggested_actions": [{"kind": "recheck_conflict", "label": "补充重核", "conflict_id": card["id"]}],
            "priority_items": [{"conflict_id": card["id"], "panda_name": "测试团团",
                                "conflict_type": "baseline_conflict", "reason": "字段冲突", "priority": "medium"}],
        }

    for api, reviewer, run, card in setup_baseline_conflict(tmp_path, copilot_script, calls):
        assert card["state_mode"] == "conflict_ready"
        assert card["review_brief"]["recommended_action"] in {
            "approve_candidate", "mark_uncertain", "confirm_identity"}
        assert card["review_brief"]["draft_rationale"]
        assert card["shortlisted_candidates"]
        assert card["excluded_candidates"] is not None
        assert card["pool_status"]["total_pages"] >= 1
        assert run["pool_status"]["total_pages"] >= 1
        before = table_counts(tmp_path)
        response = api.post(CHAT, headers=reviewer, json={
            "message": "为什么这条冲突需要人工审核？请核对底库同名档案。",
            "history": [{"role": "user", "content": "你好"}, {"role": "assistant", "content": "你好，请问需要核对哪条记录？"}],
            "context": {"route": "/review", "conflict_id": card["id"], "run_id": run["id"]},
        })
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["tools_used"] == ["query_library"]
        assert body["grounded"] is True and body["stripped_citations"] == 0
        assert {citation["type"] for citation in body["citations"]} == {"conflict", "panda", "agent_trace"}
        assert body["model_tokens"] > 0
        assert body["context_summary"]["conflict_found"] is True
        assert body["suggested_actions"][0]["kind"] == "recheck_conflict"
        assert [message["copilot_step"] for message in calls if message.get("copilot_step")] == ["plan", "answer"]
        assert table_counts(tmp_path) == before
        with sqlite3.connect(tmp_path / "research.sqlite3") as db:
            copilot_calls = db.execute(
                "SELECT COUNT(*) FROM ai_usage WHERE purpose='active_research_agent'").fetchone()[0]
        assert copilot_calls >= 4  # supervisor + review during the run, plan + answer during chat


# --------------------------------------------------------------------- 2. priority snapshot ordering


def test_chat_priority_items_follow_redline_then_identity_order(tmp_path):
    grounded = "大熊猫测试团团（谱系号90001）现居成都基地。"
    pii_statement = "测试团团现居成都基地，饲养员联系电话13800000000。"
    identity_quote = "测试团团的谱系号90002。"
    facts = {
        "/reloc": RELOC_FACTS["/reloc"],
        "/redline": [
            htmlish_fact(grounded, quote=grounded, category="location", fields={"location": "成都基地"}, studbook="90001"),
            htmlish_fact(pii_statement, quote="页面中不存在的迁居公告引文", category="location",
                         fields={"location": "成都基地"}, studbook="90001"),
        ],
        "/identity": [htmlish_fact(identity_quote, quote=identity_quote, category="identity", studbook="90002")],
    }
    calls = []

    def agent_script(message):
        if message["agent_node"] == "supervisor":
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "复核"}
        if any(item["category"] == "identity" for item in message["facts"]):
            return {"identity_decision": "ambiguous_identity", "matched_panda_id": None,
                    "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                    "fact_decisions": [{"fact_id": item["id"], "verdict": "conflict",
                                        "chinese_summary": "谱系号与名字不一致。"} for item in message["facts"]],
                    "gaps": [], "analysis_reason": "谱系号与底库身份线索冲突。", "confidence": "low"}
        if any(item["redline_flags"] for item in message["facts"]):
            decisions = [{"fact_id": item["id"],
                          "verdict": "verified_update" if item["redline_flags"] else "unchanged",
                          "chinese_summary": "复核。"} for item in message["facts"]]
            return {"identity_decision": "ambiguous_identity", "matched_panda_id": None,
                    "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                    "fact_decisions": decisions, "gaps": [], "analysis_reason": "红线事实需人工复核。", "confidence": "low"}
        return baseline_conflict_script(message)

    def copilot_script(message):
        snapshot = message["context"]["priority_snapshot"]
        assert len(snapshot) == 3
        return {
            "answer": "当前待裁决冲突按红线、身份歧义、字段冲突排序如下。",
            "citations": [{"type": "conflict", "id": item["conflict_id"], "label": item["panda_name"]}
                          for item in snapshot],
            "suggested_actions": [],
            "priority_items": [{"conflict_id": item["conflict_id"], "panda_name": item["panda_name"],
                                "conflict_type": item["conflict_type"], "reason": "待人工裁决",
                                "priority": "high" if item["conflict_type"] == "redline_mandatory_review" else "medium"}
                               for item in reversed(snapshot)],
        }

    def web(request):
        if request.url.host == "www.panda.org.cn" and request.url.path in facts:
            body = {"/reloc": RELOC_QUOTE, "/redline": grounded, "/identity": identity_quote}[request.url.path]
            return html(body)
        return reject_request(request)

    with client(tmp_path, web, copilot_model(facts, agent_script, copilot_script, calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        api.post(PANDAS, headers=reviewer, json={
            "name": "测试团团", "studbook_id": "90001", "current_location": "成都基地", "summary": "既有档案",
        })
        for path in ("/reloc", "/redline", "/identity"):
            run = start(api, reviewer, mode="site_crawl", query="测试团团",
                        direct_urls=[f"https://www.panda.org.cn{path}"], max_pages=20)
            assert run["status"] == "completed", run
        cards = api.get(API + "/research/review-cards", headers=reviewer, params={"status": "pending"}).json()
        assert {card["conflict_type"] for card in cards} == {
            "baseline_conflict", "redline_mandatory_review", "identity_mismatch"}
        response = api.post(CHAT, headers=reviewer, json={"message": "当前最优先处理哪些冲突？"})
        assert response.status_code == 200, response.text
        body = response.json()
        assert [item["conflict_type"] for item in body["priority_items"]] == [
            "redline_mandatory_review", "identity_mismatch", "baseline_conflict"]
        assert body["priority_items"][0]["priority"] == "high"
        real_ids = {card["id"] for card in cards}
        assert {item["conflict_id"] for item in body["priority_items"]} == real_ids
        assert body["grounded"] is True
        assert all(citation["id"] in real_ids for citation in body["citations"])


# --------------------------------------------------------------------- 3. citation anti-hallucination gate


def test_chat_strips_fabricated_citations_actions_and_priorities(tmp_path):
    calls = []

    def copilot_script(message):
        card = message["context"]["conflict_card"]
        return {
            "answer": "回答中包含真实与伪造引用，伪造部分应被剥离。",
            "citations": [
                {"type": "conflict", "id": card["id"], "label": "真实冲突"},
                {"type": "panda", "id": "panda_fake", "label": "伪造档案"},
                {"type": "conflict", "id": "conf_fake", "label": "伪造冲突"},
                {"type": "evidence", "id": card["competing_evidences"][0]["fact_id"],
                 "label": "伪造链接", "url": "https://evil.example/fake"},
            ],
            "suggested_actions": [
                {"kind": "recheck_conflict", "label": "伪造重核", "conflict_id": "conf_fake"},
                {"kind": "open_conflict", "label": "真实打开", "conflict_id": card["id"]},
            ],
            "priority_items": [{"conflict_id": "conf_fake", "panda_name": "虚构", "conflict_type": "identity_mismatch",
                                "reason": "伪造", "priority": "high"}],
        }

    for api, reviewer, run, card in setup_baseline_conflict(tmp_path, copilot_script, calls):
        response = api.post(CHAT, headers=reviewer, json={
            "message": "解释这条冲突。", "context": {"conflict_id": card["id"]},
        })
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["stripped_citations"] == 3
        assert body["grounded"] is False
        assert len(body["citations"]) == 1 and body["citations"][0]["id"] == card["id"]
        assert [action["kind"] for action in body["suggested_actions"]] == ["open_conflict"]
        assert body["priority_items"] == []


# --------------------------------------------------------------------- 4. role permissions


def test_viewer_chat_is_readonly_and_recheck_is_forbidden(tmp_path):
    calls = []

    def copilot_script(message):
        card = message["context"]["conflict_card"]
        return {
            "answer": "只读回答。",
            "citations": [{"type": "conflict", "id": card["id"], "label": "冲突"}],
            "suggested_actions": [
                {"kind": "recheck_conflict", "label": "重核", "conflict_id": card["id"]},
                {"kind": "fill_rationale", "label": "代写理由", "conflict_id": card["id"], "draft_rationale": "草稿"},
                {"kind": "open_conflict", "label": "打开", "conflict_id": card["id"]},
            ],
            "priority_items": [],
        }

    for api, reviewer, run, card in setup_baseline_conflict(tmp_path, copilot_script, calls):
        viewer = auth(api, "viewer")
        before = table_counts(tmp_path)
        response = api.post(CHAT, headers=viewer, json={
            "message": "这条冲突是什么？", "context": {"conflict_id": card["id"]},
        })
        assert response.status_code == 200, response.text
        body = response.json()
        assert [action["kind"] for action in body["suggested_actions"]] == ["open_conflict"]
        assert all(action["read_only"] is True for action in body["suggested_actions"])
        assert table_counts(tmp_path) == before
        blocked = api.post(f"{CONFLICTS}/{card['id']}/recheck", headers=viewer, json={})
        assert blocked.status_code == 403
        missing = api.post(f"{CONFLICTS}/conf_missing/recheck", headers=reviewer, json={})
        assert missing.status_code == 404 and missing.json()["detail"] == "research_conflict_not_found"


# --------------------------------------------------------------------- 5. bounded single-card recheck


def test_recheck_refreshes_only_pending_card_with_bounded_search(tmp_path):
    new_quote = "测试团团（谱系号90001）现居卧龙神树坪基地，2026 年状态良好。"
    facts = dict(RELOC_FACTS)
    facts["/recheck-new"] = [htmlish_fact("测试团团现居卧龙神树坪基地。", quote=new_quote, category="location",
                                         fields={"location": "卧龙神树坪基地"}, studbook="90001")]
    calls = []
    searches = []
    holder = {"recheck_case": None}

    def agent_script(message):
        if message.get("copilot_step"):
            raise AssertionError("recheck must not invoke the copilot loop")
        if message["case_id"] != holder["recheck_case"]:
            return baseline_conflict_script(message)
        if message["agent_node"] == "supervisor":
            if not message["retrieved_pages"]:
                return {"action": "retrieve_more", "db_queries": [], "search_queries": ["测试团团 现居地 公告"],
                        "rationale": "补充检索现居地公告"}
            if message.get("gaps"):
                return {"action": "retrieve_more", "db_queries": [], "search_queries": ["测试团团 第二轮检索"],
                        "rationale": "尝试第二轮补充检索"}
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "复核"}
        if message["round"] < 2:
            return {"identity_decision": "matched_single", "matched_panda_id": message["candidate_ids"][0],
                    "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                    "fact_decisions": [{"fact_id": item["id"], "verdict": "needs_verification",
                                        "chinese_summary": "证据仍不足。"} for item in message["facts"]],
                    "gaps": [{"field_key": "location", "reason": "insufficient_evidence",
                              "suggested_search_angle": "继续检索现居地公告"}],
                    "analysis_reason": "证据仍不足。", "confidence": "low"}
        return {"identity_decision": "matched_single", "matched_panda_id": message["candidate_ids"][0],
                "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                "fact_decisions": [{"fact_id": item["id"], "verdict": "conflict",
                                    "chinese_summary": "补充公告仍与底库不一致。"} for item in message["facts"]],
                "gaps": [], "analysis_reason": "补充检索已核对官方公告，现居地仍与底库不一致，保留人工裁决。",
                "confidence": "medium"}

    def copilot_script(message):
        raise AssertionError("recheck must not invoke the copilot loop")

    def web(request):
        if request.url.host == "www.panda.org.cn" and request.url.path == "/reloc":
            return html(RELOC_QUOTE)
        if request.url.host == "www.bing.com":
            searches.append(request.url.params["q"])
            return rss("https://www.news.cn/recheck-new")
        if request.url == httpx.URL("https://www.news.cn/recheck-new"):
            return html(new_quote)
        return reject_request(request)

    with client(tmp_path, web, copilot_model(facts, agent_script, copilot_script, calls)) as api:
        reviewer, admin = auth(api, "reviewer"), auth(api, "admin")
        configure_ai(api, admin)
        api.post(PANDAS, headers=reviewer, json={
            "name": "测试团团", "studbook_id": "90001", "current_location": "成都基地", "summary": "既有档案",
        })
        run = start(api, reviewer, mode="site_crawl", query="测试团团",
                    direct_urls=["https://www.panda.org.cn/reloc"], max_pages=20)
        card = api.get(API + "/research/review-cards", headers=reviewer, params={"status": "pending"}).json()[0]
        from hashlib import sha256
        holder["recheck_case"] = "case_" + sha256(f"{run['id']}|{card['id']}|recheck".encode()).hexdigest()[:12]
        original_evidences = len(card["competing_evidences"])
        before = table_counts(tmp_path)
        focus = "测试团团 谱系号90001 现居地"
        response = api.post(f"{CONFLICTS}/{card['id']}/recheck", headers=reviewer,
                            json={"focus_query": focus, "allow_web_search": True})
        assert response.status_code == 200, response.text
        body = response.json()
        refreshed, recheck = body["card"], body["recheck"]
        assert refreshed["status"] == "pending"
        assert refreshed["analysis_reason"] == "补充检索已核对官方公告，现居地仍与底库不一致，保留人工裁决。"
        assert refreshed["rechecked_at"]
        trace = refreshed["agent_trace"]
        assert trace["case_id"] and trace["verdict"] == "conflict"
        assert "retrieval_agent" in trace["nodes_visited"] and "finalize" in trace["nodes_visited"]
        assert "retrieve_web" in trace["tools_called"]
        assert trace["retrieved_urls"] == ["https://www.news.cn/recheck-new"]
        assert recheck["new_pages"] == 1 and recheck["new_evidences"] == 1
        assert len(refreshed["competing_evidences"]) == original_evidences + 1
        added = refreshed["competing_evidences"][-1]
        assert added["source_url"] == "https://www.news.cn/recheck-new"
        assert added["evidence_tier"] in {"A_verified", "B_inferred", "C_unverified"}
        # Multi-round bounded search: focus first, then the gap-driven query, never
        # more than max_rounds rounds or max_pages downloads. Cross-dimension
        # pivoting may add a language/tier query within a round.
        assert searches[0] == focus
        assert "测试团团 第二轮检索" in searches
        assert len(searches) <= 8
        assert trace["nodes_visited"].count("retrieval_agent") == 2
        assert recheck["stop_reason"] in {"evidence_sufficient", "diminishing_returns", "round_limit"}
        assert body["pool_status"]["remaining_pages"] <= body["pool_status"]["total_pages"]
        assert refreshed["state_mode"] in {"conflict_ready", "identity_insufficient"}
        assert refreshed["review_brief"]["draft_rationale"]
        assert refreshed["shortlisted_candidates"]
        after = table_counts(tmp_path)
        assert after["research_pandas"] == before["research_pandas"]
        assert after["publish_queue"] == before["publish_queue"] == 0
        assert after["research_conflicts"] == before["research_conflicts"] == 1
        run_after = api.get(f"{RUNS}/{run['id']}", headers=reviewer).json()
        assert run_after["model_tokens"] > run["model_tokens"]
        assert any(page["url"] == "https://www.news.cn/recheck-new" for page in run_after["pages"])

        # Budget exceeded: canonical 409 without damaging the existing card.
        saved = api.post(API + "/ai-service/settings", headers=admin, json={
            "provider": "deepseek", "model": "deepseek-chat", "monthly_limit_yuan": "0.00", "expected_revision": 1,
        })
        assert saved.status_code == 200, saved.text
        blocked = api.post(f"{CONFLICTS}/{card['id']}/recheck", headers=reviewer, json={})
        assert blocked.status_code == 409 and blocked.json()["detail"] == "ai_budget_exceeded"
        intact = api.get(API + "/research/review-cards", headers=reviewer, params={"status": "pending"}).json()[0]
        assert intact["agent_trace"] == trace and intact["rechecked_at"] == refreshed["rechecked_at"]
        assert len(intact["competing_evidences"]) == original_evidences + 1

        # Resolved cards can no longer be rechecked.
        resolved = api.post(f"{CONFLICTS}/{card['id']}/resolve", headers=reviewer,
                            json={"action": "keep_baseline", "rationale": "维持底库记录"})
        assert resolved.status_code == 200, resolved.text
        again = api.post(f"{CONFLICTS}/{card['id']}/recheck", headers=reviewer, json={})
        assert again.status_code == 409 and again.json()["detail"] == "research_conflict_already_resolved"
        assert table_counts(tmp_path)["research_pandas"] == before["research_pandas"]


# --------------------------------------------------------------------- 6. slim run summaries + focus


def test_run_summary_slims_agent_trace_and_focuses_single_case():
    from backend.research_copilot import _run_summary

    cases = [{"case_id": f"case_{index}", "retrieved_urls": [f"https://example.com/{index}"],
              "analysis_reason": "冗长推理" * 200} for index in range(3)]
    run = {"id": "run_1", "status": "completed", "query": "测试团团", "panda_name": "测试团团",
           "studbook_id": "90001", "created_at": "2026-01-01T00:00:00Z", "finished_at": "2026-01-01T00:01:00Z",
           "counts": {"conflicts": 1}, "model_tokens": 100, "termination_reason": "completed",
           "agent_trace": {"termination_reason": "completed", "model_tokens": 123, "cases": cases}}
    summary = _run_summary(run)
    for key in ("id", "status", "query", "panda_name", "studbook_id", "created_at", "finished_at",
                "counts", "model_tokens", "termination_reason"):
        assert summary[key] == run[key]
    assert summary["agent_trace"] == {"termination_reason": "completed", "model_tokens": 123, "case_count": 3}
    focused = _run_summary(run, focus_case_id="case_1")
    assert focused["agent_trace"]["focused_case"] == cases[1]
    assert "cases" not in focused["agent_trace"]
    assert focused["agent_trace"]["case_count"] == 3
    missing = _run_summary(run, focus_case_id="case_missing")
    assert "focused_case" not in missing["agent_trace"]
    empty = _run_summary({"id": "run_2"})
    assert empty["agent_trace"] == {"termination_reason": None, "model_tokens": None, "case_count": 0}


def test_card_summary_truncates_long_analysis_reason():
    from backend.research_copilot import _card_summary

    long_reason = "长" * 300
    summary = _card_summary({"id": "conf_1", "analysis_reason": long_reason})
    assert summary["analysis_reason"] == "长" * 240 + "..."
    assert _card_summary({"id": "conf_2", "analysis_reason": "短理由"})["analysis_reason"] == "短理由"
    assert _card_summary({"id": "conf_3"})["analysis_reason"] is None


def test_chat_fence_slims_run_traces_but_keeps_case_whitelist(tmp_path):
    calls = []
    holder = {"case_id": None, "focus": False}

    def copilot_script(message):
        context = message["context"]
        for key in ("run", "latest_run"):
            trace = context[key]["agent_trace"]
            assert "cases" not in trace
            assert trace["case_count"] >= 1
            assert {"termination_reason", "model_tokens", "case_count"} <= set(trace)
        run_trace = context["run"]["agent_trace"]
        if holder["focus"]:
            assert run_trace["focused_case"]["case_id"] == holder["case_id"]
            assert "focused_case" not in context["latest_run"]["agent_trace"]
        else:
            assert "focused_case" not in run_trace
        return {
            "answer": "运行轨迹仅保留精简摘要，聚焦案例单独附带。",
            "citations": [{"type": "agent_trace", "id": holder["case_id"], "label": "运行案例轨迹"}],
            "suggested_actions": [],
            "priority_items": [],
        }

    for api, reviewer, run, card in setup_baseline_conflict(tmp_path, copilot_script, calls):
        cases = run["agent_trace"]["cases"]
        assert cases, run["agent_trace"]
        holder["case_id"] = cases[0]["case_id"]
        response = api.post(CHAT, headers=reviewer, json={
            "message": "解释这次运行的轨迹。", "context": {"run_id": run["id"]},
        })
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["grounded"] is True and body["stripped_citations"] == 0
        assert body["citations"][0]["id"] == holder["case_id"]
        holder["focus"] = True
        focused = api.post(CHAT, headers=reviewer, json={
            "message": "聚焦这条案例轨迹。",
            "context": {"run_id": run["id"], "focus_type": "agent_trace", "focus_id": holder["case_id"]},
        })
        assert focused.status_code == 200, focused.text
        assert focused.json()["grounded"] is True and focused.json()["stripped_citations"] == 0


# --------------------------------------------------------------------- 7. raised max_tokens regression


def test_chat_passes_raised_max_tokens_to_plan_and_answer(tmp_path):
    calls = []
    limits = []

    def copilot_script(message):
        if message["copilot_step"] == "plan":
            return {"action": "query_db", "db_queries": [{"name": "测试团团"}]}
        return {"answer": "最终回答。", "citations": [], "suggested_actions": [], "priority_items": []}

    handler = copilot_model({}, baseline_conflict_script, copilot_script, calls)

    def model(request):
        payload = json.loads(request.content)
        if payload["max_tokens"] != 32:
            message = json.loads(payload["messages"][1]["content"])
            if message.get("copilot_step"):
                limits.append((message["copilot_step"], payload["max_tokens"]))
        return handler(request)

    with client(tmp_path, reject_request, model) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        response = api.post(CHAT, headers=reviewer, json={"message": "你好"})
        assert response.status_code == 200, response.text
        assert response.json()["tools_used"] == ["query_library"]
    assert [step for step, _ in limits] == ["plan", "answer"]
    assert limits[0][1] >= 3600
    assert limits[1][1] >= 4000


# --------------------------------------------------------------------- 8. multi-step shared-agent tools


def test_chat_multi_step_tools_return_workbench_sync(tmp_path):
    calls = []

    def copilot_script(message):
        card = message["context"]["conflict_card"]
        step = len(message.get("tool_results") or [])
        if step == 0:
            assert message["copilot_step"] == "plan"
            return {"action": "query_workbench", "workbench_filters": {"status": "pending"}}
        if step == 1:
            assert message["tool_results"][0]["tool"] == "query_workbench_records"
            return {"action": "suggest_card_sync", "conflict_id": card["id"]}
        return {"answer": "已根据现有复核依据生成卡片同步建议。",
                "citations": [{"type": "conflict", "id": card["id"], "label": "冲突"}],
                "suggested_actions": [], "priority_items": []}

    for api, reviewer, run, card in setup_baseline_conflict(tmp_path, copilot_script, calls):
        before = table_counts(tmp_path)
        response = api.post(CHAT, headers=reviewer, json={
            "message": "帮我同步这张卡片", "context": {"conflict_id": card["id"]},
        })
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["tools_used"] == ["query_workbench_records", "suggest_card_sync"]
        assert body["workbench_sync"]["conflict_id"] == card["id"]
        assert body["workbench_sync"]["updated_fields"]["rationale"]
        assert body["workbench_sync"]["pool_status"]["total_pages"] >= 1
        assert body["workbench_sync"]["card"]["state_mode"] == "conflict_ready"
        assert [item["copilot_step"] for item in calls if item.get("copilot_step")] == ["plan", "answer", "answer"]
        assert body["stop_reason"] == "evidence_sufficient"
        assert table_counts(tmp_path) == before


def test_chat_web_verify_tool_reuses_recheck_pipeline_and_blocks_viewer(tmp_path):
    calls = []

    def copilot_script(message):
        card = message["context"]["conflict_card"]
        if not message.get("tool_results"):
            return {"action": "web_verify_and_recheck", "conflict_id": card["id"],
                    "focus_query": "测试团团 现居地"}
        return {"answer": "已复用主 Agent 流水线补充复核。",
                "citations": [{"type": "conflict", "id": card["id"], "label": "冲突"}],
                "suggested_actions": [], "priority_items": []}

    for api, reviewer, run, card in setup_baseline_conflict(tmp_path, copilot_script, calls):
        response = api.post(CHAT, headers=reviewer, json={
            "message": "补充核对这条冲突", "context": {"conflict_id": card["id"]},
        })
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["tools_used"] == ["web_verify_and_recheck"]
        assert body["workbench_sync"]["conflict_id"] == card["id"]
        assert body["workbench_sync"]["updated_fields"]["rationale"]
        refreshed = api.get(API + "/research/review-cards", headers=reviewer,
                            params={"status": "pending"}).json()[0]
        assert refreshed["rechecked_at"]
        viewer = auth(api, "viewer")
        blocked = api.post(CHAT, headers=viewer, json={
            "message": "补充核对这条冲突", "context": {"conflict_id": card["id"]},
        })
        assert blocked.status_code == 403
        assert blocked.json()["detail"] == "research_recheck_role_required"


def test_chat_payload_exposes_actor_role_and_web_recheck_permission(tmp_path):
    calls = []

    def copilot_script(message):
        return {"answer": "好的，已了解这条记录。", "citations": [],
                "suggested_actions": [], "priority_items": []}

    for api, reviewer, run, card in setup_baseline_conflict(tmp_path, copilot_script, calls):
        allowed = api.post(CHAT, headers=reviewer, json={
            "message": "这条记录可以补检吗", "context": {"conflict_id": card["id"]},
        })
        assert allowed.status_code == 200, allowed.text
        assert calls[-1]["actor_role"] == "reviewer"
        assert calls[-1]["can_web_recheck"] is True

        calls.clear()
        viewer = auth(api, "viewer")
        read_only = api.post(CHAT, headers=viewer, json={
            "message": "这条记录可以补检吗", "context": {"conflict_id": card["id"]},
        })
        assert read_only.status_code == 200, read_only.text
        assert calls[-1]["actor_role"] == "viewer"
        assert calls[-1]["can_web_recheck"] is False


# --------------------------------------------------------------------- 9. rationale_origin persistence


def _resolve_origin(tmp_path, payload):
    calls = []

    def copilot_script(message):
        raise AssertionError("resolve test must not invoke the copilot loop")

    for api, reviewer, run, card in setup_baseline_conflict(tmp_path, copilot_script, calls):
        draft = card["review_brief"]["draft_rationale"]
        statement = card["shortlisted_candidates"][0]["statement"]
        response = api.post(f"{CONFLICTS}/{card['id']}/resolve", headers=reviewer,
                            json={"action": "approve_candidate", "chosen_statement": statement} | payload(draft))
        assert response.status_code == 200, response.text
        return response.json(), card


def test_resolve_infers_ai_prefilled_rationale_origin(tmp_path):
    resolved, _ = _resolve_origin(tmp_path, lambda draft: {"rationale": draft})
    assert resolved["rationale_origin"] == "ai_prefilled_confirmed"
    with sqlite3.connect(tmp_path / "research.sqlite3") as db:
        row = db.execute("SELECT data FROM research_panda_versions ORDER BY rowid DESC LIMIT 1").fetchone()
    assert json.loads(row[0])["rationale_origin"] == "ai_prefilled_confirmed"


def test_resolve_marks_human_edited_rationale_origin(tmp_path):
    resolved, _ = _resolve_origin(
        tmp_path, lambda draft: {"rationale": "人工核对原文后改写理由", "rationale_origin": "human_edited"})
    assert resolved["rationale_origin"] == "human_edited"