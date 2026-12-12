"""Deterministic institutional database health scan (TASK: V3 admin & operations).

The scan is intentionally rule-based: no model calls, no external services and
therefore a fixed `ai_cost_cny` of 0.0. Every number is computed from the local
`research_pandas` table so the result can be reproduced by hand.
"""

import json
from datetime import date, datetime, timezone
from time import perf_counter

from fastapi import APIRouter, Request

router = APIRouter(prefix="/api/v1")

DEATH_KEYWORDS = ("去世", "死亡", "离世", "逝世", "病逝")
PREVIEW_LIMIT = 10
EARLIEST_PLAUSIBLE_BIRTH = date(1900, 1, 1)


def _stamp() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _text(value) -> str:
    return "" if value is None else str(value).strip()


def _parse_date(value) -> date | None:
    raw = _text(value)
    if not raw:
        return None
    try:
        return date.fromisoformat(raw[:10])
    except ValueError:
        return None


def _summary_preview(summary: str) -> str:
    normalized = " ".join(summary.split())
    if len(normalized) > 55:
        return normalized[:55] + "…"
    return normalized


def _member(data: dict) -> dict:
    summary = _text(data.get("summary"))
    return {
        "id": data.get("id"),
        "studbook_id": data.get("studbook_id"),
        "legacy_panda_id": data.get("legacy_panda_id"),
        "name": data.get("name"),
        "gender": data.get("gender"),
        "birth_date": data.get("birth_date"),
        "die_time": data.get("die_time"),
        "current_location": data.get("current_location"),
        "birth_place": data.get("birth_place"),
        "version": data.get("version", 1),
        "summary_length": len(summary),
        "summary_preview": _summary_preview(summary),
    }


def _excerpt(summary: str, keyword: str) -> str:
    index = summary.find(keyword)
    if index < 0:
        return summary[:60]
    start = max(0, index - 24)
    end = min(len(summary), index + len(keyword) + 36)
    text = summary[start:end].strip()
    return ("…" if start else "") + text + ("…" if end < len(summary) else "")


def scan_pandas(rows: list[dict]) -> dict:
    records = [row for row in rows if isinstance(row, dict)]
    legacy_ids = {row.get("legacy_panda_id") for row in records if row.get("legacy_panda_id") is not None}
    groups: dict[str, list[dict]] = {}
    for record in records:
        studbook = _text(record.get("studbook_id"))
        if not studbook:
            continue
        groups.setdefault(studbook, []).append(_member(record))

    duplicate_groups = [
        {"studbook_id": studbook, "count": len(members), "members": members}
        for studbook, members in groups.items() if len(members) > 1
    ]
    duplicate_groups.sort(key=lambda group: (
        -group["count"], int(group["studbook_id"]) if group["studbook_id"].isdigit() else 10**9,
        group["studbook_id"],
    ))

    dangling: list[dict] = []
    missing_location = 0
    deceased = 0
    death_mismatches: list[dict] = []
    birth_anomalies: list[dict] = []
    today = datetime.now(timezone.utc).date()

    for record in records:
        name, studbook = record.get("name"), record.get("studbook_id")
        if not _text(record.get("current_location")):
            missing_location += 1

        for label, key in (("father", "father_legacy_id"), ("mother", "mother_legacy_id")):
            parent_id = record.get(key)
            if parent_id is not None and parent_id not in legacy_ids:
                dangling.append({
                    "id": record.get("id"), "name": name, "studbook_id": studbook,
                    "parent_type": label, "parent_legacy_id": str(parent_id),
                })

        die_time = _text(record.get("die_time"))
        if die_time:
            deceased += 1
        else:
            summary = _text(record.get("summary")) or _text(record.get("base_summary"))
            hit = next((keyword for keyword in DEATH_KEYWORDS if keyword in summary), None)
            if hit:
                death_mismatches.append({
                    "id": record.get("id"), "name": name, "studbook_id": studbook,
                    "keyword": hit, "summary_excerpt": _excerpt(summary, hit),
                })

        birth_raw = record.get("birth_date")
        birth = _parse_date(birth_raw)
        death = _parse_date(die_time)
        anomaly = None
        detail = ""
        if _text(birth_raw) and birth is None:
            anomaly, detail = "malformed_birth_date", f"无法识别出生日期「{_text(birth_raw)}」"
        elif birth and birth > today:
            anomaly, detail = "birth_in_future", f"出生日期 {birth.isoformat()} 晚于今天"
        elif birth and birth < EARLIEST_PLAUSIBLE_BIRTH:
            anomaly, detail = "birth_too_early", f"出生日期 {birth.isoformat()} 早于可信下限"
        elif birth and death and death < birth:
            anomaly, detail = "death_before_birth", f"去世日期 {death.isoformat()} 早于出生日期 {birth.isoformat()}"
        if anomaly:
            birth_anomalies.append({
                "id": record.get("id"), "name": name, "studbook_id": studbook,
                "birth_date": birth_raw, "die_time": die_time or None,
                "anomaly": anomaly, "detail": detail,
            })

    return {
        "total_pandas": len(records),
        "duplicate_studbook_groups": duplicate_groups,
        "duplicate_studbook_group_count": len(duplicate_groups),
        "duplicate_studbook_row_count": sum(group["count"] for group in duplicate_groups),
        "dangling_parent_links": dangling,
        "dangling_parent_count": len(dangling),
        "missing_location_count": missing_location,
        "deceased_count": deceased,
        "alive_count": len(records) - deceased,
        "death_text_mismatches": {
            "total": len(death_mismatches),
            "preview": death_mismatches[:PREVIEW_LIMIT],
        },
        "birth_date_anomalies": {
            "total": len(birth_anomalies),
            "items": birth_anomalies,
        },
    }


def _load_pandas(store) -> tuple[bool, list[dict]]:
    try:
        with store.connect() as db:
            table = db.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'research_pandas'"
            ).fetchone()
            if not table:
                return False, []
            rows = []
            for row in db.execute("SELECT data FROM research_pandas"):
                try:
                    rows.append(json.loads(row["data"]))
                except (TypeError, ValueError):
                    continue
            return True, rows
    except Exception:  # noqa: BLE001 - a broken local DB must not break the workbench
        return False, []


@router.get("/research/db-health")
def db_health(request: Request) -> dict:
    started = perf_counter()
    available, rows = _load_pandas(request.app.state.store)
    report = scan_pandas(rows) if available else {
        "total_pandas": 0, "duplicate_studbook_groups": [], "duplicate_studbook_group_count": 0,
        "duplicate_studbook_row_count": 0, "dangling_parent_links": [], "dangling_parent_count": 0,
        "missing_location_count": 0, "deceased_count": 0, "alive_count": 0,
        "death_text_mismatches": {"total": 0, "preview": []},
        "birth_date_anomalies": {"total": 0, "items": []},
    }
    report.update({
        "available": available,
        "generated_at": _stamp(),
        "scan_ms": round((perf_counter() - started) * 1000, 2),
        "ai_cost_cny": 0.0,
        "scan_mode": "deterministic_rules",
    })
    return report
