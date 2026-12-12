from collections import Counter, defaultdict
from datetime import datetime
from re import IGNORECASE, search
from sqlite3 import Connection
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, Field

from .domain import (
    DomainBatch, PandaEntity, TrustedSource, candidate_grounding_check, classify, clauses, date_iso,
    evidence_for_fact, names_for, normalized, normalized_name, risk_flags,
)
from .learning import Experience, LearningStore, QualityEvent, institution
from .models import DatasetScope, Evidence, EvidenceTier, Export, FieldResult, Grounding, Input, Note
from .store import Store, StoreError, now


V6_LABEL = "候选增强（待机构试用确认）"


class AssistantInput(Input):
    instruction: Note
    template: Literal["concise", "conflict_parallel", "ab_evidence_only", "custom"] = "custom"
    rationale: Note | None = None
    action: Literal["recheck"] | None = None

    def requests_recheck(self) -> bool:
        commands = r"补查|重核|补检|重新核验|recheck"
        if self.action == "recheck":
            return True
        instruction = self.instruction.lower()
        if search(rf"(?:不用|不要|无需|别|暂不|不必|不进行|no |don't |do not )\s*(?:发起|执行)?\s*(?:{commands})", instruction):
            return False
        return bool(search(commands, instruction))


class AssistantTurn(BaseModel):
    id: str = Field(default_factory=lambda: uuid4().hex)
    reviewer: str
    request: AssistantInput
    created_at: datetime = Field(default_factory=now)
    reply: str
    suggested_statement: str | None = None
    grounding_check: Grounding | None = None
    action_taken: Literal["suggestion", "recheck_queued"]
    job_id: str | None = None
    citations: list[Evidence] = Field(default_factory=list)
    feature_status: str = V6_LABEL


class TimelineEvent(BaseModel):
    entry_id: str
    field_key: str
    statement_id: str
    fact_id: str
    date: str | None
    time_precision: Literal["year", "month", "day", "unknown"]
    category: str
    kind: str
    event_text: str
    evidence_tier: EvidenceTier
    is_conflict: bool
    source_sheet: str
    source_row_index: int
    sources: list[Evidence]


class Timeline(BaseModel):
    entity_key: str
    entity_name: str
    events: list[TimelineEvent]
    feature_status: str = V6_LABEL


def eligible_evidence(items: list[Evidence]) -> dict[str, Evidence]:
    return {item.id: item for item in items if item.id and item.evidence_kind != "search_snippet"
            and item.evidence_tier != "C_unverified"}


