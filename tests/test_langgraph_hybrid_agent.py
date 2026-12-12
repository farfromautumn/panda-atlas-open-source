import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from backend.auth import Account
from backend.main import Settings, create_app
from backend.research_agent_graph import (
    ResearchAgentGraph, apply_agent_groups, apply_case_outcome, build_agent_cases,
)
from backend.store import StoreError


API = "/api/v1"
PANDAS = API + "/library/pandas"
RUNS = API + "/research/runs"
CONFLICTS = API + "/research/conflicts"
QUEUE = API + "/publish-queue"
AI_KEY = "langgraph-agent-fixture-key"
PUBLIC_IP = "93.184.216.34"


def public_dns(host, port):
    return [PUBLIC_IP]


def reject_request(request):
    return httpx.Response(404, text=f"unexpected outbound request to {request.url.host}{request.url.path}")


def html(body, *, published=True):
    meta = "<meta property='article:published_time' content='2026-03-01T15:00:00+08:00'>" if published else ""
    return httpx.Response(200, text=f"<html><head><title>网页标题</title>{meta}</head><body><nav>不要提取导航</nav>"
                                  f"<article>{body}</article><footer>页尾</footer></body></html>",
                          headers={"Content-Type": "text/html; charset=utf-8"})


def rss(*paths):
    from xml.sax.saxutils import escape
    content = "".join(f"<item><title>检索标题</title><link>{escape(path)}</link><description>仅搜索摘要</description></item>"
                      for path in paths)
    return httpx.Response(200, text=f"<rss version='2.0'><channel>{content}</channel></rss>")


def hybrid_model(facts_by_path, agent_script, calls):
    def handler(request):
        payload = json.loads(request.content)
        assert request.headers["Authorization"] == f"Bearer {AI_KEY}"
        if payload["max_tokens"] == 32:
            value = "正常"
        else:
            assert "不可信" in payload["messages"][0]["content"]
            message = json.loads(payload["messages"][1]["content"])
            calls.append(message)
            if message.get("agent_node"):
                value = json.dumps(agent_script(message), ensure_ascii=False)
            else:
                facts = facts_by_path.get(httpx.URL(message["page_url"]).path, [])
                value = json.dumps({"facts": facts}, ensure_ascii=False)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": value}}], "usage": {"prompt_tokens": 5, "completion_tokens": 2},
        })
    return handler


def client(tmp_path, web, model):
    defaults = dict(
        path=tmp_path / "research.sqlite3", ai_master_key=Fernet.generate_key().decode(), ai_workload_approved=True,
        accounts={name: Account(role=name, password="local-fixture") for name in ("admin", "reviewer", "viewer")},
    )
    config = Settings(**defaults)
    return TestClient(create_app(
        config, test_research_resolver=public_dns, test_ai_transport=httpx.MockTransport(model),
        test_research_transport=httpx.MockTransport(web),
    ), base_url="http://localhost")


def auth(api, role):
    response = api.post(API + "/auth/login", json={"role": role, "username": role, "password": "local-fixture"})
    assert response.status_code == 200, response.text
    return {"Authorization": "Bearer " + response.json()["access_token"]}


def configure_ai(api, headers):
    ai = API + "/ai-service"
    settings = {"provider": "deepseek", "model": "deepseek-chat", "api_key": AI_KEY}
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


def htmlish_fact(statement, *, quote=None, category="event", fields=None, studbook=None, name="测试团团"):
    return dict(panda_name=name, studbook_id=studbook, category=category, fact_statement=statement,
                structured_fields=fields or {}, verbatim_quote=statement if quote is None else quote,
                published_on="2099-01-01", redline_flags=[])


# --------------------------------------------------------------------- unit graph harness


def agent_fact(fact_id, **overrides):
    fact = {
        "id": fact_id, "panda_name": "园欣", "studbook_id": "841", "category": "location",
        "fact_statement": "园欣现居龙仁爱宝乐园。", "structured_fields": {"location": "龙仁爱宝乐园"},
        "verbatim_quote": "Everland Resort", "quote_grounded": True, "subject_anchored": True,
        "evidence_tier": "C_unverified", "published_on": "2099-01-01", "observed_on": "2026-03-01",
        "source_name": "example.org", "source_url": "https://example.org/p", "page_id": None,
        "page_title": "网页标题", "is_watched_site": False, "redline_flags": [],
        "triage_outcome": "needs_verification", "triage_reason": "claim_ungrounded",
        "value": "龙仁爱宝乐园", "domain": "example.org", "baseline_id": "p1", "baseline_name": "园欣",
        "identity_ambiguous": False, "candidate_ids": ["p1"], "group_conflict": None,
    }
    fact.update(overrides)
    return fact


def unit_case(facts, *, conflict_type=None):
    baseline = {
        "id": "p1", "legacy_panda_id": "841", "name": "园欣", "studbook_id": "841", "aliases": ["乐宝"],
        "gender": "雄性", "birth_date": "2012-07-28", "current_location": "成都基地", "birth_place": None,
        "die_time": None, "summary": "",
    }
    return {
        "case_id": "case_unit", "case_key": "p1", "panda_name": "园欣", "canonical_name": "园欣",
        "studbook_id": "841", "baseline_id": "p1", "baseline": baseline, "candidate_baselines": [baseline],
        "candidate_ids": ["p1"], "python_hint": {"conflict": conflict_type, "conflicts": [], "reasons": []},
        "fact_ids": [fact["id"] for fact in facts], "facts": facts,
        "fallback_queries": [], "fallback_domains": [], "page_url": "https://example.org/p",
    }


