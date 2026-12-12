"""Persistent research experience store (TASK T04-BE).

Human-confirmed review experiences are persisted in SQLite and recalled *on
demand* by the retrieval/review agents. Everything here is additive: the tables
are created idempotently so older demo snapshots keep working, and the recall
helpers are plain functions so the Wave-2 agent graph can hook them in without
touching this module.
"""

import json
import re
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from .store import StoreError

router = APIRouter(prefix="/api/v1/research/experiences", tags=["research-experiences"])

EXPERIENCE_SCOPES = (
    "身份核验 · 审核 Agent",
    "检索策略 · 检索 Agent",
    "事实核验 · 审核 Agent",
    "来源可信度 · 全局策略",
)
EXPERIENCE_STATUSES = ("pending", "confirmed", "revoked")
RECALL_ACTORS = ("retrieval_agent", "review_agent", "supervisor", "copilot")

SCHEMA = """
CREATE TABLE IF NOT EXISTS research_experiences (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    scope TEXT NOT NULL,
    title TEXT NOT NULL,
    rule TEXT NOT NULL,
    keywords_json TEXT NOT NULL DEFAULT '[]',
    source_label TEXT NOT NULL,
    source_conflict_id TEXT,
    source_panda_name TEXT,
    source_studbook_id TEXT,
    action_type TEXT,
    reviewer TEXT,
    recall_count INTEGER NOT NULL DEFAULT 0,
    last_recalled_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS research_experience_recalls (
    id TEXT PRIMARY KEY,
    experience_id TEXT NOT NULL,
    run_id TEXT,
    case_id TEXT,
    actor TEXT NOT NULL,
    matched_reason TEXT,
    query_context TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS research_experience_recalls_by_experience
    ON research_experience_recalls(experience_id, created_at);
"""

CATEGORY_LABELS = {
    "location": "现居地",
    "gender": "性别",
    "birth": "出生日期",
    "identity": "身份",
    "kinship": "亲属关系",
    "event": "事件",
    "other": "事实",
}
CATEGORY_TAGS = {
    "location": ("现居", "所在地", "成都", "location"),
    "gender": ("性别", "雌性", "雄性", "gender"),
    "birth": ("出生", "出生日期", "birth"),
    "identity": ("身份", "同名", "谱系号", "identity", "studbook"),
    "kinship": ("亲属", "父亲", "母亲", "kinship"),
    "event": ("事件", "迁移", "去世", "event"),
    "other": (),
}
CONFLICT_TAGS = {
    "identity_mismatch": ("同名", "身份", "歧义", "identity"),
    "multi_source_competing": ("多来源", "来源", "竞合", "source"),
    "baseline_conflict": ("底库", "冲突", "不一致", "baseline"),
    "redline_mandatory_review": ("红线", "敏感", "人工复核", "redline"),
}
SCOPE_TAGS = {
    "身份核验 · 审核 Agent": {"identity", "身份", "同名", "核验"},
    "检索策略 · 检索 Agent": {"retrieval", "检索", "搜索", "query", "策略"},
    "事实核验 · 审核 Agent": {"fact", "事实", "核验", "字段"},
    "来源可信度 · 全局策略": {"source", "来源", "可信度", "全局"},
}
TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9_\-]+|[\u4e00-\u9fff]+")
MIN_RECALL_SCORE = 1.5


def _stamp() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _connect(db_path):
    db = sqlite3.connect(str(db_path), timeout=5)
    db.row_factory = sqlite3.Row
    return db


def init_experience_tables(db_path) -> None:
    db = _connect(db_path)
    try:
        db.executescript(SCHEMA)
        db.commit()
    finally:
        db.close()


def _tokens(text: str) -> set[str]:
    result: set[str] = set()
    for match in TOKEN_RE.finditer((text or "").lower()):
        word = match.group(0)
        if word.isascii():
            if len(word) >= 2:
                result.add(word)
            continue
        result.add(word)
        for index in range(len(word) - 1):
            result.add(word[index:index + 2])
    return result


