from collections import Counter
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from typing import Literal
from uuid import uuid4

from pydantic import Field

from .models import Entry, Evidence, Input, Key, Note, Review, Run, ShortText, Source, SourceKind
from .store import Store, StoreError, now


ErrorType = Literal[
    "same_name", "alias", "date_semantics", "historic_migration", "republication", "insufficient_evidence",
]


class PersonNote(Input):
    reviewer: ShortText
    rationale: Note


class QualityInput(PersonNote):
    quality: Literal["valid", "invalid"]
    review_id: Key
    request_id: Key | None = None


class Provenance(Input):
    entry_code: Key
    entry_type: ShortText
    source_kind: SourceKind
    run_id: Key
    field_key: Key
    review_id: Key
    document_hashes: list[str]


class QualityEvent(PersonNote):
    id: Key
    origin: Provenance
    evidence_id: Key
    source_id: str
    quality: Literal["valid", "invalid", "revoked"]
    revokes_id: Key | None = None
    request_id: Key | None = None
    created_at: datetime


class ExperienceInput(Input):
    run_id: Key
    field_key: Key
    review_id: Key
    evidence_ids: list[Key] = Field(default_factory=list, max_length=10)
    error_type: ErrorType
    scenario: Note
    correction: Note
    rule: Note
    keywords: list[ShortText] = Field(default_factory=list, max_length=6)
    proposed_by: Literal["human", "model"] = "human"


class ExperienceDecision(PersonNote):
    outcome: Literal["confirmed", "revoked"]
    expected_version: int = Field(ge=1)


class Experience(Input):
    id: Key
    version: int
    status: Literal["pending", "confirmed", "revoked"]
    origin: Provenance
    proposal: ExperienceInput
    decision: ExperienceDecision | None = None
    created_at: datetime


class RuleHint(Input):
    id: Key
    version: int
    field_key: Key
    error_type: ErrorType
    rule: Note


class Adaptation(Input):
    scores: dict[str, dict[str, float]] = Field(default_factory=dict)
    rules: list[RuleHint] = Field(default_factory=list)


def institution(institution_id, url) -> str:
    return f"institution:{institution_id}" if institution_id else f"host:{url.host}"


@dataclass(frozen=True)
class Knowledge:
    quality: tuple[QualityEvent, ...] = ()
    experiences: tuple[Experience, ...] = ()
    alpha: float = 2.0
    beta: float = 2.0

    def estimate(self, source_id: str, field_key: str) -> float:
        observations = [item for item in self.quality if item.source_id == source_id]
        scoped = [item for item in observations if item.origin.field_key == field_key]
        applicable = scoped or observations
        valid = sum(item.quality == "valid" for item in applicable)
        return (self.alpha + valid) / (self.alpha + self.beta + len(applicable))

    def for_entry(self, entry: Entry, sources: list[Source], memory: bool, scoring: bool) -> Adaptation:
        scores: dict[str, dict[str, float]] = {}
        if scoring:
            counts = Counter((item.source_id, item.origin.field_key, item.quality) for item in self.quality)
            pooled = Counter((item.source_id, item.quality) for item in self.quality)
            for source in sources:
                source_id = institution(source.institution_id, source.url)
                scores[source.key] = {}
                for key in entry.fields:
                    valid, invalid = (counts[source_id, key, value] for value in ("valid", "invalid"))
                    if not (valid or invalid):
                        valid, invalid = (pooled[source_id, value] for value in ("valid", "invalid"))
                    scores[source.key][key] = (self.alpha + valid) / (self.alpha + self.beta + valid + invalid)
        rules = []
        if memory:
            text = " ".join([entry.name, *entry.fields, *(value or "" for value in entry.fields.values())]).casefold()
            ranked = [
                (sum(keyword.casefold() in text for keyword in item.proposal.keywords), item)
                for item in self.experiences if item.origin.field_key in entry.fields
                and item.status == "confirmed"
                and (not item.proposal.keywords or any(keyword.casefold() in text for keyword in item.proposal.keywords))
            ]
            ranked.sort(key=lambda pair: (pair[0], pair[1].created_at, pair[1].id), reverse=True)
            rules = [RuleHint(
                id=item.id, version=item.version, field_key=item.origin.field_key,
                error_type=item.proposal.error_type, rule=item.proposal.rule,
            ) for _, item in ranked[:12]]
        return Adaptation(scores=scores, rules=rules)