class ScriptedAI:
    def __init__(self, script):
        self.script = script
        self.payloads = []
        self.systems = []

    def run_agent_json(self, *, system, payload, purpose, max_tokens=1600, revision=None):
        self.payloads.append(payload)
        self.systems.append(system)
        result = self.script(payload)
        if isinstance(result, Exception):
            raise result
        return result, 7


def unit_graph(tmp_path, script):
    ai = ScriptedAI(script)
    research = SimpleNamespace(ai=ai, store=SimpleNamespace(path=tmp_path / "unit.sqlite3"))
    return ResearchAgentGraph(research), ai


def run_unit(tmp_path, facts, script, *, allow_web_search=False, retrieve=None, page_texts=None,
             refresh=None, pool=None):
    graph, ai = unit_graph(tmp_path, script)
    result = graph.run_cases(
        [unit_case(facts)], run={"id": "run_unit"}, pandas=[
            {"id": "p1", "name": "园欣", "aliases": ["乐宝"], "studbook_id": "841", "legacy_panda_id": "841",
             "gender": "雄性", "birth_date": "2012-07-28", "current_location": "成都基地",
             "birth_place": None, "die_time": None, "summary": ""},
        ],
        allow_web_search=allow_web_search, retrieve=retrieve, page_texts=page_texts,
        refresh=refresh, pool=pool,
    )
    return result, ai


# --------------------------------------------------------------------- 1. real LangGraph trace


def test_real_state_graph_and_sqlite_saver_trace(tmp_path):
    fact = agent_fact("fact_1")
    script = lambda payload: (
        {"action": "query_db", "db_queries": [{"name": "园欣"}], "search_queries": [], "rationale": "先核对底库"}
        if payload["agent_node"] == "supervisor" else {
            "identity_decision": "matched_single", "matched_panda_id": "p1", "duplicate_panda_ids": [],
            "candidate_panda_ids": ["p1"],
            "fact_decisions": [{"fact_id": fact["id"], "verdict": "unchanged", "chinese_summary": "与底库一致。",
                                "overrides_python_hint": False}],
            "gaps": [], "analysis_reason": "已核对底库，身份与字段一致。", "confidence": "high",
        }
    )
    result, ai = run_unit(tmp_path, [fact], script)
    trace = result["cases"][0]["trace"]
    assert trace["nodes_visited"] == ["supervisor", "query_db", "review_agent", "finalize"]
    assert "query_library" in trace["tools_called"] and trace["db_queries_used"] == 1
    assert result["cases"][0]["matched_panda_id"] == "p1"
    assert result["by_fact"][fact["id"]]["review"]["matched_panda_id"] == "p1"
    assert [payload["agent_node"] for payload in ai.payloads] == ["supervisor", "review"]
    checkpoint = Path(f"{tmp_path / 'unit.sqlite3'}.langgraph.sqlite3")
    assert checkpoint.exists()
    with sqlite3.connect(checkpoint) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert "checkpoints" in tables


# --------------------------------------------------------------------- 2. Wu Wen duplicate 884 rows


def test_pinyin_aliases_cover_wu_wen():
    from backend.research_triage import pinyin_aliases
    assert "wuwen" in pinyin_aliases("武雯")


