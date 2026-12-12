from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, HttpUrl, StringConstraints, model_validator


Key = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$")]
ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Value = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Note = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Verdict = Literal["unchanged", "update", "conflict", "insufficient"]
Outcome = Literal["accepted", "rejected", "deferred", "reset", "needs_recheck"]
SourceKind = Literal["live", "test_fixture"]
DatasetScope = Literal["public_demo", "institution_official"]
RetrievalMode = Literal["fixed_sources", "dynamic_search", "test_fixture"]
EvidenceTier = Literal["A_verified", "B_inferred", "C_unverified"]
EvidenceKind = Literal["fetched_evidence", "search_snippet", "test_fixture"]
ReviewStatus = Literal["pending", "accepted", "rejected", "deferred", "needs_recheck"]
RiskLevel = Literal["low", "medium", "high", "mandatory_human_review"]
RiskFlag = Literal["studbook_name_conflict", "multi_version_conflict", "sensitive_identity_pii", "sensitive_precise_location"]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


def approved_url(url: HttpUrl) -> HttpUrl:
    if (url.scheme != "https" or url.username or url.password or url.fragment
            or url.port != 443 or "." not in (url.host or "")):
        raise ValueError("Source must be an exact HTTPS page on port 443")
    return url


class Source(Input):
    key: Key
    name: ShortText
    url: Annotated[HttpUrl, AfterValidator(approved_url)]
    published_on: date | None = None
    institution_id: Key | None = None
    covers: list[Key] = Field(default_factory=list, max_length=8)


class Profile(Input):
    entry_type: ShortText
    fields: dict[Key, ShortText] = Field(min_length=1, max_length=8)
    sources: dict[Key, Annotated[list[Source], Field(min_length=1, max_length=6)]]
    field_time_semantics: dict[Key, Note] = Field(default_factory=dict, max_length=8)

    @model_validator(mode="after")
    def unique_sources(self):
        if not self.field_time_semantics.keys() <= self.fields.keys():
            raise ValueError("Time semantics must refer to configured fields")
        for sources in self.sources.values():
            if len({source.key for source in sources}) != len(sources):
                raise ValueError("Source keys must be unique within an entry")
            if len({str(source.url) for source in sources}) != len(sources):
                raise ValueError("Source URLs must be unique within an entry")
            if any(not set(source.covers) <= self.fields.keys() for source in sources):
                raise ValueError("Source coverage must refer to configured fields")
        return self


class EntryInput(Input):
    code: Key
    name: ShortText
    fields: dict[Key, Value | None] = Field(min_length=1, max_length=8)


class BatchInput(Input):
    title: ShortText
    entry_type: ShortText
    entries: list[EntryInput] = Field(min_length=10, max_length=20)

    @model_validator(mode="after")
    def unique_entries(self):
        if len({entry.code for entry in self.entries}) != len(self.entries):
            raise ValueError("Entry codes must be unique within a batch")
        return self


class Entry(EntryInput):
    id: str
    batch_id: str
    fields: dict[Key, str | None]


class Batch(BaseModel):
    id: str
    title: str
    entry_type: str
    created_at: datetime
    entries: list[Entry]
    dataset_scope: DatasetScope = "institution_official"
    is_mock_sample: bool = False


class Evidence(BaseModel):
    id: str
    source_key: str
    source_name: str
    source_url: HttpUrl
    published_on: date | None
    retrieved_at: datetime
    document_sha256: str
    excerpt: str
    value: str
    institution_id: Key | None = None
    evidence_kind: EvidenceKind = "fetched_evidence"
    evidence_tier: EvidenceTier = "C_unverified"


class ConflictVariant(BaseModel):
    value: str
    statement: str
    evidence_ids: list[str] = Field(min_length=1)


