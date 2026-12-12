"""Explicit publication history for the legacy miniprogram's public fields."""

import json
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import UTC, date, datetime
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field

from .research_triage import publication_fields, sex
from .store import Store, StoreError


FIELDS = {"birth": ("birth_date", "birthday"), "gender": ("gender", "gender")}
PublicField = Literal["birthday", "gender"]


class PublishInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    approval_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")
    expected_publication_id: int | None = Field(ge=1)


class RollbackInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_publication_id: int = Field(ge=1)
    restore_publication_id: int | None = Field(default=None, ge=1)


def display_value(field: str, value: str | None) -> str | None:
    if field == "gender":
        return {"雌性": "0", "雄性": "1"}.get(sex(value)) if isinstance(value, str) else None
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return None
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        return None


def read_json(db, sql, params):
    row = db.execute(sql, params).fetchone()
    return json.loads(row[0]) if row else {}


def approved_change(db, approval_id):
    item = read_json(db, "SELECT data FROM publish_queue WHERE id=?", (approval_id,))
    now = datetime.now(UTC)
    if (item.get("status") != "approved" or item.get("business_applied") is not True or not item.get("reviewed_by")
            or item.get("revoked_at") or item.get("withdrawn_at") or item.get("revoked") or item.get("withdrawn")):
        raise StoreError(409, "miniprogram_approval_required")
    try:
        reviewed = datetime.fromisoformat(item["reviewed_at"])
        expires = datetime.fromisoformat(item["expires_at"]) if item.get("expires_at") else None
        valid_from = datetime.fromisoformat(item["valid_from"]) if item.get("valid_from") else None
        if valid_from and len(item["valid_from"]) == 10:
            valid_from = valid_from.replace(tzinfo=UTC)
        if reviewed > now or (expires and expires <= now) or (valid_from and valid_from > now):
            raise ValueError
    except (KeyError, ValueError, TypeError):
        raise StoreError(409, "miniprogram_approval_date_invalid") from None

    if item.get("category") not in FIELDS:
        raise StoreError(422, "miniprogram_field_not_public")
    key, field = FIELDS[item["category"]]
    panda_id, number = item.get("panda_id"), item.get("business_version")
    if not panda_id or type(number) is not int or number < 2:
        raise StoreError(409, "miniprogram_version_unverified")
    version = read_json(db, "SELECT data FROM research_panda_versions WHERE id=? AND version=?", (panda_id, number))
    previous = read_json(db, "SELECT data FROM research_panda_versions WHERE id=? AND version=?", (panda_id, number - 1))
    current = read_json(db, "SELECT data FROM research_pandas WHERE id=?", (panda_id,))
    state, before = version.get("structured_snapshot", {}), previous.get("structured_snapshot", {})
    legacy = state.get("legacy_panda_id")
    if (not isinstance(legacy, str) or not re.fullmatch(r"[1-9]\d*", legacy)
            or version.get("version") != number or previous.get("version") != number - 1
            or version.get("panda_id") != panda_id or previous.get("panda_id") != panda_id
            or version.get("base_version") != number - 1 or version.get("trigger_run_id") != item.get("run_id")
            or not item.get("run_id") or version.get("action") not in {"auto_applied", "conflict_resolved", "manual_edit"}
            or key not in version.get("changed_fields", []) or item.get("before_summary") != (previous.get("summary") or "暂无记录")
            or before.get("legacy_panda_id") != legacy or current.get("legacy_panda_id") != legacy
            or type(current.get("version")) is not int or current["version"] < number):
        raise StoreError(409, "miniprogram_version_unverified")
    related = db.execute("SELECT COUNT(*) FROM research_pandas WHERE CAST(json_extract(data, '$.legacy_panda_id') AS TEXT)=?", (legacy,)).fetchone()[0]
    if related != 1:
        raise StoreError(409, "miniprogram_legacy_id_ambiguous")
    newer = db.execute("SELECT data FROM research_panda_versions WHERE id=? AND version>? ORDER BY version", (panda_id, number))
    tip = number
    for row in newer:
        successor = json.loads(row[0])
        tip += 1
        if (successor.get("version") != tip or successor.get("base_version") != tip - 1
                or successor.get("action") == "rollback" or successor.get("rolled_back_from_version") is not None
                or successor.get("structured_snapshot", {}).get("legacy_panda_id") != legacy):
            raise StoreError(409, "miniprogram_version_superseded")
    if tip != current["version"]:
        raise StoreError(409, "miniprogram_version_unverified")

    conflict = db.execute("""
        SELECT 1 FROM research_conflicts WHERE json_extract(data, '$.status')='pending'
        AND json_extract(data, '$.panda_id')=? AND json_extract(data, '$.category') IN (?, 'identity') LIMIT 1
    """, (panda_id, item["category"])).fetchone()
    if conflict:
        raise StoreError(409, "miniprogram_conflict_unresolved")

    source_date = item.get("published_at") or item.get("published_on")
    if (item.get("evidence_tier") not in {"A_verified", "B_inferred"}
            or not all(isinstance(item.get(k), str) and item[k].strip() for k in ("source_url", "source_name", "verbatim_quote"))
            or state.get("last_source_url") != item["source_url"]
            or not any(all(ref.get(k) == item[k] for k in ("source_url", "source_name", "verbatim_quote"))
                       and ref.get("published_at") == source_date for ref in version.get("evidence_refs", []))):
        raise StoreError(409, "miniprogram_evidence_unverified")
    try:
        source = urlsplit(item["source_url"])
        if (source.scheme not in {"http", "https"} or not source.hostname or source.username or source.password
                or datetime.fromisoformat(version["created_at"]) > reviewed):
            raise ValueError
    except (KeyError, ValueError, TypeError):
        raise StoreError(409, "miniprogram_evidence_unverified") from None
    value = display_value(field, state.get(key))
    old = display_value(field, before.get(key))
    if (value is None or key not in before or (old is None and before[key] is not None)
            or value != display_value(field, publication_fields(item).get(key))):
        raise StoreError(409, "miniprogram_field_unverified")
    return legacy, field, old if old is not None or field == "birthday" else "3", value, number