def assistant_suggestion(
    data: AssistantInput, reviewer: str, field: FieldResult,
    entity: PandaEntity | None = None, homonym: bool = False,
) -> AssistantTurn:
    template = data.template
    ordered_by_time = False
    if template == "custom":
        instruction = data.instruction
        if search(r"冲突|并列", instruction):
            template = "conflict_parallel"
        elif search(r"A\s*[/／、和与及]\s*B|实证|推断", instruction, flags=IGNORECASE):
            template = "ab_evidence_only"
        elif search(r"时间|时序|最新|日期|整合", instruction):
            template, ordered_by_time = "concise", True
        elif search(r"精简|简写|缩短|压缩|有证据", instruction):
            template = "concise"
        else:
            raise StoreError(422, "assistant_instruction_unsupported")

    eligible = eligible_evidence(field.evidence)
    supported: dict[str, list[str]] = defaultdict(list)
    for key, item in eligible.items():
        for part in clauses(item.excerpt):
            supported[normalized(part)].append(key)

    selected: dict[str, set[str]] = {}

    def add(part: str, keys):
        ids = set(keys).intersection(supported.get(normalized(part), []))
        if not ids or risk_flags(part):
            return False
        selected.setdefault(part, set()).update(ids)
        return True

    parallel = template == "conflict_parallel" or field.verdict == "conflict"
    if parallel and not field.conflict_variants:
        raise StoreError(422, "assistant_conflict_evidence_unavailable")
    for version in field.conflict_variants:
        for part in clauses(version.statement):
            if not add(part, version.evidence_ids):
                raise StoreError(422, "assistant_conflict_evidence_unavailable")

    if template != "conflict_parallel":
        candidate_parts = {normalized(part) for part in clauses(field.candidate_statement or "")}
        for fact in field.atomic_facts:
            if fact.risk_flags or fact.change_status not in {"unchanged", "update"}:
                continue
            if fact.change_status == "unchanged" and add(fact.original, fact.evidence_ids):
                if template == "concise":
                    continue
            if entity:
                observations = {}
                for key in fact.evidence_ids:
                    if key not in eligible:
                        continue
                    for value, part, _, _ in evidence_for_fact(fact, entity, eligible[key], homonym):
                        if (fact.change_status == "unchanged" and normalized(value) == normalized(fact.value or "")
                                or fact.change_status == "update" and normalized(part) in candidate_parts):
                            observations.setdefault(part, set()).add(key)
                for part, keys in observations.items():
                    if add(part, keys) and template == "concise":
                        break
        if not field.atomic_facts and field.verdict in {"unchanged", "update"}:
            for part in clauses(field.original_value or ""):
                add(part, eligible)

    parts = list(selected)
    if ordered_by_time:
        parts.sort(key=lambda part: date_iso(part) or "9999")
    if not parts:
        raise StoreError(422, "assistant_evidence_unavailable")

    candidate = "；".join(parts) + "。"
    grounding = candidate_grounding_check(field.original_value or "", candidate, field.evidence)
    if not grounding.passed or len(candidate) > 12000:
        raise StoreError(422, "candidate_grounding_failed")
    citation_ids = {key for keys in selected.values() for key in keys}
    reply = "以下为并列来源说法，请核对后裁决。" if parallel else (
        "已按事件时间从早到晚排列，有待确认的材料请继续核对。" if ordered_by_time
        else "已保留有 A/B 级证据原文支持的陈述，可填入候选区继续审核。"
    )
    return AssistantTurn(
        reviewer=reviewer, request=data, reply=reply, suggested_statement=candidate,
        grounding_check=grounding, action_taken="suggestion",
        citations=[item for key, item in eligible.items() if key in citation_ids],
    )