def extract_keywords(*texts: str, limit: int = 16) -> list[str]:
    """Normalize free text into light-weight bilingual keywords (deterministic)."""
    seen: set[str] = set()
    keywords: list[str] = []
    for text in texts:
        for match in TOKEN_RE.finditer(text or ""):
            word = match.group(0).lower()
            if word.isascii():
                candidates = [word] if len(word) >= 2 else []
            elif len(word) <= 4:
                candidates = [word]
            else:
                candidates = [word[index:index + 2] for index in range(len(word) - 1)]
            for candidate in candidates:
                if len(candidate) < 2 or candidate in seen:
                    continue
                seen.add(candidate)
                keywords.append(candidate)
                if len(keywords) >= limit:
                    return keywords
    return keywords


def normalize_keywords(values) -> list[str]:
    normalized: list[str] = []
    seen: set[str] = set()
    for value in values or []:
        text = str(value or "").strip().lower()
        if not text or text in seen:
            continue
        seen.add(text)
        normalized.append(text)
    return normalized


def _keywords_of(row) -> list[str]:
    try:
        parsed = json.loads(row["keywords_json"] or "[]")
    except (TypeError, ValueError):
        return []
    return [str(item) for item in parsed if str(item).strip()] if isinstance(parsed, list) else []


def serialize_experience(row) -> dict:
    return {
        "id": row["id"],
        "version": int(row["version"]),
        "status": row["status"],
        "scope": row["scope"],
        "title": row["title"],
        "rule": row["rule"],
        "keywords": _keywords_of(row),
        "source_label": row["source_label"],
        "source_conflict_id": row["source_conflict_id"],
        "source_panda_name": row["source_panda_name"],
        "source_studbook_id": row["source_studbook_id"],
        "action_type": row["action_type"],
        "reviewer": row["reviewer"],
        "recall_count": int(row["recall_count"] or 0),
        "last_recalled_at": row["last_recalled_at"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def list_experiences(db_path, *, status: str | None = None, scope: str | None = None) -> list[dict]:
    clauses, params = [], []
    if status:
        clauses.append("status = ?")
        params.append(status)
    if scope:
        clauses.append("scope = ?")
        params.append(scope)
    sql = "SELECT * FROM research_experiences" + (f" WHERE {' AND '.join(clauses)}" if clauses else "")
    sql += " ORDER BY updated_at DESC, created_at DESC"
    db = _connect(db_path)
    try:
        return [serialize_experience(row) for row in db.execute(sql, params)]
    finally:
        db.close()


def get_experience(db_path, experience_id: str) -> dict | None:
    db = _connect(db_path)
    try:
        row = db.execute("SELECT * FROM research_experiences WHERE id = ?", (experience_id,)).fetchone()
        return serialize_experience(row) if row else None
    finally:
        db.close()


def create_experience(
    db_path, *, title: str, rule: str, scope: str, keywords=None, source_label: str = "人工审核确认",
    source_conflict_id: str | None = None, source_panda_name: str | None = None,
    source_studbook_id: str | None = None, action_type: str | None = None,
    reviewer: str | None = None, status: str = "confirmed",
) -> dict:
    if scope not in EXPERIENCE_SCOPES:
        raise StoreError(422, "experience_invalid_scope")
    if status not in EXPERIENCE_STATUSES:
        raise StoreError(422, "experience_invalid_status")
    clean_title = (title or "").strip()
    clean_rule = (rule or "").strip()
    if not clean_title or not clean_rule:
        raise StoreError(422, "experience_title_and_rule_required")
    normalized = normalize_keywords(keywords) or extract_keywords(clean_title, clean_rule)
    now = _stamp()
    experience_id = f"exp_{uuid.uuid4().hex}"
    db = _connect(db_path)
    try:
        db.execute(
            "INSERT INTO research_experiences (id, version, status, scope, title, rule, keywords_json,"
            " source_label, source_conflict_id, source_panda_name, source_studbook_id, action_type,"
            " reviewer, recall_count, last_recalled_at, created_at, updated_at)"
            " VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)",
            (experience_id, status, scope, clean_title, clean_rule,
             json.dumps(normalized, ensure_ascii=False), source_label or "人工审核确认",
             source_conflict_id, source_panda_name, source_studbook_id, action_type,
             reviewer, now, now),
        )
        db.commit()
        row = db.execute("SELECT * FROM research_experiences WHERE id = ?", (experience_id,)).fetchone()
        return serialize_experience(row)
    finally:
        db.close()


def update_experience(db_path, experience_id: str, *, expected_version: int, **fields) -> dict:
    updatable = {key: value for key, value in fields.items() if value is not None}
    allowed = {"title", "rule", "scope", "status", "keywords", "source_label", "action_type", "reviewer"}
    unknown = set(updatable) - allowed
    if unknown:
        raise StoreError(422, f"experience_unknown_fields:{','.join(sorted(unknown))}")
    if not updatable:
        raise StoreError(422, "experience_no_fields")
    if "scope" in updatable and updatable["scope"] not in EXPERIENCE_SCOPES:
        raise StoreError(422, "experience_invalid_scope")
    if "status" in updatable and updatable["status"] not in EXPERIENCE_STATUSES:
        raise StoreError(422, "experience_invalid_status")
    for key in ("title", "rule"):
        if key in updatable:
            updatable[key] = str(updatable[key]).strip()
            if not updatable[key]:
                raise StoreError(422, "experience_title_and_rule_required")
    if "keywords" in updatable:
        updatable["keywords_json"] = json.dumps(normalize_keywords(updatable.pop("keywords")), ensure_ascii=False)
    db = _connect(db_path)
    try:
        row = db.execute("SELECT * FROM research_experiences WHERE id = ?", (experience_id,)).fetchone()
        if row is None:
            raise StoreError(404, "experience_not_found")
        if int(row["version"]) != int(expected_version):
            raise StoreError(409, "experience_version_conflict")
        assignments = ", ".join(f"{key} = ?" for key in updatable)
        params = [*updatable.values(), _stamp(), int(expected_version) + 1, experience_id]
        db.execute(
            f"UPDATE research_experiences SET {assignments}, updated_at = ?, version = ? WHERE id = ?",
            params,
        )
        db.commit()
        return serialize_experience(db.execute(
            "SELECT * FROM research_experiences WHERE id = ?", (experience_id,)).fetchone())
    finally:
        db.close()


def delete_experience(db_path, experience_id: str) -> bool:
    db = _connect(db_path)
    try:
        cursor = db.execute("DELETE FROM research_experiences WHERE id = ?", (experience_id,))
        db.execute("DELETE FROM research_experience_recalls WHERE experience_id = ?", (experience_id,))
        db.commit()
        return cursor.rowcount > 0
    finally:
        db.close()


def _scope_matches(rule_scope: str, hint: str | None) -> bool:
    text = (hint or "").strip()
    if not text:
        return False
    if text == rule_scope:
        return True
    tags = SCOPE_TAGS.get(rule_scope, set())
    return bool(_tokens(text) & tags) or any(tag and (tag in text or text in tag) for tag in tags)


def _category_hits(rule_tokens: set[str], category: str) -> list[str]:
    if not category:
        return []
    tags = CATEGORY_TAGS.get(category, ())
    return [tag for tag in tags if tag.lower() in rule_tokens or rule_tokens & _tokens(tag)]


def _conflict_hits(rule_tokens: set[str], conflict_type: str) -> list[str]:
    if not conflict_type:
        return []
    tags = CONFLICT_TAGS.get(conflict_type, ())
    return [tag for tag in tags if rule_tokens & _tokens(tag)]


def recall_relevant_experiences(
    db_path, *, panda_name: str = "", studbook_id: str | None = None, category: str = "",
    conflict_type: str = "", query_text: str = "", scope_hint: str | None = None, limit: int = 3,
) -> list[dict]:
    """Rank confirmed experiences against the current case; never return pending/revoked."""
    try:
        db = _connect(db_path)
    except sqlite3.Error:
        return []
    try:
        rows = db.execute(
            "SELECT * FROM research_experiences WHERE status = 'confirmed'").fetchall()
    except sqlite3.Error:
        db.close()
        return []
    else:
        db.close()

    panda_key = (panda_name or "").strip().lower()
    studbook_key = (studbook_id or "").strip()
    query_tokens = _tokens(query_text)
    ranked: list[dict] = []
    for row in rows:
        experience = serialize_experience(row)
        rule_tokens = _tokens(" ".join([
            experience["title"], experience["rule"], " ".join(experience["keywords"]),
            experience["source_label"] or "", experience["source_panda_name"] or "",
        ]))
        score = 0.0
        reasons: list[str] = []
        matched_keywords: list[str] = []

        if _scope_matches(experience["scope"], scope_hint):
            score += 2.5
            reasons.append(f"适用范围命中「{experience['scope']}」")
        if studbook_key and (experience["source_studbook_id"] or "").strip() == studbook_key:
            score += 3.0
            reasons.append(f"谱系号 {studbook_key} 一致")
        if panda_key and (experience["source_panda_name"] or "").strip().lower() == panda_key:
            score += 1.5
            reasons.append(f"个体「{experience['source_panda_name']}」一致")
        category_hits = _category_hits(rule_tokens, category)
        if category_hits:
            score += 1.5
            reasons.append(f"字段线索命中：{'、'.join(category_hits)}")
        conflict_hits = _conflict_hits(rule_tokens, conflict_type)
        if conflict_hits:
            score += 1.5
            reasons.append(f"冲突类型命中：{'、'.join(conflict_hits)}")
        for keyword in experience["keywords"]:
            if keyword and keyword in query_tokens:
                score += 1.0
                matched_keywords.append(keyword)
        if query_tokens:
            overlap = sorted(query_tokens & rule_tokens - set(matched_keywords))
            if overlap:
                score += min(len(overlap) * 0.4, 1.2)
                matched_keywords.extend(overlap[:4])
        if score < MIN_RECALL_SCORE:
            continue
        if matched_keywords:
            deduped = list(dict.fromkeys(matched_keywords))
            reasons.append(f"关键词：{'、'.join(deduped[:5])}")
            matched_keywords = deduped
        if not reasons:
            reasons.append("查询线索与经验内容重叠")
        ranked.append({
            **experience,
            "guidance": experience["rule"],
            "score": round(score, 2),
            "matched_keywords": matched_keywords,
            "matched_reason": "；".join(reasons),
            "advisory_only": True,
        })

    ranked.sort(key=lambda item: item["updated_at"], reverse=True)
    ranked.sort(key=lambda item: (-item["score"], -item["recall_count"]))
    return ranked[:max(0, int(limit))]


def record_experience_recalls(
    db_path, *, experience_ids, run_id: str | None, case_id: str = "",
    actor: str = "retrieval_agent", matched_reason: str = "", query_context: str = "",
) -> int:
    """Persist recall audit rows and atomically bump the per-rule recall counters."""
    target_ids = [str(item) for item in experience_ids or [] if str(item or "").strip()]
    if not target_ids:
        return 0
    if actor not in RECALL_ACTORS:
        actor = "retrieval_agent"
    now = _stamp()
    db = _connect(db_path)
    try:
        inserted = 0
        for experience_id in dict.fromkeys(target_ids):
            rule = db.execute(
                "SELECT status FROM research_experiences WHERE id = ?", (experience_id,)).fetchone()
            if rule is None or rule["status"] != "confirmed":
                continue
            db.execute(
                "INSERT INTO research_experience_recalls (id, experience_id, run_id, case_id, actor,"
                " matched_reason, query_context, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (f"rec_{uuid.uuid4().hex}", experience_id, run_id, case_id or None, actor,
                 matched_reason or None, query_context or None, now),
            )
            db.execute(
                "UPDATE research_experiences SET recall_count = recall_count + 1, last_recalled_at = ?"
                " WHERE id = ?", (now, experience_id),
            )
            inserted += 1
        db.commit()
        return inserted
    finally:
        db.close()


def experience_summary(db) -> dict:
    """Aggregate real telemetry from SQLite; clean zeros when tables are absent."""
    summary = {
        "confirmed_count": 0,
        "pending_count": 0,
        "revoked_count": 0,
        "total_recalls": 0,
        "recent_recalls": [],
    }
    try:
        for row in db.execute("SELECT status, COUNT(*) AS n FROM research_experiences GROUP BY status"):
            key = f"{row['status']}_count"
            if key in summary:
                summary[key] = int(row["n"])
    except Exception:  # noqa: BLE001 - optional table for older snapshots
        pass
    try:
        summary["total_recalls"] = int(db.execute(
            "SELECT COUNT(*) AS n FROM research_experience_recalls").fetchone()["n"])
        summary["recent_recalls"] = [
            {
                "id": row["id"],
                "experience_id": row["experience_id"],
                "experience_title": row["experience_title"],
                "scope": row["scope"],
                "run_id": row["run_id"],
                "case_id": row["case_id"],
                "actor": row["actor"],
                "matched_reason": row["matched_reason"],
                "created_at": row["created_at"],
            }
            for row in db.execute(
                "SELECT r.id, r.experience_id, r.run_id, r.case_id, r.actor, r.matched_reason,"
                " r.created_at, e.title AS experience_title, e.scope AS scope"
                " FROM research_experience_recalls r"
                " LEFT JOIN research_experiences e ON e.id = r.experience_id"
                " ORDER BY r.created_at DESC, r.id DESC LIMIT 5")
        ]
    except Exception:  # noqa: BLE001
        pass
    return summary


def draft_from_conflict_row(conflict: dict) -> dict:
    """Synthesize a structured (unsaved) candidate experience from a real conflict."""
    category = (conflict.get("category") or "").strip()
    conflict_type = (conflict.get("conflict_type") or "").strip()
    panda_name = (conflict.get("panda_name") or "").strip()
    studbook_id = (conflict.get("studbook_id") or "").strip() or None
    field_label = CATEGORY_LABELS.get(category, "事实")
    rationale = (conflict.get("analysis_reason") or "").strip()
    rationale_note = f"本次审核理由：{rationale[:120]}" if rationale else ""

    if conflict_type == "identity_mismatch" or category == "identity":
        title = "区分同名熊猫的身份"
        rule = (
            "遇到同名或身份存疑的熊猫时，先交叉核对谱系号、出生日期与历史所在地，"
            "线索无法闭环就保留原记录并标记待核实，不能仅凭同名合并档案。"
        )
        scope = "身份核验 · 审核 Agent"
        seed_keywords = ["同名", "身份", "谱系号", "出生日期"]
    elif conflict_type == "multi_source_competing":
        title = "多来源冲突时按来源等级对照原文"
        rule = (
            f"多个来源对{field_label}给出不同说法时，先并列核对各方原文与来源等级，"
            "A 类官方来源优先；证据不足时保留原记录并标记待核实。"
        )
        scope = "来源可信度 · 全局策略"
        seed_keywords = ["多来源", "来源可信度", "对照原文", field_label]
    elif conflict_type == "redline_mandatory_review":
        title = "红线标记字段必须人工复核"
        rule = (
            f"命中红线标记的{field_label}候选修订不得自动采纳，必须人工核对原文与底库后再裁决。"
        )
        scope = "事实核验 · 审核 Agent"
        seed_keywords = ["红线", "人工复核", field_label]
    else:
        title = f"处理{field_label}冲突时先核对原文与底库"
        rule = (
            f"处理{field_label}类候选修订时，先并列核对原文证据与底库差异，"
            "再按 A/B 类来源等级决定采纳、保留或标记待核实。"
        )
        scope = "事实核验 · 审核 Agent"
        seed_keywords = ["底库", "对照原文", field_label]

    rule = f"{rule}{rationale_note}" if rationale_note else rule
    keywords = normalize_keywords(
        [*seed_keywords, *([panda_name] if panda_name else []), *([studbook_id] if studbook_id else [])]
        + extract_keywords(title, rule))
    return {
        "persisted": False,
        "status": "pending",
        "scope": scope,
        "title": title,
        "rule": rule,
        "keywords": keywords,
        "source_label": f"本次人工审核记录（{panda_name or '未命名个体'}）",
        "source_conflict_id": conflict.get("id"),
        "source_panda_name": panda_name or None,
        "source_studbook_id": studbook_id,
        "action_type": conflict.get("resolution_action"),
        "conflict_status": conflict.get("status"),
    }


class ExperienceCreateInput(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    rule: str = Field(min_length=1, max_length=4000)
    scope: str
    keywords: list[str] | None = None
    source_label: str | None = None
    conflict_id: str | None = None
    panda_name: str | None = None
    studbook_id: str | None = None
    action_type: str | None = None
    reviewer: str | None = None
    status: Literal["pending", "confirmed", "revoked"] | None = None


class ExperienceUpdateInput(BaseModel):
    expected_version: int
    title: str | None = None
    rule: str | None = None
    scope: str | None = None
    status: Literal["pending", "confirmed", "revoked"] | None = None
    keywords: list[str] | None = None
    source_label: str | None = None
    action_type: str | None = None
    reviewer: str | None = None


def _db_path(request: Request) -> Path:
    return request.app.state.store.path


def _require_writer(request: Request) -> str:
    actor = request.state.actor
    if actor.role not in {"reviewer", "admin"}:
        raise StoreError(403, "experience_write_forbidden")
    return actor.username


@router.get("")
def list_research_experiences(
    request: Request, status: str | None = None, scope: str | None = None,
) -> list[dict]:
    if status and status not in EXPERIENCE_STATUSES:
        raise StoreError(422, "experience_invalid_status")
    return list_experiences(_db_path(request), status=status, scope=scope)


@router.get("/summary")
def get_experience_summary(request: Request) -> dict:
    with request.app.state.store.connect() as db:
        return experience_summary(db)


@router.post("", status_code=201)
def create_research_experience(data: ExperienceCreateInput, request: Request) -> dict:
    reviewer = _require_writer(request)
    return create_experience(
        _db_path(request), title=data.title, rule=data.rule, scope=data.scope,
        keywords=data.keywords, source_label=data.source_label or "人工审核确认",
        source_conflict_id=data.conflict_id, source_panda_name=data.panda_name,
        source_studbook_id=data.studbook_id, action_type=data.action_type,
        reviewer=data.reviewer or reviewer, status=data.status or "confirmed",
    )


@router.post("/draft-from-conflict/{conflict_id}")
def draft_experience_from_conflict(conflict_id: str, request: Request) -> dict:
    _require_writer(request)
    with request.app.state.store.connect() as db:
        row = db.execute("SELECT data FROM research_conflicts WHERE id = ?", (conflict_id,)).fetchone()
    if row is None:
        raise StoreError(404, "research_conflict_not_found")
    try:
        conflict = json.loads(row["data"])
    except (TypeError, ValueError) as error:
        raise StoreError(422, "research_conflict_unreadable") from error
    draft = draft_from_conflict_row(conflict)
    existing = [
        item for item in list_experiences(_db_path(request))
        if item["source_conflict_id"] == conflict_id
    ]
    draft["existing_experience_id"] = existing[0]["id"] if existing else None
    return draft


@router.patch("/{experience_id}")
def patch_research_experience(experience_id: str, data: ExperienceUpdateInput, request: Request) -> dict:
    _require_writer(request)
    return update_experience(
        _db_path(request), experience_id, expected_version=data.expected_version,
        title=data.title, rule=data.rule, scope=data.scope, status=data.status,
        keywords=data.keywords, source_label=data.source_label,
        action_type=data.action_type, reviewer=data.reviewer,
    )


@router.delete("/{experience_id}")
def remove_research_experience(experience_id: str, request: Request) -> dict:
    _require_writer(request)
    if not delete_experience(_db_path(request), experience_id):
        raise StoreError(404, "experience_not_found")
    return {"deleted": True, "id": experience_id}