class Publications:
    def __init__(self, workbench: Store):
        self.workbench = workbench
        db = workbench.path
        self.path = db.with_name(db.name + ".miniprogram-publications.sqlite3")

    @contextmanager
    def write(self):
        with closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN IMMEDIATE")
            db.execute("""
                CREATE TABLE IF NOT EXISTS publication_events (
                    id INTEGER PRIMARY KEY, legacy_id TEXT NOT NULL, field TEXT NOT NULL,
                    action TEXT NOT NULL CHECK (action IN ('publish', 'withdraw', 'restore')),
                    value TEXT, approval_id TEXT, source_version INTEGER, restores_id INTEGER,
                    actor TEXT NOT NULL, created_at TEXT NOT NULL
                )
            """)
            yield db

    def public_values(self) -> dict:
        state = self.latest_state()
        result = {}
        for legacy, fields in state.items():
            for field, event in fields.items():
                if event["value"] is not None:
                    result.setdefault(legacy, {})[field] = event["value"]
        return result

    def latest_state(self) -> dict:
        if not self.path.is_file():
            return {}
        with closing(sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publication_events'").fetchone():
                return {}
            rows = db.execute("""
                SELECT legacy_id, field, value, action, created_at FROM publication_events WHERE id IN (
                    SELECT MAX(id) FROM publication_events GROUP BY legacy_id, field
                )
            """).fetchall()
        result = {}
        for legacy, field, value, action, created_at in rows:
            valid = (value if field == "gender" and value in {"0", "1"}
                     or field == "birthday" and display_value(field, value) == value else None)
            result.setdefault(legacy, {})[field] = {
                "value": valid, "action": action, "created_at": created_at,
            }
        return result

    @staticmethod
    def latest(db, legacy, field, expected):
        row = db.execute("SELECT * FROM publication_events WHERE legacy_id=? AND field=? ORDER BY id DESC LIMIT 1",
                         (legacy, field)).fetchone()
        if (row["id"] if row else None) != expected:
            raise StoreError(409, "miniprogram_publication_changed")
        return row

    @staticmethod
    def append(db, legacy, field, action, value, actor, *, approval=None, version=None, restores=None):
        cursor = db.execute("""
            INSERT INTO publication_events (legacy_id, field, action, value, approval_id, source_version, restores_id, actor, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (legacy, field, action, value, approval, version, restores, actor, datetime.now(UTC).isoformat()))
        return {"publication_id": cursor.lastrowid, "legacy_id": legacy, "field": field, "action": action}

    def publish(self, data, entries, actor):
        with self.workbench.connect() as workbench:
            legacy, field, old, value, version = approved_change(workbench, data.approval_id)
            entry = entries.get(legacy)
            if entry is None:
                raise StoreError(404, "miniprogram_legacy_entry_not_found")
            with self.write() as db:
                latest = self.latest(db, legacy, field, data.expected_publication_id)
                visible = latest["value"] if latest and latest["value"] is not None else entry.get(field)
                if visible != old or visible == value:
                    raise StoreError(409, "miniprogram_public_baseline_mismatch")
                if db.execute("SELECT 1 FROM publication_events WHERE approval_id=?", (data.approval_id,)).fetchone():
                    raise StoreError(409, "miniprogram_approval_already_published")
                return self.append(db, legacy, field, "publish", value, actor, approval=data.approval_id, version=version)

    def rollback(self, legacy, field, data, actor):
        with self.write() as db:
            latest = self.latest(db, legacy, field, data.expected_publication_id)
            if latest["value"] is None:
                raise StoreError(409, "miniprogram_publication_inactive")
            if data.restore_publication_id is None:
                return self.append(db, legacy, field, "withdraw", None, actor)
            previous = db.execute("""
                SELECT * FROM publication_events WHERE id=? AND id<? AND legacy_id=? AND field=? AND action='publish'
            """, (data.restore_publication_id, latest["id"], legacy, field)).fetchone()
            if not previous:
                raise StoreError(404, "miniprogram_restorable_publication_not_found")
            return self.append(db, legacy, field, "restore", previous["value"], actor, restores=previous["id"])
