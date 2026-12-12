import json
from copy import deepcopy
from dataclasses import asdict
from hashlib import sha256
from time import perf_counter
from types import SimpleNamespace
from typing import Callable, Literal

import httpx
from pydantic import AwareDatetime, Field, HttpUrl, JsonValue, model_validator

from .learning import Knowledge
from .models import Entry, Input, Key, Profile, SourceKind, Value, Verdict
from .verification import Model, Verifier, normalize, value_key


Arm = Literal["A0", "A1", "A2", "A3", "A4"]
ARMS: dict[Arm, tuple[Literal["v1", "v2"], bool, bool]] = {
    "A0": ("v1", False, False),
    "A1": ("v2", False, False),
    "A2": ("v2", True, False),
    "A3": ("v2", False, True),
    "A4": ("v2", True, True),
}


class PageSnapshot(Input):
    url: HttpUrl
    captured_at: AwareDatetime
    body: str
    content_type: Literal["text/plain", "text/html"] = "text/plain"
    status_code: int = Field(default=200, ge=200, le=599)

    @property
    def digest(self):
        return sha256(self.body.encode("utf-8")).hexdigest()


class GoldEvidence(Input):
    url: HttpUrl
    excerpt: str
    value: Value


class GoldField(Input):
    verdict: Verdict
    values: list[Value] = Field(default_factory=list)
    evidence: list[GoldEvidence] = Field(default_factory=list)

    @model_validator(mode="after")
    def update_requires_expected_value(self):
        if self.verdict == "update" and not self.values:
            raise ValueError("Update truth needs applicable values")
        return self


class EvalCase(Input):
    entry: Entry
    truth: dict[Key, GoldField]


class Protocol(Input):
    source_kind: SourceKind
    model_id: str
    model_parameters: dict[str, JsonValue] = Field(default_factory=dict)
    prediction_at: AwareDatetime
    learning_cutoff: AwareDatetime
    model_call_limit: int = Field(default=5, ge=3, le=7)
    entity_groups: dict[Key, str]
    profile: Profile
    snapshots: list[PageSnapshot]
    cases: list[EvalCase] = Field(min_length=1)

    @model_validator(mode="after")
    def validate_inputs(self):
        if self.learning_cutoff > self.prediction_at:
            raise ValueError("Learning cutoff must precede or equal prediction time")
        if any(page.captured_at > self.prediction_at for page in self.snapshots):
            raise ValueError("A snapshot is newer than prediction time")
        if len({case.entry.code for case in self.cases}) != len(self.cases):
            raise ValueError("Evaluation cases require distinct entry codes")
        urls = {str(page.url) for page in self.snapshots}
        if len(urls) != len(self.snapshots):
            raise ValueError("Use one frozen response per URL")
        for case in self.cases:
            if case.entry.code not in self.entity_groups:
                raise ValueError("Every test entry needs a canonical entity group")
            if case.entry.fields.keys() != self.profile.fields.keys() or case.truth.keys() != case.entry.fields.keys():
                raise ValueError("Entry, profile and gold fields must match")
            sources = {str(source.url) for source in self.profile.sources.get(case.entry.code, [])}
            if not sources <= urls:
                raise ValueError("Every eligible source needs a frozen response")
            if any(str(item.url) not in sources for field in case.truth.values() for item in field.evidence):
                raise ValueError("Gold evidence must be from an eligible source")
        return self


class ArmResult(Input):
    arm: Arm
    effective_model_call_limit: int
    fields: int
    field_accuracy: float
    conflict_precision: float | None
    conflict_recall: float | None
    conflict_f1: float | None
    evidence_validity: float | None
    evidence_recall: float | None
    wrong_update_rate: float | None
    human_corrections: int | None
    page_visits: int
    model_calls: int
    model_tokens: int | None
    elapsed_seconds: float
    failures: dict[str, str]
    terminations: dict[str, str]


class Evaluation(Input):
    lock_id: str
    source_kind: SourceKind
    model_id: str
    results: list[ArmResult]


def freeze(protocol: Protocol, knowledge: Knowledge) -> str:
    test_groups = {protocol.entity_groups[case.entry.code] for case in protocol.cases}
    test_hashes = {page.digest for page in protocol.snapshots}
    for item in [*knowledge.quality, *knowledge.experiences]:
        origin = item.origin
        group = protocol.entity_groups.get(origin.entry_code)
        if group is None or group in test_groups or test_hashes.intersection(origin.document_hashes):
            raise ValueError("Learning history overlaps testing or has no canonical entity group")
        if item.created_at > protocol.learning_cutoff or origin.source_kind != protocol.source_kind:
            raise ValueError("Learning history violates the frozen cutoff or data kind")
        if origin.entry_type != protocol.profile.entry_type:
            raise ValueError("Learning history has a different entry type")
    if any(item.quality == "revoked" for item in knowledge.quality) or any(
        item.status != "confirmed" for item in knowledge.experiences
    ):
        raise ValueError("Freeze only effective quality feedback and confirmed rules")
    payload = json.dumps(
        {"protocol": protocol.model_dump(mode="json"), "knowledge": asdict(knowledge)},
        sort_keys=True, ensure_ascii=False, separators=(",", ":"),
        default=lambda value: value.model_dump(mode="json"),
    )
    return sha256(payload.encode("utf-8")).hexdigest()