class LearningStore:
    def __init__(self, store: Store):
        self.store = store

    def setup(self):
        with self.store.connect(write=True) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS evidence_quality (
                    id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, revokes_id TEXT UNIQUE REFERENCES evidence_quality(id),
                    entry_type TEXT NOT NULL, source_kind TEXT NOT NULL, created_at TEXT NOT NULL, event TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS quality_requests (
                    fingerprint TEXT NOT NULL, request_key TEXT NOT NULL, request TEXT NOT NULL,
                    event_id TEXT NOT NULL REFERENCES evidence_quality(id), PRIMARY KEY(fingerprint, request_key)
                );
                CREATE INDEX IF NOT EXISTS evidence_quality_fingerprint ON evidence_quality(fingerprint);
                CREATE INDEX IF NOT EXISTS evidence_quality_scope ON evidence_quality(entry_type, source_kind, created_at);
                CREATE TABLE IF NOT EXISTS experience_versions (
                    id TEXT NOT NULL, version INTEGER NOT NULL, entry_type TEXT NOT NULL, source_kind TEXT NOT NULL,
                    created_at TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(id, version)
                );
            """)

    def references(self, db, run_id: str, field_key: str):
        row = db.execute("""
            SELECT r.result, e.input, b.entry_type FROM runs r
            JOIN entries e ON e.id = r.entry_id JOIN batches b ON b.id = e.batch_id WHERE r.id = ?
        """, (run_id,)).fetchone()
        if not row:
            raise StoreError(404, "run_not_found")
        run = Run.model_validate_json(row["result"])
        field = next((field for field in run.fields if field.key == field_key), None)
        if field is None:
            raise StoreError(404, "field_not_found")
        return row["entry_type"], Entry.model_validate_json(row["input"]), run, field

    def origin(self, db, run, field, entry_type, entry, review_id, evidence: list[Evidence]) -> Provenance:
        row = db.execute(
            "SELECT event FROM reviews WHERE run_id = ? AND field_key = ? AND json_extract(event, '$.id') = ?",
            (run.id, field.key, review_id),
        ).fetchone()
        if not row or Review.model_validate_json(row["event"]).outcome == "reset":
            raise StoreError(422, "human_review_for_field_required")
        return Provenance(
            entry_type=entry_type, entry_code=entry.code, run_id=run.id, field_key=field.key,
            source_kind=run.source_kind, review_id=review_id,
            document_hashes=sorted({item.document_sha256 for item in evidence}),
        )

    def evidence_ref(self, db, run_id, field_key, evidence_id):
        entry_type, entry, run, field = self.references(db, run_id, field_key)
        item = next((evidence for evidence in field.evidence if evidence.id == evidence_id), None)
        if item is None:
            raise StoreError(404, "evidence_not_found")
        source_id = institution(item.institution_id, item.source_url)
        fingerprint = sha256(repr([
            entry_type, run.source_kind, entry.code, field.key, source_id,
            item.excerpt, item.value,
        ]).encode()).hexdigest()
        return entry_type, entry, run, field, item, fingerprint, source_id

    def history(self, run_id: str, field_key: str, evidence_id: str) -> list[QualityEvent]:
        with self.store.connect() as db:
            _, _, _, _, _, fingerprint, _ = self.evidence_ref(db, run_id, field_key, evidence_id)
            rows = db.execute("SELECT event FROM evidence_quality WHERE fingerprint = ? ORDER BY rowid", (fingerprint,))
            return [QualityEvent.model_validate_json(row["event"]) for row in rows]

    def record(self, run_id: str, field_key: str, evidence_id: str, data: QualityInput) -> QualityEvent:
        with self.store.connect(write=True) as db:
            entry_type, entry, run, field, item, fingerprint, source_id = self.evidence_ref(
                db, run_id, field_key, evidence_id,
            )
            origin = self.origin(db, run, field, entry_type, entry, data.review_id, [item])
            request_json = data.model_dump_json()
            request_key = data.request_id or sha256(request_json.encode()).hexdigest()
            replay = db.execute(
                "SELECT q.request, e.event FROM quality_requests q JOIN evidence_quality e ON e.id = q.event_id "
                "WHERE q.fingerprint = ? AND q.request_key = ?",
                (fingerprint, request_key),
            ).fetchone()
            if replay:
                if replay["request"] != request_json:
                    raise StoreError(409, "feedback_request_id_reused")
                return QualityEvent.model_validate_json(replay["event"])
            row = db.execute("""
                SELECT event FROM evidence_quality q WHERE fingerprint = ? AND revokes_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM evidence_quality r WHERE r.revokes_id = q.id)
            """, (fingerprint,)).fetchone()
            if row:
                event = QualityEvent.model_validate_json(row["event"])
                if event.quality != data.quality:
                    raise StoreError(409, "revoke_existing_quality_feedback_first")
            else:
                event = QualityEvent(
                    id=uuid4().hex, origin=origin, evidence_id=evidence_id, source_id=source_id, quality=data.quality,
                    reviewer=data.reviewer, rationale=data.rationale, created_at=now(), request_id=data.request_id,
                )
                self.insert_quality(db, fingerprint, event)
            db.execute("INSERT INTO quality_requests VALUES (?, ?, ?, ?)", (fingerprint, request_key, request_json, event.id))
            return event

    def insert_quality(self, db, fingerprint, event: QualityEvent):
        db.execute("INSERT INTO evidence_quality VALUES (?, ?, ?, ?, ?, ?, ?)", (
            event.id, fingerprint, event.revokes_id, event.origin.entry_type, event.origin.source_kind,
            event.created_at.isoformat(), event.model_dump_json(),
        ))

    def revoke(self, feedback_id: str, data: PersonNote) -> QualityEvent:
        with self.store.connect(write=True) as db:
            row = db.execute("SELECT * FROM evidence_quality WHERE id = ?", (feedback_id,)).fetchone()
            if row is None or row["revokes_id"] is not None:
                raise StoreError(404, "quality_feedback_not_found")
            revoked = db.execute("SELECT event FROM evidence_quality WHERE revokes_id = ?", (feedback_id,)).fetchone()
            if revoked:
                return QualityEvent.model_validate_json(revoked["event"])
            original = QualityEvent.model_validate_json(row["event"])
            event = QualityEvent(
                id=uuid4().hex, origin=original.origin, evidence_id=original.evidence_id, source_id=original.source_id,
                quality="revoked", revokes_id=original.id, created_at=now(), **data.model_dump(),
            )
            self.insert_quality(db, row["fingerprint"], event)
            return event

    def propose(self, data: ExperienceInput) -> Experience:
        with self.store.connect(write=True) as db:
            entry_type, entry, run, field = self.references(db, data.run_id, data.field_key)
            citations = {item.id: item for item in field.evidence}
            if citations and not data.evidence_ids:
                raise StoreError(422, "experience_evidence_required")
            if len(set(data.evidence_ids)) != len(data.evidence_ids) or not set(data.evidence_ids) <= citations.keys():
                raise StoreError(422, "experience_evidence_must_match_field")
            origin = self.origin(db, run, field, entry_type, entry, data.review_id,
                                 [citations[key] for key in data.evidence_ids])
            event = Experience(
                id=uuid4().hex, version=1, status="pending", origin=origin, proposal=data, created_at=now(),
            )
            self.insert_experience(db, event)
            return event

    def insert_experience(self, db, event: Experience):
        db.execute("INSERT INTO experience_versions VALUES (?, ?, ?, ?, ?, ?)", (
            event.id, event.version, event.origin.entry_type, event.origin.source_kind,
            event.created_at.isoformat(), event.model_dump_json(),
        ))

    def experiences(self, experience_id: str | None = None) -> list[Experience]:
        with self.store.connect() as db:
            if experience_id:
                rows = db.execute("SELECT event FROM experience_versions WHERE id = ? ORDER BY version", (experience_id,))
            else:
                rows = db.execute("""
                    SELECT event FROM experience_versions e WHERE NOT EXISTS
                    (SELECT 1 FROM experience_versions n WHERE n.id = e.id AND n.version > e.version)
                    ORDER BY created_at DESC
                """)
            result = [Experience.model_validate_json(row["event"]) for row in rows]
            if experience_id and not result:
                raise StoreError(404, "experience_not_found")
            return result

    def decide(self, experience_id: str, data: ExperienceDecision) -> Experience:
        with self.store.connect(write=True) as db:
            row = db.execute(
                "SELECT event FROM experience_versions WHERE id = ? ORDER BY version DESC LIMIT 1", (experience_id,),
            ).fetchone()
            if not row:
                raise StoreError(404, "experience_not_found")
            previous = Experience.model_validate_json(row["event"])
            if previous.decision == data:
                return previous
            expected_status = "pending" if data.outcome == "confirmed" else "confirmed"
            if previous.version != data.expected_version or previous.status != expected_status:
                raise StoreError(409, "experience_version_or_state_conflict")
            event = previous.model_copy(update={
                "version": previous.version + 1, "status": data.outcome, "decision": data, "created_at": now(),
            })
            self.insert_experience(db, event)
            return event

    def snapshot(
        self, entry_type: str, source_kind: SourceKind, cutoff: datetime, *,
        alpha: float = 2, beta: float = 2, memory: bool = True, scoring: bool = True,
    ) -> Knowledge:
        when = cutoff.isoformat()
        with self.store.connect() as db:
            quality = db.execute("""
                SELECT event FROM evidence_quality q WHERE entry_type = ? AND source_kind = ?
                AND created_at <= ? AND revokes_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM evidence_quality r WHERE r.revokes_id = q.id AND r.created_at <= ?)
                ORDER BY rowid
            """, (entry_type, source_kind, when, when)) if scoring else ()
            memories = db.execute("""
                SELECT event FROM experience_versions e WHERE entry_type = ? AND source_kind = ? AND created_at <= ?
                AND NOT EXISTS (SELECT 1 FROM experience_versions n
                    WHERE n.id = e.id AND n.version > e.version AND n.created_at <= ?)
                ORDER BY e.id
            """, (entry_type, source_kind, when, when)) if memory else ()
            records = tuple(Experience.model_validate_json(row["event"]) for row in memories)
            return Knowledge(
                quality=tuple(QualityEvent.model_validate_json(row["event"]) for row in quality),
                experiences=tuple(event for event in records if event.status == "confirmed"),
                alpha=alpha, beta=beta,
            )
