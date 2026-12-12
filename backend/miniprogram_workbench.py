"""Read-only bridge from reviewed workbench updates to the legacy miniprogram."""

import json
from collections import Counter
from datetime import UTC, date, datetime

from .miniprogram_publications import display_value


def time_key(value):
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return datetime.min.replace(tzinfo=UTC)
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed


def _first(*values):
    return next((value.strip() for value in values if isinstance(value, str) and value.strip()), None)


def _birthday(value):
    if not isinstance(value, str) or len(value) != 10:
        return None
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        return None


def approved_updates(store) -> dict:
    with store.connect() as db:
        legacy_ids = dict(db.execute(
            "SELECT id, json_extract(data, '$.legacy_panda_id') FROM research_pandas"
        ))
        queue = [json.loads(row[0]) for row in db.execute(
            "SELECT data FROM publish_queue WHERE json_extract(data, '$.status') = 'approved'"
        )]
    legacy_count = Counter(legacy_ids.values())
    updates = {}
    field_times = {}
    for item in queue:
        if (item.get("business_applied") is not True
                or not item.get("reviewed_by") or item.get("revoked_at") or item.get("withdrawn_at")
                or item.get("revoked") or item.get("withdrawn")):
            continue
        legacy = legacy_ids.get(item.get("panda_id"))
        if not legacy or legacy_count[legacy] != 1:
            continue
        moment = item.get("reviewed_at") or item.get("created_at")
        update = updates.setdefault(legacy, {
            "biography": [], "area_name": None, "birthday": None, "gender": None, "updated_at": moment,
        })
        if time_key(moment) > time_key(update.get("updated_at")):
            update["updated_at"] = moment
        fields = item.get("structured_fields") or {}
        values = {
            "area_name": _first(fields.get("current_location"), fields.get("location_zh"), fields.get("location")),
            "birthday": _birthday(_first(fields.get("birth_date"), fields.get("birthday"))),
            "gender": display_value("gender", _first(fields.get("gender"))),
        }
        for key, value in values.items():
            if value and time_key(moment) >= time_key(field_times.get((legacy, key))):
                update[key] = value
                field_times[(legacy, key)] = moment
        if item.get("category") == "event":
            statement = _first(item.get("after_summary"))
            source = _first(item.get("source_name"))
            if statement:
                update["biography"].append((moment, statement, source))
    for update in updates.values():
        update["biography"].sort(key=lambda entry: time_key(entry[0]))
    return updates


def apply_update(entry: dict, update: dict | None, event_fields: set[str]) -> dict:
    visible = dict(entry)
    if update:
        biography = entry.get("biography") if isinstance(entry.get("biography"), str) else ""
        shown = biography
        for _, statement, source in update.get("biography", []):
            marker = f"【最新核验更新】{statement}（来源：{source or '工作台审核'}）"
            if marker in shown:
                continue
            shown = f"{shown}\n\n{marker}" if shown else marker
        if shown != biography:
            visible["biography"] = shown
        if update.get("area_name"):
            visible["areaName"] = update["area_name"]
        if "birthday" not in event_fields and update.get("birthday"):
            visible["birthday"] = update["birthday"]
        if "gender" not in event_fields and update.get("gender"):
            visible["gender"] = update["gender"]
    return visible


def update_times(approved: dict, publications: dict) -> dict:
    times = {}
    for legacy, update in approved.items():
        overridden = publications.get(legacy, {})
        effective = (update.get("biography") or update.get("area_name")
                     or (update.get("birthday") and "birthday" not in overridden)
                     or (update.get("gender") and "gender" not in overridden))
        if not effective:
            continue
        moment = time_key(update.get("updated_at"))
        if moment > times.get(legacy, datetime.min.replace(tzinfo=UTC)):
            times[legacy] = moment
    for legacy, fields in publications.items():
        for event in fields.values():
            if event.get("value") is None:
                continue
            moment = time_key(event.get("created_at"))
            if moment > times.get(legacy, datetime.min.replace(tzinfo=UTC)):
                times[legacy] = moment
    return times