def test_wu_wen_duplicate_legacy_rows_are_one_biological_panda(tmp_path):
    quote = "大熊猫武雯（谱系号884）现居荷兰欧维汉兹动物园。"
    facts = {"/wuwen": [htmlish_fact(
        quote, quote=quote, category="identity", name="武雯", studbook="884",
        fields={"studbook_id": "884", "location": "荷兰欧维汉兹动物园"},
    )]}
    calls = []

    def script(message):
        if message["agent_node"] == "supervisor":
            return {"action": "query_db", "db_queries": [{"name": "武雯", "studbook_id": "884"}],
                    "search_queries": [], "rationale": "核对 #884 的历史重复档案"}
        ids = [item["id"] for item in message["facts"]]
        candidates = message["candidate_ids"]
        return {
            "identity_decision": "matched_single", "matched_panda_id": candidates[0],
            "duplicate_panda_ids": candidates[1:], "candidate_panda_ids": candidates,
            "fact_decisions": [{"fact_id": fact_id, "verdict": "unchanged",
                                "chinese_summary": "同一只大熊猫的历史重复档案。", "overrides_python_hint": True,
                                "override_reason": "底库 #884 的 2017 与 2020 出生记录是同一只个体的重复档案。"}
                               for fact_id in ids],
            "gaps": [], "analysis_reason": "#884 两条重复档案指向同一只大熊猫，保持 1:1 底库不变。",
            "confidence": "high",
        }

    def web(request):
        if request.url.host == "www.panda.org.cn" and request.url.path == "/wuwen":
            return html(quote)
        return reject_request(request)

    with client(tmp_path, web, hybrid_model(facts, script, calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        first = api.post(PANDAS, headers=reviewer, json={
            "name": "武雯", "summary": "2017 年出生记录", "birth_date": "2017-07-26",
        }).json()
        second = api.post(PANDAS, headers=reviewer, json={
            "name": "武雯", "summary": "2020 年出生记录", "birth_date": "2020-08-14",
        }).json()
        with sqlite3.connect(tmp_path / "research.sqlite3") as db:
            for panda in (first, second):
                db.execute("UPDATE research_pandas SET data=json_set(data, '$.legacy_panda_id', '884') WHERE id=?",
                           (panda["id"],))
        run = start(api, reviewer, mode="site_crawl", query="武雯",
                    direct_urls=["https://www.panda.org.cn/wuwen"], max_pages=20)
        assert run["status"] == "completed" and run["counts"]["conflicts"] == 0
        assert run["facts"][0]["triage_outcome"] == "unchanged"
        assert run["facts"][0]["triage_reason"] == "agent_review_confirmed"
        trace = run["agent_trace"]["cases"][0]
        assert trace["nodes_visited"] == ["supervisor", "query_db", "review_agent", "finalize"]
        assert "query_library" in trace["tools_called"]
        assert set(trace["duplicate_panda_ids"]) == {first["id"], second["id"]} - {trace["matched_panda_id"]}
        with sqlite3.connect(tmp_path / "research.sqlite3") as db:
            assert db.execute(
                "SELECT COUNT(*) FROM research_pandas WHERE json_extract(data, '$.legacy_panda_id')='884'"
            ).fetchone()[0] == 2
            assert db.execute("SELECT COUNT(*) FROM research_pandas").fetchone()[0] == 2
        assert api.get(CONFLICTS, headers=reviewer).json() == []
        assert api.get(QUEUE, headers=reviewer).json() == []


# --------------------------------------------------------------------- 3. Chuan Chuan evidence gap


def test_chuan_chuan_gap_triggers_targeted_search_and_round_two(tmp_path):
    primary = "大熊猫川川近日状态良好，参与日常体检。"
    supplemental = "川川（谱系号231）现居卧龙神树坪基地，2026 年状态良好。"
    facts = {"/cc": [htmlish_fact(
        primary, quote=primary, category="identity", name="川川", fields={"location": "卧龙神树坪基地"},
    )]}
    calls = []
    searches = []

    def script(message):
        if message["agent_node"] == "supervisor":
            if not message["retrieved_pages"] and not message.get("gaps"):
                return {"action": "review",
                        "db_queries": [], "search_queries": [],
                        "rationale": "先由复核节点判断身份是否足够明确"}
            if not message["retrieved_pages"]:
                return {"action": "retrieve_more", "db_queries": [],
                        "search_queries": ["川川 大熊猫 谱系号 231"],
                        "rationale": "复核提示身份歧义，定向检索谱系号 231 的公开档案"}
            return {"action": "review", "db_queries": [], "search_queries": [],
                    "rationale": "补充档案已定位，进入复核"}
        ids = [item["id"] for item in message["facts"]]
        if not message["retrieved_pages"]:
            return {
                "identity_decision": "ambiguous_identity", "matched_panda_id": None,
                "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                "fact_decisions": [{"fact_id": fact_id, "verdict": "needs_verification",
                                    "chinese_summary": "川川的身份仍存在歧义。"} for fact_id in ids],
                "gaps": [{"field_key": "identity", "reason": "ambiguous_identity",
                          "suggested_search_angle": "检索谱系号 231 的出生地与现居地档案"}],
                "analysis_reason": "同名个体 #231 与 #202 需要补充谱系档案。", "confidence": "low",
            }
        matched = next(candidate["id"] for candidate in message["candidate_baselines"]
                       if str(candidate.get("studbook_id") or "").strip() == "231")
        return {
            "identity_decision": "matched_single", "matched_panda_id": matched,
            "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
            "fact_decisions": [{"fact_id": fact_id, "verdict": "unchanged",
                                "chinese_summary": "补充档案确认为谱系号 231 的川川。"} for fact_id in ids],
            "gaps": [], "analysis_reason": "补充档案确认身份为谱系号 231 的川川。", "confidence": "medium",
        }

    def web(request):
        host, path = request.url.host, request.url.path
        if host == "www.panda.org.cn" and path == "/cc":
            return html(primary)
        if host == "www.bing.com":
            searches.append(request.url.params["q"])
            return rss("https://www.news.cn/cc231")
        if request.url == httpx.URL("https://www.news.cn/cc231"):
            return html(supplemental)
        return reject_request(request)

    with client(tmp_path, web, hybrid_model(facts, script, calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        selected = api.post(PANDAS, headers=reviewer, json={
            "name": "川川", "studbook_id": "231", "birth_date": "2000-09-21", "summary": "谱系号 231 档案",
        }).json()
        api.post(PANDAS, headers=reviewer, json={
            "name": "川川", "studbook_id": "202", "birth_date": "2010-08-19", "summary": "谱系号 202 档案",
        })
        run = start(api, reviewer, mode="site_crawl", query="川川",
                    direct_urls=["https://www.panda.org.cn/cc"], max_pages=20)
        assert run["status"] == "completed"
        trace = run["agent_trace"]["cases"][0]
        assert trace["rounds"] == 2
        assert trace["nodes_visited"].count("retrieval_agent") == 1
        assert trace["nodes_visited"].count("review_agent") == 2
        assert "川川 大熊猫 谱系号 231" in trace["search_queries"]
        assert searches == ["川川 大熊猫 谱系号 231"]
        assert any("cc231" in page["url"] for page in run["pages"])
        assert run["facts"][0]["triage_outcome"] == "unchanged"
        assert run["facts"][0]["triage_reason"] == "agent_review_confirmed"
        assert run["agent_trace"]["cases"][0]["matched_panda_id"] == selected["id"]
        assert run["counts"]["conflicts"] == 0


# --------------------------------------------------------------------- 4. Le Bao cross-lingual


def test_lebao_cross_lingual_quote_overrides_python_claim_without_renaming(tmp_path):
    body = "Le Bao (studbook 841) lives at Everland Resort in Yongin, South Korea."
    statement = "乐宝现居韩国龙仁爱宝乐园。"
    facts = {"/lebao": [htmlish_fact(
        statement, quote="Everland Resort", category="location", name="乐宝", studbook="841",
        fields={"location": "龙仁爱宝乐园"},
    )]}
    calls = []

    def script(message):
        if message["agent_node"] == "supervisor":
            return {"action": "review", "db_queries": [], "search_queries": [],
                    "rationale": "页面英文原文已逐字复核，进入跨语言核验"}
        fact_id = message["facts"][0]["id"]
        matched = message["candidate_ids"][0]
        return {
            "identity_decision": "matched_single", "matched_panda_id": matched,
            "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
            "fact_decisions": [{
                "fact_id": fact_id, "verdict": "verified_update",
                "chinese_summary": "乐宝现居韩国龙仁爱宝乐园（Everland Resort）。",
                "normalized_value": "龙仁爱宝乐园", "cross_lingual_grounded": True,
                "overrides_python_hint": True,
                "override_reason": "Python 因中英跨语言将逐字命中的英文原文判为未落地，复核后确认。",
            }],
            "gaps": [], "analysis_reason": "Everland Resort 原文逐字命中，跨语言事实成立。", "confidence": "high",
        }

    def web(request):
        if request.url.host == "pandaforest.org" and request.url.path == "/lebao":
            return html(body)
        return reject_request(request)

    with client(tmp_path, web, hybrid_model(facts, script, calls)) as api:
        reviewer, viewer = auth(api, "reviewer"), auth(api, "viewer")
        configure_ai(api, auth(api, "admin"))
        created = api.post(PANDAS, headers=reviewer, json={
            "name": "园欣", "aliases": ["乐宝"], "studbook_id": "841", "gender": "雄性",
            "birth_date": "2012-07-28", "current_location": "成都基地", "summary": "既有档案",
        })
        assert created.status_code == 201, created.text
        run = start(api, reviewer, mode="site_crawl", query="园欣",
                    direct_urls=["https://pandaforest.org/lebao"], max_pages=20)
        assert run["status"] == "completed"
        fact = run["facts"][0]
        assert fact["triage_outcome"] == "publish_queued"
        assert fact["triage_reason"] == "agent_verified_update"
        assert fact["agent_trace"]["verdict"] == "verified_update"
        assert fact["agent_trace"]["overrides_python_hint"] is True
        review_payload = next(payload for payload in calls if payload.get("agent_node") == "review")
        assert "Everland Resort" in review_payload["page_text"]
        panda = api.get(PANDAS, headers=viewer).json()[0]
        assert panda["name"] == "园欣" and panda["current_location"] == "龙仁爱宝乐园"
        items = api.get(QUEUE, headers=viewer).json()
        assert items and items[0]["origin"] == "auto_no_conflict" and items[0]["business_applied"] is True
        assert "乐宝" in panda["aliases"]


# --------------------------------------------------------------------- 5. guardrails


def test_python_guardrails_block_ungrounded_pii_and_name_rewrites(tmp_path):
    ungrounded = agent_fact("fact_un", page_id="pg_un", quote_grounded=True, verbatim_quote="不存在的引文",
                            category="event", value="合成活动")
    pii = agent_fact("fact_pii", page_id="pg_pii", redline_flags=["sensitive_identity_pii"],
                     verbatim_quote="志愿者姓名张小青", category="event", value="志愿者")
    rename = agent_fact("fact_name", page_id="pg_name", category="identity", value="884",
                        statement="网页称其名为虚构新名。", structured_fields={"studbook_id": "884"},
                        verbatim_quote="Studbook 884",
                        triage_outcome="conflict_review", triage_reason="identity_ambiguous")
    facts = [ungrounded, pii, rename]

    def script(payload):
        if payload["agent_node"] == "supervisor":
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "进入复核"}
        return {
            "identity_decision": "matched_single", "matched_panda_id": "p1", "duplicate_panda_ids": [],
            "candidate_panda_ids": ["p1"],
            "fact_decisions": [
                {"fact_id": "fact_un", "verdict": "verified_update", "chinese_summary": "尝试发布。"},
                {"fact_id": "fact_pii", "verdict": "verified_update", "chinese_summary": "尝试发布。"},
                {"fact_id": "fact_name", "verdict": "verified_update", "normalized_value": "虚构新名",
                 "chinese_summary": "尝试改名。"},
            ],
            "gaps": [], "analysis_reason": "尝试自动应用。", "confidence": "high",
        }

    page_texts = {"pg_un": "页面没有任何引文", "pg_pii": "志愿者姓名张小青", "pg_name": "Studbook 884"}
    result, _ = run_unit(tmp_path, facts, script, page_texts=page_texts)
    decisions = {item["fact_id"]: item["verdict"] for item in result["cases"][0]["review"]["fact_decisions"]}
    assert decisions["fact_un"] == "needs_verification"
    assert decisions["fact_pii"] == "conflict"
    assert decisions["fact_name"] == "unchanged"
    blockers = {override.get("blocker") for override in result["cases"][0]["trace"]["overrides"]}
    assert {"quote_ungrounded", "sensitive_redline", "formal_name_immutable"} <= blockers
    assert result["cases"][0]["review"]["fact_decisions"][2]["normalized_value"] is None


# --------------------------------------------------------------------- 6. fast path


def test_fast_path_case_skips_langgraph_and_agent_calls(tmp_path):
    baseline = {"id": "p1", "name": "园欣", "aliases": ["乐宝"], "studbook_id": "90001",
                "gender": "雄性", "birth_date": "2012-07-28", "current_location": "成都基地",
                "summary": "既有档案"}
    quote = "大熊猫测试团团（谱系号90001）现居成都基地。"
    raw = {"id": "fact_fast", "panda_name": "测试团团", "studbook_id": "90001", "category": "location",
           "structured_fields": {"location": "成都基地"}, "verbatim_quote": quote,
           "quote_grounded": True, "redline_flags": [], "triage_outcome": "unchanged",
           "triage_reason": "already_matches_baseline", "evidence_tier": "A_verified",
           "_is_watched": True, "_identity": SimpleNamespace(ambiguous=False, candidates=[]),
           "_baseline": baseline}
    groups = [(baseline, [raw], None)]
    assert build_agent_cases(groups, pandas=[baseline], run={"id": "run_fast"}, web_allowed=True,
                             any_external=False, searched=set()) == []

    facts = {"/status": [htmlish_fact("大熊猫测试团团现居成都基地。", quote=quote, category="location",
                                      fields={"location": "成都基地"}, studbook="90001")]}
    calls = []

    def script(message):
        if message["agent_node"] == "supervisor":
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "复核"}
        return {"identity_decision": "matched_single", "matched_panda_id": message["candidate_ids"][0],
                "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                "fact_decisions": [], "gaps": [], "analysis_reason": "复核。", "confidence": "high"}

    def web(request):
        if request.url.host == "www.panda.org.cn" and request.url.path == "/status":
            return html(quote)
        return reject_request(request)

    with client(tmp_path, web, hybrid_model(facts, script, calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        created = api.post(PANDAS, headers=reviewer, json={
            "name": "测试团团", "studbook_id": "90001", "current_location": "成都基地", "summary": "既有档案",
        })
        assert created.status_code == 201, created.text
        run = start(api, reviewer, mode="site_crawl", query="测试团团",
                    direct_urls=["https://www.panda.org.cn/status"])
        assert run["status"] == "completed"
        assert run["facts"][0]["triage_outcome"] == "unchanged"
        assert not any(payload.get("agent_node") for payload in calls)
        assert not Path(f"{tmp_path / 'research.sqlite3'}.langgraph.sqlite3").exists()


# --------------------------------------------------------------------- 7. budget and round limit


def test_ai_budget_exceeded_terminates_graph_without_losing_work(tmp_path):
    fact = agent_fact("fact_budget")

    def script(payload):
        return StoreError(409, "ai_budget_exceeded")

    result, _ = run_unit(tmp_path, [fact], script)
    trace = result["cases"][0]["trace"]
    assert result["termination_reason"] == "ai_budget_exceeded"
    assert trace["termination_reason"] == "ai_budget_exceeded"
    assert trace["nodes_visited"] == ["supervisor", "finalize"]
    assert result["cases"][0]["review"] is None
    assert result["by_fact"][fact["id"]]["fact_ids"] == [fact["id"]]


def test_zero_gain_round_stops_early_instead_of_filling_caps(tmp_path):
    fact = agent_fact("fact_loop")
    retrieve_calls = []

    def script(payload):
        if payload["agent_node"] == "supervisor":
            return {"action": "retrieve_more", "db_queries": [], "search_queries": ["川川 谱系号"],
                    "rationale": "继续补充检索"}
        return {
            "identity_decision": "ambiguous_identity", "matched_panda_id": None, "duplicate_panda_ids": [],
            "candidate_panda_ids": ["p1"],
            "fact_decisions": [{"fact_id": fact["id"], "verdict": "needs_verification",
                                "chinese_summary": "身份仍未确定。"}],
            "gaps": [{"field_key": "identity", "reason": "ambiguous_identity",
                      "suggested_search_angle": "继续检索谱系档案"}],
            "analysis_reason": "证据仍不足。", "confidence": "low",
        }

    def retrieve(queries, exclude_domains):
        retrieve_calls.append(list(queries))
        return []

    result, _ = run_unit(tmp_path, [fact], script, allow_web_search=True, retrieve=retrieve)
    trace = result["cases"][0]["trace"]
    # Adaptive loop pivots across Chinese strategies first, then still tries the
    # English pinyin dimension before stopping (rather than a 1-strike kill or
    # filling every cap).
    assert result["termination_reason"] == "insufficient_evidence"
    assert trace["termination_reason"] == "insufficient_evidence"
    assert trace["rounds"] == 1
    assert trace["nodes_visited"].count("retrieval_agent") == 1
    assert len(retrieve_calls) == 3
    assert trace["pivot_count"] == 2 and trace["consecutive_no_gain"] == 3
    assert trace["stop_reason"] == "insufficient_evidence"
    assert result["cases"][0]["review"]["identity_decision"] == "ambiguous_identity"


def test_evidence_sufficient_stops_after_single_round(tmp_path):
    fact = agent_fact("fact_ok")
    retrieve_calls = []

    def script(payload):
        if payload["agent_node"] == "supervisor":
            if not payload.get("retrieved_pages"):
                return {"action": "retrieve_more", "db_queries": [], "search_queries": ["园欣 现居地"],
                        "rationale": "补一条官方公告"}
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "证据充足"}
        return {"identity_decision": "matched_single", "matched_panda_id": "p1", "duplicate_panda_ids": [],
                "candidate_panda_ids": ["p1"],
                "fact_decisions": [{"fact_id": fact["id"], "verdict": "unchanged",
                                    "chinese_summary": "已由补充来源确认。"}],
                "gaps": [], "analysis_reason": "补充来源已确认现居地。", "confidence": "high"}

    def retrieve(queries, exclude_domains):
        retrieve_calls.append(list(queries))
        return [{"page_id": "page_ok", "url": "https://news.example.org/ok", "title": "公告",
                 "source_name": "news.example.org", "published_on": "2099-01-01",
                 "observed_on": "2026-03-01", "text": "园欣现居龙仁爱宝乐园。"}]

    result, _ = run_unit(tmp_path, [fact], script, allow_web_search=True, retrieve=retrieve)
    trace = result["cases"][0]["trace"]
    assert trace["rounds"] == 1
    assert trace["nodes_visited"].count("supervisor") == 1
    assert len(retrieve_calls) == 1
    assert trace["stop_reason"] == "evidence_sufficient"
    assert result["cases"][0]["review"]["gaps"] == []


def test_supplemental_pool_share_cap_and_status_roundtrip():
    from backend.research_agent_graph import SupplementalPool

    pool = SupplementalPool(12)
    assert pool.per_case_cap("a") == 6
    assert pool.consume("a", 3) == 3
    assert pool.per_case_cap("a") == 4
    assert pool.room("a") == 1
    status = pool.status()
    assert status["remaining_pages"] == 9 and status["used_pages"] == 3
    restored = SupplementalPool(0, status=status)
    assert restored.remaining == 9 and restored.case_used("a") == 3
    assert restored.per_case_cap("b") <= restored.remaining
    assert restored.consume("b", 99) <= restored.remaining


def test_refresh_merges_supplemental_facts_into_review_payload_same_turn(tmp_path):
    fact = agent_fact("fact_base")
    extra = agent_fact("fact_extra", fact_statement="园欣现居新地点。", value="新地点",
                       structured_fields={"location": "新地点"}, source_url="https://news.example.org/x")
    review_fact_ids: list[list[str]] = []

    def script(payload):
        if payload["agent_node"] == "supervisor":
            if not payload.get("retrieved_pages"):
                return {"action": "retrieve_more", "db_queries": [], "search_queries": ["园欣 现居"],
                        "rationale": "补充一条来源"}
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "复核"}
        review_fact_ids.append([item["id"] for item in payload["facts"]])
        return {"identity_decision": "matched_single", "matched_panda_id": "p1", "duplicate_panda_ids": [],
                "candidate_panda_ids": ["p1"],
                "fact_decisions": [{"fact_id": item["id"], "verdict": "unchanged", "chinese_summary": "已确认。"}
                                   for item in payload["facts"]],
                "gaps": [], "analysis_reason": "补充事实已并入本回合复核。", "confidence": "high"}

    def retrieve(queries, exclude_domains):
        return [{"page_id": "page_x", "url": "https://news.example.org/x", "title": "公告",
                 "source_name": "news.example.org", "published_on": "2099-01-01",
                 "observed_on": "2026-03-01", "text": "园欣现居新地点。"}]

    def refresh(ref):
        return {"facts": [fact, extra]}

    result, _ = run_unit(tmp_path, [fact], script, allow_web_search=True,
                         retrieve=retrieve, refresh=refresh)
    assert review_fact_ids and review_fact_ids[0] == ["fact_base", "fact_extra"]
    assert result["cases"][0]["review"]["identity_decision"] == "matched_single"


# --------------------------------------------------------------------- 8. query_db hits outside initial candidates


def test_query_db_hit_outside_initial_candidates_is_accepted(tmp_path):
    fact = agent_fact("fact_db_hit", panda_name="盼盼", studbook_id="302",
                      fact_statement="盼盼现居北京动物园。", structured_fields={"location": "北京动物园"},
                      value="北京动物园", verbatim_quote="盼盼现居北京动物园",
                      baseline_id=None, baseline_name=None, candidate_ids=[])
    case = unit_case([fact])
    case.update(baseline=None, baseline_id=None, candidate_baselines=[], candidate_ids=[],
                panda_name="盼盼", canonical_name="盼盼", case_key="盼盼", studbook_id="302")
    library = {"id": "p_pan", "name": "盼盼", "aliases": [], "studbook_id": "302", "legacy_panda_id": "302",
               "gender": "雄性", "birth_date": "1985-06-01", "current_location": "北京动物园",
               "birth_place": None, "die_time": None, "summary": ""}

    def script(payload):
        if payload["agent_node"] == "supervisor":
            return {"action": "query_db", "db_queries": [{"name": "盼盼", "studbook_id": "302"}],
                    "search_queries": [], "rationale": "初始候选为空，先查底库"}
        return {"identity_decision": "matched_single", "matched_panda_id": "p_pan",
                "duplicate_panda_ids": [], "candidate_panda_ids": ["p_pan"],
                "fact_decisions": [{"fact_id": fact["id"], "verdict": "unchanged",
                                    "chinese_summary": "与底库 #302 档案一致。"}],
                "gaps": [], "analysis_reason": "底库检索确认身份。", "confidence": "high"}

    graph, _ = unit_graph(tmp_path, script)
    result = graph.run_cases([case], run={"id": "run_db_hit"}, pandas=[library], allow_web_search=False)
    trace = result["cases"][0]["trace"]
    assert "query_library" in trace["tools_called"]
    assert trace["matched_panda_id"] == "p_pan"
    assert not any(item.get("blocker") == "unknown_panda_id" for item in trace["overrides"])
    raw = dict(fact)
    baseline, _, conflict_type = apply_agent_groups([(None, [raw], None)], result, [library])[0]
    assert baseline is not None and baseline["id"] == "p_pan" and baseline["legacy_panda_id"] == "302"
    assert raw["triage_outcome"] == "unchanged" and conflict_type is None


# --------------------------------------------------------------------- 9. missing baseline must never auto-create


def test_missing_baseline_blocks_verified_update_from_creating_panda(tmp_path):
    for identity, expected in (("matched_single", "needs_verification"),
                               ("new_panda_candidate", "new_panda_candidate")):
        fact = agent_fact(f"fact_nb_{identity}")
        outcome = {"case_id": "case_nb", "matched_panda_id": None, "analysis_reason": "",
                   "review": {"identity_decision": identity, "matched_panda_id": None,
                              "fact_decisions": [{"fact_id": fact["id"], "verdict": "verified_update",
                                                  "chinese_summary": "试图自动发布。"}]}}
        baseline, conflict_type = apply_case_outcome(None, [fact], None, outcome, {})
        assert baseline is None and conflict_type is None
        assert fact["triage_outcome"] == expected
        assert fact["triage_reason"] == "agent_missing_baseline"

    quote = "大熊猫盼盼现居北京动物园。"
    facts = {"/panpan": [htmlish_fact(quote, quote=quote, category="location", name="盼盼",
                                      fields={"location": "北京动物园"})]}
    calls = []

    def script(message):
        if message["agent_node"] == "supervisor":
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "复核"}
        return {"identity_decision": "ambiguous_identity", "matched_panda_id": None,
                "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                "fact_decisions": [{"fact_id": item["id"], "verdict": "verified_update",
                                    "chinese_summary": "盼盼现居北京动物园。",
                                    "normalized_value": "北京动物园"} for item in message["facts"]],
                "gaps": [], "analysis_reason": "同名个体无法区分，但模型仍试图发布。", "confidence": "low"}

    def web(request):
        if request.url.host == "www.panda.org.cn" and request.url.path == "/panpan":
            return html(quote)
        return reject_request(request)

    with client(tmp_path, web, hybrid_model(facts, script, calls)) as api:
        reviewer, viewer = auth(api, "reviewer"), auth(api, "viewer")
        configure_ai(api, auth(api, "admin"))
        for studbook in ("111", "222"):
            created = api.post(PANDAS, headers=reviewer, json={
                "name": "盼盼", "studbook_id": studbook, "summary": f"谱系号 {studbook} 档案",
            })
            assert created.status_code == 201, created.text
        run = start(api, reviewer, mode="site_crawl", query="盼盼",
                    direct_urls=["https://www.panda.org.cn/panpan"], max_pages=20)
        assert run["status"] == "completed"
        assert run["facts"][0]["triage_outcome"] in {"needs_verification", "conflict_review"}
        assert run["counts"]["publish_queued"] == 0
        overrides = run["agent_trace"]["cases"][0]["overrides"]
        assert any(item.get("blocker") == "missing_baseline_no_auto_create" for item in overrides)
        assert api.get(QUEUE, headers=viewer).json() == []
        assert len(api.get(PANDAS, headers=viewer).json()) == 2
        with sqlite3.connect(tmp_path / "research.sqlite3") as db:
            assert db.execute("SELECT COUNT(*) FROM research_pandas").fetchone()[0] == 2


