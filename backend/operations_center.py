"""Read-only AI operations centre aggregation (TASK: V3 admin & operations).

Everything returned here is aggregated from the local SQLite workspace. The
A/B benchmark card only reports numbers that exist in a real benchmark JSON
file; otherwise it stays in an explicit `pending_benchmark` state.
"""

import json
import os
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, Request

from .research_experiences import experience_summary as _experience_summary

router = APIRouter(prefix="/api/v1")

ROOT = Path(__file__).resolve().parents[1]
STOP_LABELS = {
    "evidence_sufficient": "证据充分，提前收口",
    "diminishing_returns": "连续无新增证据，自主早停",
    "round_limit": "达到检索轮次上限，移交人工",
    "max_pages_reached": "达到网页采集上限，提前收口",
    "budget_exhausted": "检索预算用尽，提前收口",
    "error": "运行异常终止",
}
STATUS_LABELS = {
    "queued": "排队中", "running": "进行中", "completed": "已完成", "failed": "运行失败",
}


def _stamp() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _count(db, table: str, where: str = "", params: tuple = ()) -> int:
    try:
        sql = f"SELECT COUNT(*) AS n FROM {table}" + (f" WHERE {where}" if where else "")
        return int(db.execute(sql, params).fetchone()["n"])
    except Exception:  # noqa: BLE001 - optional tables differ between deployments
        return 0


def _rows(db, table: str, where: str = "", params: tuple = ()) -> list[dict]:
    try:
        sql = f"SELECT data FROM {table}" + (f" WHERE {where}" if where else "")
        result = []
        for row in db.execute(sql, params):
            try:
                result.append(json.loads(row["data"]))
            except (TypeError, ValueError):
                continue
        return result
    except Exception:  # noqa: BLE001
        return []


def _run_rows(db) -> list[dict]:
    try:
        rows = []
        for row in db.execute("SELECT created_at, data FROM research_runs ORDER BY created_at DESC"):
            try:
                run = json.loads(row["data"])
            except (TypeError, ValueError):
                continue
            run["_created_at"] = row["created_at"]
            rows.append(run)
        return rows
    except Exception:  # noqa: BLE001
        return []


def _duration_seconds(run: dict) -> float | None:
    start, end = run.get("created_at"), run.get("finished_at")
    if not (start and end):
        return None
    try:
        return round((datetime.fromisoformat(end.replace("Z", "+00:00"))
                      - datetime.fromisoformat(start.replace("Z", "+00:00"))).total_seconds(), 1)
    except ValueError:
        return None


def _node_stats(runs: list[dict], pending_conflicts: int, pending_publish: int) -> dict:
    visits = {"supervisor": 0, "query_db": 0, "review_agent": 0, "finalize": 0}
    trace_runs = 0
    for run in runs:
        cases = ((run.get("agent_trace") or {}).get("cases")) or []
        if cases:
            trace_runs += 1
        for case in cases:
            for node in case.get("nodes_visited") or []:
                if node in visits:
                    visits[node] += 1
    discovered = sum(int((run.get("counts") or {}).get("discovered") or 0) for run in runs)
    dedupe_skipped = sum(int((run.get("counts") or {}).get("dedupe_skipped") or 0) for run in runs)
    irrelevant_skipped = sum(int((run.get("counts") or {}).get("irrelevant_skipped") or 0) for run in runs)
    unchanged_skipped = sum(int((run.get("counts") or {}).get("unchanged") or 0) for run in runs)
    direct_rules = sum(int((run.get("counts") or {}).get("auto_updated") or 0) for run in runs)
    extracted_facts = sum(int((run.get("counts") or {}).get("facts_extracted") or 0) for run in runs)
    filtered_total = dedupe_skipped + irrelevant_skipped + unchanged_skipped
    return {
        "discover": {"visits": discovered, "runs": len(runs), "label": "全网信息发现 · 程序初筛"},
        "filtered": {
            "visits": filtered_total,
            "runs": len(runs),
            "label": "智能过滤 · 降耗截流",
            "dedupe_skipped": dedupe_skipped,
            "irrelevant_skipped": irrelevant_skipped,
            "unchanged_skipped": unchanged_skipped,
            "direct_rules": direct_rules,
            "extracted_facts": extracted_facts,
        },
        "supervisor": {"visits": visits["supervisor"], "runs": trace_runs, "label": "主控 Agent"},
        "retriever": {"visits": visits["query_db"], "runs": trace_runs, "label": "检索 Agent"},
        "reviewer": {"visits": visits["review_agent"], "runs": trace_runs, "label": "审核 Agent"},
        "human": {"visits": pending_conflicts + pending_publish, "runs": 0,
                  "pending_conflicts": pending_conflicts, "pending_publish": pending_publish,
                  "label": "人工裁决与发布"},
        "trace_runs": trace_runs,
        "finalize_visits": visits["finalize"],
    }