class ReviewAssistant:
    def __init__(self, store: Store):
        self.store = store

    def setup(self):
        with self.store.connect(write=True) as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS assistant_turns (
                    sequence INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
                    field_key TEXT NOT NULL, event TEXT NOT NULL
                )
            """)
            db.execute("CREATE INDEX IF NOT EXISTS assistant_scope ON assistant_turns(run_id, field_key, sequence)")

    def append(self, db: Connection, run_id: str, field_key: str, turn: AssistantTurn):
        db.execute("INSERT INTO assistant_turns (run_id, field_key, event) VALUES (?, ?, ?)",
                   (run_id, field_key, turn.model_dump_json()))

    def suggest(self, run_id: str, field_key: str, data: AssistantInput, reviewer: str) -> AssistantTurn:
        with self.store.connect(write=True) as db:
            run = self.store.current_run(db, run_id)
            field = next((item for item in run.fields if item.key == field_key), None)
            if field is None:
                raise StoreError(404, "field_not_found")
            entry = self.store.load_entry(db, run.entry_id)
            row = db.execute("SELECT data FROM batch_domains WHERE batch_id = ?", (entry.batch_id,)).fetchone()
            entity, homonym = None, False
            if row:
                domain = DomainBatch.model_validate_json(row["data"])
                statement = next((item for item in domain.statements if item.id == entry.code), None)
                if statement:
                    entity = next(item for item in domain.entities if item.id == statement.entity_id)
                    homonym = sum(normalized_name(item.name) == normalized_name(entity.name) for item in domain.entities) > 1
            turn = assistant_suggestion(data, reviewer, field, entity, homonym)
            self.append(db, run_id, field_key, turn)
            return turn

    def history(self, learning: LearningStore, run_id: str, field_key: str) -> list[AssistantTurn]:
        with self.store.connect() as db:
            learning.references(db, run_id, field_key)
            rows = db.execute("SELECT event FROM assistant_turns WHERE run_id = ? AND field_key = ? ORDER BY sequence",
                              (run_id, field_key))
            return [AssistantTurn.model_validate_json(row["event"]) for row in rows]


def latest_runs(export: Export):
    current = {}
    for run in export.runs:
        current.setdefault(run.entry_id, run)
    return current


def entity_timeline(domain: DomainBatch, export: Export, entity_key: str) -> Timeline:
    entity = next((item for item in domain.entities if item.id == entity_key), None)
    if entity is None:
        raise StoreError(404, "entity_not_found")
    entries = {item.code: item for item in export.batch.entries}
    current = latest_runs(export)
    events = []
    homonym = sum(normalized_name(item.name) == normalized_name(entity.name) for item in domain.entities) > 1
    names = names_for(entity)

    for statement in domain.statements:
        if statement.entity_id != entity_key:
            continue
        entry = entries[statement.id]
        run = current.get(entry.id)
        field = next((item for item in run.fields if item.key == "statement"), None) if run else None
        evidence = {item.id: item for item in field.evidence if item.evidence_kind != "search_snippet"} if field else {}
        facts = field.atomic_facts if field and field.atomic_facts else statement.atomic_facts
        represented = set()

        def event_for(fact, part, when, citations, conflict):
            return TimelineEvent(
                entry_id=entry.id, field_key="statement", statement_id=statement.id, fact_id=fact.id,
                date=when, time_precision={4: "year", 7: "month", 10: "day"}.get(len(when or ""), "unknown"),
                category=statement.category, kind=fact.kind, event_text=part,
                evidence_tier=min((item.evidence_tier for item in citations), default="C_unverified"),
                is_conflict=conflict, source_sheet=statement.source_sheet,
                source_row_index=statement.source_row_index, sources=list({item.id: item for item in citations}.values()),
            )

        for fact in facts:
            observations: dict[tuple[str, str | None], list[Evidence]] = {(fact.original, fact.fact_date): []}
            for key in fact.evidence_ids:
                if key not in evidence:
                    continue
                item = evidence[key]
                for _, part, when, _ in evidence_for_fact(fact, entity, item, homonym):
                    observations.setdefault((part, when), []).append(item)
            for (part, when), citations in observations.items():
                represented.add(normalized(part))
                events.append(event_for(fact, part, when, citations, fact.change_status == "conflict"))

        # Linked evidence can describe additional dated events that the original row omitted.
        linked = {key for fact in facts if not fact.risk_flags for key in fact.evidence_ids}
        supplemental = defaultdict(list)
        for key, item in evidence.items():
            if key not in linked or item.evidence_tier == "C_unverified":
                continue
            for part in clauses(item.excerpt):
                part_key = normalized(part)
                if part_key not in represented and any(name in normalized_name(part) for name in names):
                    fact = classify(part, entity, 0)
                    if fact.fact_date and fact.kind in {"birth", "location", "sex", "event", "kinship"} and not fact.risk_flags:
                        supplemental[part].append(item)
        for index, (part, citations) in enumerate(supplemental.items(), 1):
            fact = classify(part, entity, -index)
            events.append(event_for(fact, part, fact.fact_date, citations, False))
    events.sort(key=lambda event: (event.date is None, event.date or "", event.source_row_index))
    return Timeline(entity_key=entity_key, entity_name=entity.name, events=events)


def scoped_experiences(learning: LearningStore, scope: DatasetScope | None, experience_id: str | None = None):
    experiences = learning.experiences(experience_id)
    if scope is None:
        return experiences
    with learning.store.connect() as db:
        run_ids = visible_run_ids(db, scope)
    visible = [item for item in experiences if item.origin.run_id in run_ids]
    if experience_id and not visible:
        raise StoreError(404, "experience_not_found")
    return visible


def visible_run_ids(db, scope: DatasetScope) -> set[str]:
    return {row["id"] for row in db.execute("""
        SELECT r.id FROM runs r JOIN entries e ON e.id = r.entry_id
        LEFT JOIN batch_domains d ON d.batch_id = e.batch_id
        WHERE COALESCE(d.dataset_scope, 'institution_official') = ?
    """, (scope,))}


def experience_evidence(learning: LearningStore, experience: Experience) -> list[Evidence]:
    with learning.store.connect() as db:
        _, _, _, field = learning.references(db, experience.origin.run_id, experience.origin.field_key)
    return [item for item in field.evidence if item.id in experience.proposal.evidence_ids]


class SourceReliability(BaseModel):
    source_id: str
    source_name: str
    domain: str
    valid_count: int
    invalid_count: int
    beta_score: float
    feedback_total: int


def source_reliability(learning: LearningStore, scope: DatasetScope, catalog: list[TrustedSource],
                       alpha: float, beta: float) -> list[SourceReliability]:
    counts = defaultdict(Counter)
    sources = {f"host:{item.domain}": (item.name, item.domain) for item in catalog}
    with learning.store.connect() as db:
        run_ids = visible_run_ids(db, scope)
        for row in db.execute("""
            SELECT event FROM evidence_quality q WHERE q.revokes_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM evidence_quality r WHERE r.revokes_id = q.id)
            ORDER BY q.created_at, q.id
        """):
            event = QualityEvent.model_validate_json(row["event"])
            if event.origin.run_id not in run_ids:
                continue
            if event.source_id not in sources:
                _, _, _, field = learning.references(db, event.origin.run_id, event.origin.field_key)
                item = next(item for item in field.evidence if item.id == event.evidence_id)
                sources[institution(item.institution_id, item.source_url)] = (item.source_name, item.source_url.host or "")
            counts[event.source_id][event.quality] += 1
    return [
        SourceReliability(
            source_id=key, source_name=name, domain=domain, valid_count=valid, invalid_count=invalid,
            beta_score=(alpha + valid) / (alpha + beta + valid + invalid), feedback_total=valid + invalid,
        )
        for key, (name, domain) in sorted(sources.items())
        for valid, invalid in [(counts[key]["valid"], counts[key]["invalid"])]
    ]


def workload_metrics(export: Export, token_cost: float | None) -> dict:
    current = latest_runs(export)
    decisions = Counter(review.reviewer for run in export.runs for review in run.review_history
                        if review.outcome != "reset")
    assigned, completed, reviewer_conflicts, reviewer_resolved = Counter(), Counter(), Counter(), Counter()
    unassigned = sum(len(entry.fields) for entry in export.batch.entries if entry.id not in current)
    conflicts = resolved = 0

    for run in current.values():
        effective = {review.field_key: review for review in run.review_history}
        for field in run.fields:
            review = effective.get(field.key)
            status = field.review_status if run.retrieval_mode else (review.outcome if review else "pending")
            is_conflict = field.verdict == "conflict"
            is_resolved = is_conflict and status == "accepted"
            conflicts += is_conflict
            resolved += is_resolved
            if status in {"accepted", "rejected"} and review and review.outcome == status:
                completed[review.reviewer] += 1
            elif review and review.outcome != "reset":
                assigned[review.reviewer] += 1
            else:
                unassigned += 1
            if review and review.outcome != "reset" and is_conflict:
                reviewer_conflicts[review.reviewer] += 1
                reviewer_resolved[review.reviewer] += is_resolved

    calls = sum(run.model_calls for run in export.runs)
    tokens = (sum(run.model_tokens or 0 for run in export.runs)
              if all(run.model_tokens is not None or not run.model_calls for run in export.runs) else None)
    offline = not calls or all(run.source_kind == "test_fixture" for run in export.runs)
    cost = 0.0 if offline else (tokens * token_cost / 1000 if tokens is not None and token_cost is not None else None)
    elapsed = [run.elapsed_seconds for run in export.runs if run.elapsed_seconds is not None]
    return {
        "feature_status": V6_LABEL,
        "reviewer_workload": {
            "reviewers": [
                {"reviewer": name, "decision_count": decisions[name], "pending_review_count": assigned[name],
                 "conflict_resolution_rate": reviewer_resolved[name] / reviewer_conflicts[name]
                 if reviewer_conflicts[name] else None}
                for name in sorted(decisions)
            ],
            "completed_review_count": sum(completed.values()),
            "pending_review_count": sum(assigned.values()) + unassigned,
            "unassigned_pending_count": unassigned,
            "conflict_count": conflicts, "resolved_conflict_count": resolved,
        },
        "pages_fetched": sum(
            sum(source.key not in run.source_errors for source in run.visited_sources)
            if run.visited_sources else run.page_visits or run.web_visits or 0
            for run in export.runs
        ),
        "model_calls": calls, "model_tokens": tokens,
        "avg_duration_ms": round(1000 * sum(elapsed) / len(elapsed), 2) if elapsed else None,
        "estimated_cost_cny": cost,
        "cost_mode": "offline_fixture" if offline else "estimated" if cost is not None else "unavailable",
    }