# --------------------------------------------------------------------- 10. redline conflict in non-matched group


def test_redline_conflict_in_non_matched_group_gets_conflict_type(tmp_path):
    grounded = "大熊猫测试团团（谱系号90001）现居成都基地。"
    pii_statement = "测试团团现居成都基地，饲养员联系电话13800000000。"
    facts = {"/redline": [
        htmlish_fact(grounded, quote=grounded, category="location",
                     fields={"location": "成都基地"}, studbook="90001"),
        htmlish_fact(pii_statement, quote="页面中不存在的迁居公告引文", category="location",
                     fields={"location": "成都基地"}, studbook="90001"),
    ]}
    calls = []

    def script(message):
        if message["agent_node"] == "supervisor":
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "复核"}
        decisions = []
        for item in message["facts"]:
            if item["redline_flags"]:
                decisions.append({"fact_id": item["id"], "verdict": "verified_update",
                                  "chinese_summary": "模型试图发布含敏感信息的事实。"})
            else:
                decisions.append({"fact_id": item["id"], "verdict": "unchanged",
                                  "chinese_summary": "与底库一致。"})
        return {"identity_decision": "ambiguous_identity", "matched_panda_id": None,
                "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                "fact_decisions": decisions, "gaps": [],
                "analysis_reason": "身份存疑且存在红线事实。", "confidence": "low"}

    def web(request):
        if request.url.host == "www.panda.org.cn" and request.url.path == "/redline":
            return html(grounded)
        return reject_request(request)

    with client(tmp_path, web, hybrid_model(facts, script, calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        created = api.post(PANDAS, headers=reviewer, json={
            "name": "测试团团", "studbook_id": "90001", "current_location": "成都基地", "summary": "既有档案",
        })
        assert created.status_code == 201, created.text
        run = start(api, reviewer, mode="site_crawl", query="测试团团",
                    direct_urls=["https://www.panda.org.cn/redline"], max_pages=20)
        assert run["status"] == "completed"
        assert run["counts"]["conflicts"] == 1
        flagged = next(fact for fact in run["facts"] if fact["redline_flags"])
        assert flagged["triage_outcome"] == "conflict_review"
        assert flagged["conflict_id"]
        assert any(item.get("blocker") == "sensitive_redline"
                   for item in run["agent_trace"]["cases"][0]["overrides"])
        conflicts = api.get(CONFLICTS, headers=reviewer).json()
        assert len(conflicts) == 1
        assert conflicts[0]["id"] == flagged["conflict_id"]
        assert conflicts[0]["conflict_type"] == "redline_mandatory_review"
        assert api.get(QUEUE, headers=reviewer).json() == []


# --------------------------------------------------------------------- 11. agent still runs after page quota exhausted


def test_execute_runs_agent_after_page_quota_exhausted(tmp_path):
    quote = "大熊猫测试团团（谱系号90001）状态良好。"
    statement = "测试团团现居卧龙神树坪基地。"
    facts = {"/quota": [htmlish_fact(statement, quote=quote, category="location",
                                     fields={"location": "卧龙神树坪基地"}, studbook="90001")]}
    calls = []
    searches = []

    def script(message):
        if message["agent_node"] == "supervisor":
            return {"action": "query_db", "db_queries": [{"name": "测试团团", "studbook_id": "90001"}],
                    "search_queries": ["测试团团 现居地"], "rationale": "配额耗尽仍核对底库"}
        return {"identity_decision": "matched_single", "matched_panda_id": message["candidate_ids"][0],
                "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                "fact_decisions": [{"fact_id": item["id"], "verdict": "needs_verification",
                                    "chinese_summary": "现居地仍未逐字落地。"} for item in message["facts"]],
                "gaps": [{"field_key": "location", "reason": "insufficient_evidence",
                          "suggested_search_angle": "检索现居地公告"}],
                "analysis_reason": "底库已核对，证据仍不足。", "confidence": "low"}

    def web(request):
        if request.url.host == "www.bing.com":
            searches.append(request.url.params["q"])
            return rss()
        if request.url.host == "pandaforest.org" and request.url.path == "/quota":
            return html(quote)
        return reject_request(request)

    with client(tmp_path, web, hybrid_model(facts, script, calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        created = api.post(PANDAS, headers=reviewer, json={
            "name": "测试团团", "studbook_id": "90001", "current_location": "成都基地", "summary": "既有档案",
        })
        assert created.status_code == 201, created.text
        run = start(api, reviewer, mode="site_crawl", query="测试团团",
                    direct_urls=["https://pandaforest.org/quota", "https://pandaforest.org/extra"],
                    max_pages=1)
        assert run["status"] == "completed"
        assert run["termination_reason"] == "max_pages_reached"
        assert run["counts"]["discovered"] == 1
        trace = run["agent_trace"]["cases"][0]
        assert trace["nodes_visited"] == ["supervisor", "query_db", "review_agent", "finalize"]
        assert "query_library" in trace["tools_called"]
        assert "retrieve_web" not in trace["tools_called"]
        assert trace["search_rounds"] == 0
        assert searches == []
        assert run["facts"][0]["triage_outcome"] == "needs_verification"


# --------------------------------------------------------------------- 12. token accounting and first-round finalize


def test_agent_tokens_counted_and_first_round_finalize_redirected(tmp_path):
    fact = agent_fact("fact_fin")

    def unit_script(payload):
        if payload["agent_node"] == "supervisor":
            return {"action": "finalize", "db_queries": [], "search_queries": [], "rationale": "试图首轮直接结束"}
        return {"identity_decision": "matched_single", "matched_panda_id": "p1",
                "duplicate_panda_ids": [], "candidate_panda_ids": ["p1"],
                "fact_decisions": [{"fact_id": fact["id"], "verdict": "unchanged",
                                    "chinese_summary": "复核完成。"}],
                "gaps": [], "analysis_reason": "首轮强制复核。", "confidence": "high"}

    result, _ = run_unit(tmp_path, [fact], unit_script)
    trace = result["cases"][0]["trace"]
    assert trace["nodes_visited"] == ["supervisor", "review_agent", "finalize"]
    assert result["cases"][0]["review"] is not None
    assert result["model_tokens"] == 14

    quote = "大熊猫测试团团（谱系号90001）状态良好。"
    statement = "测试团团现居卧龙神树坪基地。"
    facts = {"/tokens": [htmlish_fact(statement, quote=quote, category="location",
                                      fields={"location": "卧龙神树坪基地"}, studbook="90001")]}
    calls = []

    def script(message):
        if message["agent_node"] == "supervisor":
            return {"action": "review", "db_queries": [], "search_queries": [], "rationale": "复核"}
        return {"identity_decision": "matched_single", "matched_panda_id": message["candidate_ids"][0],
                "duplicate_panda_ids": [], "candidate_panda_ids": message["candidate_ids"],
                "fact_decisions": [{"fact_id": item["id"], "verdict": "needs_verification",
                                    "chinese_summary": "现居地仍未逐字落地。"} for item in message["facts"]],
                "gaps": [], "analysis_reason": "证据不足，保持待核实。", "confidence": "low"}

    def web(request):
        if request.url.host == "pandaforest.org" and request.url.path == "/tokens":
            return html(quote)
        return reject_request(request)

    with client(tmp_path, web, hybrid_model(facts, script, calls)) as api:
        reviewer = auth(api, "reviewer")
        configure_ai(api, auth(api, "admin"))
        created = api.post(PANDAS, headers=reviewer, json={
            "name": "测试团团", "studbook_id": "90001", "current_location": "成都基地", "summary": "既有档案",
        })
        assert created.status_code == 201, created.text
        run = start(api, reviewer, mode="site_crawl", query="测试团团",
                    direct_urls=["https://pandaforest.org/tokens"], max_pages=20)
        assert run["status"] == "completed"
        agent_tokens = run["agent_trace"]["model_tokens"]
        assert agent_tokens == 14
        assert run["model_tokens"] == agent_tokens + 7
        replay = api.post(f"{RUNS}/{run['id']}/retriage", headers=reviewer, json={"allow_web_search": False})
        assert replay.status_code == 200, replay.text
        body = replay.json()
        assert body["cached_pages"] == 1 and body["reextracted_pages"] == 0
        assert body["run"]["agent_trace"]["model_tokens"] == 14
        assert body["model_tokens"] == 14
        assert body["run"]["model_tokens"] == 14