def _ai_usage(db) -> dict:
    usage = {"month": None, "calls": 0, "prompt_tokens": 0, "completion_tokens": 0,
             "estimated_cost_cny": 0.0, "monthly_limit_cny": None, "utilization_percent": None}
    try:
        row = db.execute(
            "SELECT month, COUNT(*) AS calls, COALESCE(SUM(charged), 0) AS cost_micros,"
            " COALESCE(SUM(input_tokens), 0) AS prompt_tokens,"
            " COALESCE(SUM(output_tokens), 0) AS completion_tokens"
            " FROM ai_usage GROUP BY month ORDER BY month DESC LIMIT 1").fetchone()
    except Exception:  # noqa: BLE001
        return usage
    if not row:
        return usage
    usage.update({
        "month": row["month"], "calls": int(row["calls"]),
        "prompt_tokens": int(row["prompt_tokens"] or 0),
        "completion_tokens": int(row["completion_tokens"] or 0),
        "estimated_cost_cny": round(float(row["cost_micros"] or 0) / 1_000_000, 4),
    })
    try:
        settings = db.execute("SELECT limit_micros FROM ai_settings WHERE singleton = 1").fetchone()
        if settings and settings["limit_micros"]:
            limit = float(settings["limit_micros"]) / 1_000_000
            usage["monthly_limit_cny"] = round(limit, 2)
            usage["utilization_percent"] = round(usage["estimated_cost_cny"] / limit * 100, 1) if limit else None
    except Exception:  # noqa: BLE001
        pass
    return usage


def _benchmark_path() -> Path:
    configured = (os.environ.get("PANDA_AB_BENCHMARK_PATH") or "").strip()
    if configured:
        return Path(configured)
    return ROOT / "backend" / "data" / "ab_benchmark_latest.json"


def _number(payload: dict, name: str) -> float | None:
    value = payload.get(name)
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    return None


def _percent(base: float | None, optimized: float | None) -> float | None:
    if base and optimized is not None:
        return round((base - optimized) / base * 100, 1)
    return None


def _ab_benchmark() -> dict:
    pending = {"status": "pending_benchmark", "comparison": None, "source": None,
               "note": "尚未产生可核验的 A/B 基准文件，系统不会虚构节省比例。"}
    path = _benchmark_path()
    if not path.is_file():
        return pending
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return pending
    if not isinstance(raw, dict) or raw.get("status") == "pending_benchmark":
        return pending
    baseline = raw.get("baseline") if isinstance(raw.get("baseline"), dict) else {}
    optimized = raw.get("optimized") if isinstance(raw.get("optimized"), dict) else {}
    base_tokens = _number(raw, "tokens_baseline")
    if base_tokens is None:
        base_tokens = _number(raw, "baseline_tokens") or _number(baseline, "tokens")
    opt_tokens = _number(raw, "tokens_hybrid")
    if opt_tokens is None:
        opt_tokens = _number(raw, "optimized_tokens") or _number(optimized, "tokens")
    base_cost = _number(raw, "cost_cny_baseline")
    if base_cost is None:
        base_cost = _number(raw, "baseline_cost_cny") or _number(baseline, "cost_cny")
    opt_cost = _number(raw, "cost_cny_hybrid")
    if opt_cost is None:
        opt_cost = _number(raw, "optimized_cost_cny") or _number(optimized, "cost_cny")
    base_calls = _number(raw, "llm_calls_baseline")
    opt_calls = _number(raw, "llm_calls_hybrid")
    if base_tokens is None and base_cost is None:
        return pending
    token_saving = _percent(base_tokens, opt_tokens)
    if token_saving is None:
        token_saving = _number(raw, "token_reduction_pct")
    cost_saving = _percent(base_cost, opt_cost)
    if cost_saving is None:
        cost_saving = _number(raw, "cost_reduction_pct")
    call_saving = _percent(base_calls, opt_calls)
    if call_saving is None:
        call_saving = _number(raw, "call_reduction_pct")
    return {
        "status": "ready",
        "source": path.name,
        "comparison": {
            "baseline_tokens": base_tokens, "optimized_tokens": opt_tokens,
            "token_savings_percent": token_saving,
            "baseline_cost_cny": base_cost, "optimized_cost_cny": opt_cost,
            "cost_savings_percent": cost_saving,
            "baseline_calls": base_calls, "optimized_calls": opt_calls,
            "call_savings_percent": call_saving,
            "latency_ms_baseline": _number(raw, "latency_ms_baseline"),
            "latency_ms_hybrid": _number(raw, "latency_ms_hybrid"),
            "measured_at": raw.get("measured_at"),
            "sample_size": _number(raw, "cohort_size") or raw.get("sample_size"),
            "model": raw.get("model"),
            "quality_notes": raw.get("quality_notes"),
        },
        "note": "以上数字读取自本地基准文件，未做推测补全。",
    }


