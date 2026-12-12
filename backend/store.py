import sqlite3
from collections import defaultdict
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from .models import (
    AuditTrace, Batch, BatchInput, CandidateEvent, ConfirmInput, Entry, EntryDetail, Export, FieldResult, Input, Job,
    RetrievalMode, Review, ReviewInput, Run, RunDetail, Source, SourceKind,
)


class StoreError(Exception):
    def __init__(self, status: int, detail: str, *, headers: dict[str, str] | None = None):
        self.status = status
        self.detail = detail
        self.headers = headers


class JobPlan(Input):
    entry_ids: list[str]
    limit: int
    configuration: str
    retrieval_mode: RetrievalMode | None = None
    model_decomposition: bool = False
    managed_ai_revision: int | None = None


def now() -> datetime:
    return datetime.now(UTC)


class Store:
    def __init__(self, path: Path):
        self.path = path

    @contextmanager
    def connect(self, *, write: bool = False):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys = ON")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def setup(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect(write=True) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS batches (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL, entry_type TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS entries (
                    id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id),
                    position INTEGER NOT NULL, input TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS entries_batch ON entries(batch_id, position);
                CREATE TABLE IF NOT EXISTS batch_domains (
                    batch_id TEXT PRIMARY KEY REFERENCES batches(id), dataset_scope TEXT NOT NULL,
                    is_mock_sample INTEGER NOT NULL, data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id),
                    status TEXT NOT NULL, source_kind TEXT NOT NULL, total INTEGER NOT NULL,
                    completed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
                    finished_at TEXT, error TEXT
                );
                CREATE UNIQUE INDEX IF NOT EXISTS one_active_job ON jobs ((1))
                    WHERE status IN ('queued', 'running');
                CREATE TABLE IF NOT EXISTS job_plans (
                    job_id TEXT PRIMARY KEY REFERENCES jobs(id), plan TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS model_calls (
                    thread_id TEXT NOT NULL, step TEXT NOT NULL, response TEXT,
                    PRIMARY KEY(thread_id, step)
                );
                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES entries(id),
                    job_id TEXT NOT NULL REFERENCES jobs(id), number INTEGER NOT NULL,
                    result TEXT NOT NULL, UNIQUE(entry_id, number), UNIQUE(job_id, entry_id)
                );
                CREATE TABLE IF NOT EXISTS reviews (
                    sequence INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
                    field_key TEXT NOT NULL, event TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS reviews_run ON reviews(run_id, sequence);
                CREATE TABLE IF NOT EXISTS candidate_events (
                    sequence INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
                    field_key TEXT NOT NULL, event TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS candidate_run ON candidate_events(run_id, sequence);
            """)
            db.execute(
                "UPDATE jobs SET status = 'interrupted', finished_at = ?, error = 'service_restarted' "
                "WHERE status IN ('queued', 'running')", (now().isoformat(),),
            )

    def import_batch(self, payload: BatchInput) -> Batch:
        batch_id = uuid4().hex
        batch = Batch(
            id=batch_id, title=payload.title, entry_type=payload.entry_type, created_at=now(),
            entries=[
                Entry(id=uuid4().hex, batch_id=batch_id, **entry.model_dump())
                for entry in payload.entries
            ],
        )
        with self.connect(write=True) as db:
            db.execute("INSERT INTO batches VALUES (?, ?, ?, ?)",
                       (batch_id, batch.title, batch.entry_type, batch.created_at.isoformat()))
            db.executemany(
                "INSERT INTO entries VALUES (?, ?, ?, ?)",
                [(entry.id, batch_id, index, entry.model_dump_json()) for index, entry in enumerate(batch.entries)],
            )
        return batch

    def batches(self) -> list[Batch]:
        with self.connect() as db:
            return [self.load_batch(db, row["id"]) for row in db.execute(
                "SELECT id FROM batches ORDER BY created_at DESC"
            )]

    def load_batch(self, db, batch_id: str) -> Batch:
        row = db.execute("SELECT * FROM batches WHERE id = ?", (batch_id,)).fetchone()
        if row is None:
            raise StoreError(404, "batch_not_found")
        entries = db.execute("SELECT input FROM entries WHERE batch_id = ? ORDER BY position", (batch_id,))
        domain = db.execute(
            "SELECT dataset_scope, is_mock_sample FROM batch_domains WHERE batch_id = ?", (batch_id,),
        ).fetchone()
        return Batch(
            **dict(row), **(dict(domain) if domain else {}),
            entries=[Entry.model_validate_json(entry["input"]) for entry in entries],
        )

    def batch(self, batch_id: str) -> Batch:
        with self.connect() as db:
            return self.load_batch(db, batch_id)

    def load_entry(self, db, entry_id: str) -> Entry:
        row = db.execute("SELECT input FROM entries WHERE id = ?", (entry_id,)).fetchone()
        if row is None:
            raise StoreError(404, "entry_not_found")
        return Entry.model_validate_json(row["input"])

    def entry(self, entry_id: str) -> EntryDetail:
        with self.connect() as db:
            entry = self.load_entry(db, entry_id)
            runs = self.load_runs(db, "r.entry_id = ?", entry_id)
            return EntryDetail(**entry.model_dump(), runs=runs)

    def start_job(self, batch_id: str, total: int, source_kind: SourceKind, plan: JobPlan | None = None) -> Job:
        with self.connect(write=True) as db:
            job_id = self.insert_job(db, batch_id, total, source_kind, plan)
        return self.job(job_id)

    def insert_job(self, db, batch_id: str, total: int, source_kind: SourceKind, plan: JobPlan | None) -> str:
        job_id = uuid4().hex
        if db.execute("SELECT 1 FROM jobs WHERE status IN ('queued', 'running')").fetchone():
            raise StoreError(409, "verification_already_running")
        db.execute(
            "INSERT INTO jobs (id, batch_id, status, source_kind, total, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (job_id, batch_id, "queued", source_kind, total, now().isoformat()),
        )
        if plan:
            db.execute("INSERT INTO job_plans VALUES (?, ?)", (job_id, plan.model_dump_json()))
        return job_id

    def job_plan(self, job_id: str) -> JobPlan:
        with self.connect() as db:
            row = db.execute("SELECT plan FROM job_plans WHERE job_id = ?", (job_id,)).fetchone()
        if row is None:
            raise StoreError(409, "legacy_job_has_no_checkpoint_plan")
        return JobPlan.model_validate_json(row["plan"])

    def requeue(self, job_id: str) -> Job:
        with self.connect(write=True) as db:
            if db.execute("SELECT 1 FROM jobs WHERE status IN ('queued', 'running')").fetchone():
                raise StoreError(409, "verification_already_running")
            result = db.execute(
                "UPDATE jobs SET status = 'queued', finished_at = NULL, error = NULL "
                "WHERE id = ? AND status = 'interrupted'", (job_id,),
            )
            if result.rowcount != 1:
                raise StoreError(409, "job_is_not_interrupted")
        return self.job(job_id)

    def saved_runs(self, job_id: str) -> dict[str, Run]:
        with self.connect() as db:
            return {
                row["entry_id"]: Run.model_validate_json(row["result"])
                for row in db.execute("SELECT entry_id, result FROM runs WHERE job_id = ?", (job_id,))
            }

    def claim_model_call(self, thread_id: str, step: str) -> tuple[bool, str | None]:
        with self.connect(write=True) as db:
            row = db.execute(
                "SELECT response FROM model_calls WHERE thread_id = ? AND step = ?", (thread_id, step),
            ).fetchone()
            if row is not None:
                return False, row["response"]
            db.execute("INSERT INTO model_calls VALUES (?, ?, NULL)", (thread_id, step))
            return True, None

    def finish_model_call(self, thread_id: str, step: str, response: str):
        with self.connect(write=True) as db:
            db.execute(
                "UPDATE model_calls SET response = ? WHERE thread_id = ? AND step = ? AND response IS NULL",
                (response, thread_id, step),
            )

    def job(self, job_id: str) -> Job:
        with self.connect() as db:
            row = db.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
            if row is None:
                raise StoreError(404, "job_not_found")
            return Job(**dict(row))

    def batch_jobs(self, batch_id: str) -> list[Job]:
        with self.connect() as db:
            if not db.execute("SELECT 1 FROM batches WHERE id = ?", (batch_id,)).fetchone():
                raise StoreError(404, "batch_not_found")
            rows = db.execute("SELECT * FROM jobs WHERE batch_id = ? ORDER BY created_at DESC", (batch_id,))
            return [Job(**dict(row)) for row in rows]

    def mark_running(self, job_id: str) -> bool:
        with self.connect(write=True) as db:
            return db.execute(
                "UPDATE jobs SET status = 'running' WHERE id = ? AND status = 'queued'", (job_id,),
            ).rowcount == 1

    def finish_job(self, job_id: str, error: str | None = None):
        with self.connect(write=True) as db:
            db.execute(
                "UPDATE jobs SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status = 'running'",
                ("failed" if error else "completed", now().isoformat(), error, job_id),
            )

    def save_run(
        self, job: Job, entry: Entry, fields: list[FieldResult], calls: int, errors: dict[str, str],
        visited_sources: list[Source],
        *, audit_feedback: list[AuditTrace] | None = None, termination_reason: str | None = None,
        model_tokens: int | None = None, applied_experiences: list[str] | None = None,
        retrieval_mode: RetrievalMode | None = None, elapsed_seconds: float | None = None, page_visits: int | None = None,
    ) -> Run:
        with self.connect(write=True) as db:
            existing = db.execute(
                "SELECT result FROM runs WHERE job_id = ? AND entry_id = ?", (job.id, entry.id),
            ).fetchone()
            if existing:
                return Run.model_validate_json(existing["result"])
            updated = db.execute(
                "UPDATE jobs SET completed = completed + 1 WHERE id = ? AND status = 'running'",
                (job.id,),
            ).rowcount
            if not updated:
                raise StoreError(409, "job_not_running")
            number = db.execute(
                "SELECT COALESCE(MAX(number), 0) + 1 FROM runs WHERE entry_id = ?", (entry.id,),
            ).fetchone()[0]
            if job.source_kind == "test_fixture" and retrieval_mode is None:
                for field in fields:
                    for item in field.evidence:
                        item.evidence_kind = "test_fixture"
            run = Run(
                id=uuid4().hex, number=number, job_id=job.id, entry_id=entry.id, created_at=now(),
                source_kind=job.source_kind, fields=fields, model_calls=calls, source_errors=errors,
                visited_sources=visited_sources,
                audit_feedback=audit_feedback or [], termination_reason=termination_reason, model_tokens=model_tokens,
                applied_experiences=applied_experiences or [],
                retrieval_mode=retrieval_mode, elapsed_seconds=elapsed_seconds, page_visits=page_visits, web_visits=page_visits,
            )
            db.execute(
                "INSERT INTO runs VALUES (?, ?, ?, ?, ?)",
                (run.id, entry.id, job.id, run.number, run.model_dump_json()),
            )
            return run

    def load_runs(self, db, where: str, value: str) -> list[RunDetail]:
        history: dict[str, list[Review]] = defaultdict(list)
        reviews = db.execute(f"""
            SELECT v.run_id, v.event FROM reviews v JOIN runs r ON r.id = v.run_id
            JOIN entries e ON e.id = r.entry_id WHERE {where} ORDER BY v.sequence
        """, (value,))
        for row in reviews:
            history[row["run_id"]].append(Review.model_validate_json(row["event"]))
        candidates: dict[str, list[CandidateEvent]] = defaultdict(list)
        for row in db.execute(f"""
            SELECT v.run_id, v.event FROM candidate_events v JOIN runs r ON r.id = v.run_id
            JOIN entries e ON e.id = r.entry_id WHERE {where} ORDER BY v.sequence
        """, (value,)):
            candidates[row["run_id"]].append(CandidateEvent.model_validate_json(row["event"]))
        rows = db.execute(f"""
            SELECT r.result FROM runs r JOIN entries e ON e.id = r.entry_id WHERE {where}
            ORDER BY e.position, r.number DESC
        """, (value,))
        runs = []
        for row in rows:
            run = Run.model_validate_json(row["result"])
            if run.retrieval_mode:
                for field in run.fields:
                    matching = [event for event in history[run.id] if event.field_key == field.key]
                    field.review_status = matching[-1].outcome if matching and matching[-1].outcome != "reset" else "pending"
                    edits = [event for event in candidates[run.id] if event.field_key == field.key]
                    if edits:
                        last = edits[-1]
                        if not matching or last.created_at >= matching[-1].decided_at:
                            field.review_status = {
                                "save_edit": "pending", "request_recheck": "needs_recheck", "reject_candidate": "rejected",
                            }[last.action]
                        latest_draft = next((event for event in reversed(edits) if event.action != "request_recheck"), None)
                        if latest_draft:
                            field.candidate_statement = latest_draft.candidate_statement
                            field.candidate_diff = latest_draft.diff
                            field.candidate_grounding_check = latest_draft.grounding
                    for fact in field.atomic_facts:
                        fact.review_status = field.review_status
            runs.append(RunDetail(**run.model_dump(), review_history=history[run.id], candidate_history=candidates[run.id]))
        return runs

    def export(self, batch_id: str) -> Export:
        with self.connect() as db:
            return Export(
                batch=self.load_batch(db, batch_id), exported_at=now(),
                runs=self.load_runs(db, "e.batch_id = ?", batch_id),
            )

    def current_run(self, db, run_id: str) -> Run:
        row = db.execute("SELECT result FROM runs WHERE id = ?", (run_id,)).fetchone()
        if row is None:
            raise StoreError(404, "run_not_found")
        run = Run.model_validate_json(row["result"])
        if db.execute(
            "SELECT 1 FROM runs WHERE entry_id = ? AND number > ?", (run.entry_id, run.number),
        ).fetchone():
            raise StoreError(409, "run_superseded")
        return run

    def latest_review(self, db, run_id: str, field_key: str) -> Review | None:
        row = db.execute(
            "SELECT event FROM reviews WHERE run_id = ? AND field_key = ? ORDER BY sequence DESC LIMIT 1",
            (run_id, field_key),
        ).fetchone()
        return Review.model_validate_json(row["event"]) if row else None

    def add_review(self, db, run: Run, field: FieldResult, data: ReviewInput) -> Review:
        previous = self.latest_review(db, run.id, field.key)
        if data.previous_id != (previous.id if previous else None):
            raise StoreError(409, "review_has_changed")
        selected = None
        chosen_value = None
        if data.outcome == "accepted":
            if field.verdict == "insufficient":
                raise StoreError(422, "field_has_insufficient_evidence")
            if field.verdict == "unchanged" and data.evidence_id is None and not field.risk_flags:
                selected = field.evidence[0]
            else:
                selected = next((item for item in field.evidence if item.id == data.evidence_id), None)
            if selected is None:
                raise StoreError(422, "choose_evidence_for_this_field")
            if run.retrieval_mode and (
                selected.evidence_tier == "C_unverified" or selected.evidence_kind == "search_snippet"
                or not any(selected.id in fact.evidence_ids for fact in field.atomic_facts)
            ):
                raise StoreError(422, "candidate_evidence_is_unverified")
            chosen_value = selected.value
            variants = {variant.value for variant in field.conflict_variants if selected.id in variant.evidence_ids}
            if data.chosen_fact_value is not None and data.chosen_fact_value not in variants:
                raise StoreError(422, "chosen_fact_does_not_match_evidence")
            if len(variants) > 1 and data.chosen_fact_value is None:
                raise StoreError(422, "choose_conflict_variant")
            if variants:
                chosen_value = data.chosen_fact_value if data.chosen_fact_value is not None else next(iter(variants))
        elif data.evidence_id is not None:
            raise StoreError(422, "evidence_selection_requires_acceptance")
        elif data.chosen_fact_value is not None:
            raise StoreError(422, "fact_selection_requires_acceptance")
        if data.outcome == "reset" and (previous is None or previous.outcome == "reset"):
            raise StoreError(409, "no_decision_to_reset")

        recorded = data.model_dump()
        recorded["evidence_id"] = selected.id if selected else None
        review = Review(
            **recorded, id=uuid4().hex, run_id=run.id, field_key=field.key,
            chosen_value=chosen_value, decided_at=now(),
        )
        db.execute("INSERT INTO reviews (run_id, field_key, event) VALUES (?, ?, ?)",
                   (run.id, field.key, review.model_dump_json()))
        return review

    def review(self, run_id: str, key: str, data: ReviewInput) -> Review:
        with self.connect(write=True) as db:
            run = self.current_run(db, run_id)
            field = next((field for field in run.fields if field.key == key), None)
            if field is None:
                raise StoreError(404, "field_not_found")
            return self.add_review(db, run, field, data)

    def confirm_unchanged(self, run_id: str, data: ConfirmInput) -> list[Review]:
        with self.connect(write=True) as db:
            run = self.current_run(db, run_id)
            chosen = set(data.field_keys)
            fields = {field.key: field for field in run.fields if field.verdict == "unchanged" and not field.risk_flags}
            if len(chosen) != len(data.field_keys) or not chosen <= fields.keys():
                raise StoreError(422, "only_selected_unchanged_fields_can_be_confirmed")
            events = []
            for key in data.field_keys:
                previous = self.latest_review(db, run_id, key)
                if previous and previous.outcome != "reset":
                    raise StoreError(409, "field_already_reviewed")
                events.append(self.add_review(db, run, fields[key], ReviewInput(
                    outcome="accepted", reviewer=data.reviewer, rationale=data.rationale,
                    previous_id=previous.id if previous else None,
                )))
            return events