class MeasuredModel:
    def __init__(self, model: Model):
        self.model = model
        self.calls = 0
        self.tokens = 0
        self.unknown_usage = 0

    def with_structured_output(self, schema, **options):
        def invoke(messages, **kwargs):
            self.calls += 1
            self.unknown_usage += 1
            response = runnable.invoke(messages, **kwargs)
            usage = getattr(response.get("raw"), "usage_metadata", None) if isinstance(response, dict) else None
            if usage and usage.get("total_tokens") is not None:
                self.tokens += usage["total_tokens"]
                self.unknown_usage -= 1
            return response

        runnable = self.model.with_structured_output(schema, **options)

        return SimpleNamespace(invoke=invoke)


def ratio(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator else None


def evidence_key(url, excerpt: str, value: str) -> tuple[str, str, str]:
    return str(url), normalize(excerpt), value_key(value)


def evaluate(
    protocol: Protocol, knowledge: Knowledge, lock_id: str, model_factory: Callable[[str, dict[str, JsonValue]], Model],
    *, human_corrections: dict[Arm, int] | None = None,
) -> Evaluation:
    if freeze(protocol, knowledge) != lock_id:
        raise ValueError("Evaluation differs from the frozen protocol")
    recorded_corrections = human_corrections or {}
    if any(arm not in ARMS or count < 0 for arm, count in recorded_corrections.items()):
        raise ValueError("Invalid human corrections observation")
    results = [
        evaluate_arm(arm, version, memory, scoring, protocol, knowledge, model_factory, recorded_corrections.get(arm))
        for arm, (version, memory, scoring) in ARMS.items()
    ]
    return Evaluation(lock_id=lock_id, source_kind=protocol.source_kind, model_id=protocol.model_id, results=results)


def evaluate_arm(arm, version, memory, scoring, protocol, knowledge, model_factory, human_corrections) -> ArmResult:
    pages = {str(page.url): page for page in protocol.snapshots}
    visits = 0

    def fetch(request):
        nonlocal visits
        visits += 1
        if str(request.url) not in pages:
            raise AssertionError("Verification attempted to access a page outside the frozen snapshots")
        page = pages[str(request.url)]
        return httpx.Response(page.status_code, content=page.body.encode("utf-8"), headers={
            "content-type": f"{page.content_type}; charset=utf-8",
        }, extensions={"encyclopedia_snapshot_time": page.captured_at})

    started = perf_counter()
    model = MeasuredModel(model_factory(protocol.model_id, deepcopy(protocol.model_parameters)))
    fields = accurate = tp = fp = fn = valid = predicted_evidence = expected_evidence = updates = wrong_updates = 0
    failures = {}
    terminations = {}
    limit = min(protocol.model_call_limit, 5 if version == "v1" else 7)
    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        verifier = Verifier(protocol.profile, model, client, version=version)
        for case in protocol.cases:
            entry = case.entry
            adaptation = knowledge.for_entry(
                entry, protocol.profile.sources.get(entry.code, []), memory, scoring,
            ) if memory or scoring else None
            predictions = {}
            try:
                state = verifier.run(entry, limit, adaptation=adaptation)
                predictions = {field.key: field for field in state["results"]}
                terminations[entry.code] = state["termination_reason"]
            except Exception as exc:
                failures[entry.code] = type(exc).__name__
            for key, gold in case.truth.items():
                predicted = predictions.get(key)
                verdict = predicted.verdict if predicted else None
                fields += 1
                accurate += verdict == gold.verdict
                tp += verdict == gold.verdict == "conflict"
                fp += verdict == "conflict" and gold.verdict != "conflict"
                fn += verdict != "conflict" and gold.verdict == "conflict"
                expected = {evidence_key(item.url, item.excerpt, item.value) for item in gold.evidence}
                actual = {evidence_key(item.source_url, item.excerpt, item.value)
                          for item in predicted.evidence} if predicted else set()
                valid += len(actual & expected)
                predicted_evidence += len(actual)
                expected_evidence += len(expected)
                if predicted and verdict == "update":
                    updates += 1
                    values = {value_key(item.value) for item in predicted.evidence}
                    wrong_updates += gold.verdict != "update" or values != {value_key(value) for value in gold.values}
    return ArmResult(
        arm=arm, effective_model_call_limit=limit, fields=fields, field_accuracy=accurate / fields,
        conflict_precision=ratio(tp, tp + fp), conflict_recall=ratio(tp, tp + fn),
        conflict_f1=ratio(2 * tp, 2 * tp + fp + fn), evidence_validity=ratio(valid, predicted_evidence),
        evidence_recall=ratio(valid, expected_evidence), wrong_update_rate=ratio(wrong_updates, updates),
        human_corrections=human_corrections, page_visits=visits, model_calls=model.calls,
        model_tokens=model.tokens if not model.unknown_usage else None, elapsed_seconds=perf_counter() - started,
        failures=failures, terminations=terminations,
    )