def _source_authority(db) -> dict:
    watched = {"A_official": 0, "B_media": 0, "C_community": 0}
    officials: list[dict] = []
    try:
        for row in db.execute("SELECT data FROM watched_sites"):
            try:
                site = json.loads(row["data"])
            except (TypeError, ValueError):
                continue
            tier = site.get("trust_tier")
            if tier in watched:
                watched[tier] += 1
            if tier == "A_official" and site.get("crawl_enabled", True):
                officials.append({"name": site.get("name"), "domain": site.get("domain"),
                                  "priority": site.get("priority")})
    except Exception:  # noqa: BLE001
        pass
    officials.sort(key=lambda item: -(item.get("priority") or 0))
    facts = {"A_verified": 0, "B_inferred": 0, "C_unverified": 0}
    for fact in _rows(db, "research_facts"):
        if fact.get("status") == "archived":
            continue
        tier = fact.get("evidence_tier")
        if tier in facts:
            facts[tier] += 1
    return {
        "watched": watched,
        "watched_total": sum(watched.values()),
        "facts": facts,
        "facts_total": sum(facts.values()),
        "officials": officials,
    }


def _publish_loop(db) -> dict:
    counts = {"pending": 0, "approved": 0, "rejected": 0, "archived": 0}
    recent: list[dict] = []
    for item in _rows(db, "publish_queue"):
        status = item.get("status")
        if status in counts:
            counts[status] += 1
        if status == "pending":
            recent.append({"panda_name": item.get("panda_name"), "category": item.get("category"),
                           "source_name": item.get("source_name"), "created_at": item.get("created_at")})
    recent.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return {"counts": counts, "total": sum(counts.values()), "recent": recent[:5]}


@router.get("/research/operations-summary")
def operations_summary(request: Request) -> dict:
    store = request.app.state.store
    with store.connect() as db:
        runs = _run_rows(db)
        total_pandas = _count(db, "research_pandas")
        pending_conflicts = _count(db, "research_conflicts", "json_extract(data, '$.status') = 'pending'")
        pending_publish = _count(db, "publish_queue", "json_extract(data, '$.status') = 'pending'")
        latest = runs[0] if runs else None
        latest_summary = None
        if latest:
            counts = latest.get("counts") or {}
            latest_summary = {
                "id": latest.get("id"), "mode": latest.get("mode"),
                "status": latest.get("status"),
                "status_label": STATUS_LABELS.get(latest.get("status"), "其他状态"),
                "created_at": latest.get("created_at"), "finished_at": latest.get("finished_at"),
                "duration_seconds": _duration_seconds(latest),
                "model_tokens": latest.get("model_tokens"),
                "termination_reason": latest.get("termination_reason"),
                "stop_reason_label": STOP_LABELS.get(latest.get("termination_reason"), "正常完成"),
                "counts": counts,
            }
        summary = {
            "generated_at": _stamp(),
            "read_only": True,
            "kpis": {
                "total_pandas": total_pandas,
                "panda_versions": _count(db, "research_panda_versions"),
                "verified_pages": _count(db, "research_pages"),
                "facts": _count(db, "research_facts", "json_extract(data, '$.status') IS NULL"),
                "runs": len(runs),
                "completed_runs": sum(1 for run in runs if run.get("status") == "completed"),
                "ai_calls": _count(db, "ai_usage"),
                "pending_conflicts": pending_conflicts,
                "pending_publish": pending_publish,
            },
            "latest_run": latest_summary,
            "node_stats": _node_stats(runs, pending_conflicts, pending_publish),
            "ai_usage": _ai_usage(db),
            "source_authority": _source_authority(db),
            "publish_loop": _publish_loop(db),
            "ab_benchmark": _ab_benchmark(),
            "experience_summary": _experience_summary(db),
        }
    return summary