class AtomicFact(BaseModel):
    id: str
    kind: Literal["identity", "birth", "location", "kinship", "event", "sex", "other"]
    attribute: str | None = None
    original: str
    subject: str
    value: str | None = None
    fact_date: str | None = None
    location: str | None = None
    current: bool = False
    evidence_ids: list[str] = Field(default_factory=list)
    evidence_tier: EvidenceTier = "C_unverified"
    change_status: Verdict = "insufficient"
    review_status: ReviewStatus = "pending"
    risk_level: RiskLevel = "low"
    risk_flags: list[RiskFlag] = Field(default_factory=list)
    conflict_variants: list[ConflictVariant] = Field(default_factory=list)
    missing_reason: str | None = None


class Grounding(BaseModel):
    passed: bool
    unsupported_clauses: list[str] = Field(default_factory=list)


class CandidateDiff(BaseModel):
    original: str
    revised: str
    changes: list[dict[str, str]]


class CandidateInput(Input):
    action: Literal["save_edit", "request_recheck", "reject_candidate"]
    candidate_statement: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=12000)] | None = None
    rationale: Note
    reviewer: ShortText | None = None


class CandidateEvent(CandidateInput):
    id: str
    run_id: str
    field_key: str
    reviewer: str
    created_at: datetime
    grounding: Grounding | None = None
    diff: CandidateDiff | None = None
    job_id: str | None = None


GapReason = Literal["insufficient_evidence", "ambiguous_identity", "resolvable_conflict", "time_semantics"]


class EvidenceGap(Input):
    field_key: Key
    reason: GapReason
    note: Note | None = None


class AuditTrace(BaseModel):
    round: int
    supported: list[str]
    gaps: list[EvidenceGap]


class FieldResult(BaseModel):
    key: str
    label: str
    original_value: str | None
    verdict: Verdict
    evidence: list[Evidence]
    review_note: str
    evidence_tier: EvidenceTier = "C_unverified"
    change_status: Verdict | None = None
    review_status: ReviewStatus = "pending"
    risk_level: RiskLevel = "low"
    risk_flags: list[RiskFlag] = Field(default_factory=list)
    atomic_facts: list[AtomicFact] = Field(default_factory=list)
    conflict_variants: list[ConflictVariant] = Field(default_factory=list)
    candidate_statement: str | None = None
    candidate_diff: CandidateDiff | None = None
    candidate_grounding_check: Grounding | None = None

    @model_validator(mode="after")
    def compatible_status(self):
        if self.change_status is None:
            self.change_status = self.verdict
        return self


class Run(BaseModel):
    id: str
    number: int
    job_id: str
    entry_id: str
    created_at: datetime
    source_kind: SourceKind
    model_calls: int
    visited_sources: list[Source] = Field(default_factory=list)
    source_errors: dict[str, str]
    fields: list[FieldResult]
    audit_feedback: list[AuditTrace] = Field(default_factory=list)
    termination_reason: str | None = None
    model_tokens: int | None = None
    applied_experiences: list[str] = Field(default_factory=list)
    retrieval_mode: RetrievalMode | None = None
    elapsed_seconds: float | None = None
    page_visits: int | None = None
    web_visits: int | None = None
    estimated_cost: float | None = None


class Job(BaseModel):
    id: str
    batch_id: str
    status: Literal["queued", "running", "completed", "failed", "interrupted"]
    source_kind: SourceKind
    total: int
    completed: int
    created_at: datetime
    finished_at: datetime | None
    error: str | None


class ReviewInput(Input):
    outcome: Outcome
    reviewer: ShortText
    rationale: Note
    evidence_id: str | None = Field(default=None, max_length=50)
    previous_id: str | None = Field(default=None, max_length=50)
    chosen_fact_value: str | None = Field(default=None, max_length=500)


class ConfirmInput(Input):
    field_keys: list[Key] = Field(min_length=1, max_length=8)
    reviewer: ShortText
    rationale: Note


class Review(ReviewInput):
    id: str
    run_id: str
    field_key: str
    chosen_value: str | None
    decided_at: datetime


class RunDetail(Run):
    review_history: list[Review]
    candidate_history: list[CandidateEvent] = Field(default_factory=list)


class EntryDetail(Entry):
    entity_key: str | None = None
    source_row_index: int | None = None
    runs: list[RunDetail]


class Export(BaseModel):
    batch: Batch
    runs: list[RunDetail]
    exported_at: datetime
