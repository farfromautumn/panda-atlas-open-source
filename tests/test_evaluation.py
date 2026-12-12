import json
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from backend.evaluation import Protocol, evaluate, freeze
from backend.learning import Experience, Knowledge, Provenance, QualityEvent
from backend.verification import Audit, ClosedAudit, Extraction, Routes


FIRST = "https://fixture-first.test/record"
ARCHIVE = "https://fixture-archive.test/record"
FIRST_DISTRICT = "Fixture Park District is East."
ARCHIVE_DISTRICT = "Fixture Park District is West."
ARCHIVE_DATE = "Fixture Park Opening date is 1960."
WHEN = "2026-06-01T00:00:00Z"


def eval_protocol():
    return Protocol.model_validate({
        "source_kind": "test_fixture", "model_id": "synthetic-model",
        "model_parameters": {"temperature": 0, "max_output_tokens": 900},
        "prediction_at": WHEN, "learning_cutoff": WHEN, "model_call_limit": 7,
        "entity_groups": {"holdout": "entity-test", "learn": "entity-train"},
        "profile": {
            "entry_type": "fixture", "fields": {"date": "Opening date", "district": "District"},
            "sources": {"holdout": [
                {"key": "first", "name": "Fixture A", "url": FIRST},
                {"key": "archive", "name": "Fixture B", "url": ARCHIVE},
            ]},
        },
        "snapshots": [
            {"url": FIRST, "captured_at": WHEN, "body": FIRST_DISTRICT},
            {"url": ARCHIVE, "captured_at": WHEN, "body": f"{ARCHIVE_DISTRICT}\n{ARCHIVE_DATE}"},
        ],
        "cases": [{
            "entry": {
                "id": "test_entry", "batch_id": "test_batch", "code": "holdout", "name": "Fixture Park",
                "fields": {"date": "1950", "district": "North"},
            },
            "truth": {
                "date": {"verdict": "update", "values": ["1960"], "evidence": [
                    {"url": ARCHIVE, "excerpt": ARCHIVE_DATE, "value": "1960"},
                ]},
                "district": {"verdict": "conflict", "values": ["East", "West"], "evidence": [
                    {"url": FIRST, "excerpt": FIRST_DISTRICT, "value": "East"},
                    {"url": ARCHIVE, "excerpt": ARCHIVE_DISTRICT, "value": "West"},
                ]},
            },
        }],
    })


def eval_knowledge():
    origin = Provenance(
        entry_code="learn", entry_type="fixture", source_kind="test_fixture", run_id="seed_run",
        field_key="date", review_id="seed_review", document_hashes=["unrelated-synthetic-seed"],
    )
    date = datetime(2026, 4, 1, tzinfo=UTC)
    feedback = QualityEvent(
        id="rating", origin=origin, evidence_id="seed_evidence", source_id="host:fixture-first.test", quality="invalid",
        created_at=date, reviewer="Fixture reviewer", rationale="Fixture evidence quality",
    )
    experience = Experience(
        id="memory", version=2, status="confirmed", origin=origin, created_at=date,
        proposal={
            "run_id": origin.run_id, "field_key": origin.field_key, "review_id": origin.review_id,
            "error_type": "date_semantics", "scenario": "opening records", "rule": "Prioritize archive dates.",
            "correction": "Only a locally stored synthetic example.", "keywords": ["fixture"],
        },
        decision={"outcome": "confirmed", "expected_version": 1, "reviewer": "Fixture reviewer", "rationale": "Reviewed"},
    )
    return Knowledge(quality=(feedback,), experiences=(experience,))


class ExperimentModel:
    def __init__(self):
        self.prompts = []

    def with_structured_output(self, schema, **_options):
        def invoke(messages, **_config):
            data = json.loads(messages[1][1])
            self.prompts.append((schema, data))
            if schema is Routes:
                if data.get("findings"):
                    result = Routes(sources=[])
                elif data.get("confirmed_rules") and not data.get("requested_gaps"):
                    result = Routes(sources=["archive"])
                else:
                    result = Routes(sources=[data["available_sources"][0]["key"]])
            elif schema is Extraction:
                quotes = []
                for passage, text in data["passages"].items():
                    value = {FIRST_DISTRICT: "East", ARCHIVE_DISTRICT: "West", ARCHIVE_DATE: "1960"}[text]
                    quotes.append({"field": "date" if value == "1960" else "district",
                                   "passage": passage, "excerpt": text, "value": value})
                result = Extraction(quotes=quotes)
            else:
                selected = [item["id"] for item in data["candidates"]]
                if schema is Audit:
                    result = Audit(supported=selected)
                else:
                    assert schema is ClosedAudit
                    districts = {item["value"] for item in data["candidates"] if item["field"] == "district"}
                    gaps = [{"field_key": "district", "reason": "resolvable_conflict"}] if len(districts) < 2 else []
                    result = ClosedAudit(supported=selected, gaps=gaps)
            return {"parsed": result, "raw": SimpleNamespace(usage_metadata={"total_tokens": 10}), "parsing_error": None}

        return SimpleNamespace(invoke=invoke)


def test_frozen_ablation_uses_all_arms_and_reports_fixture_metrics():
    protocol, knowledge = eval_protocol(), eval_knowledge()
    models = []

    def factory(model_id, parameters):
        assert model_id == "synthetic-model"
        assert parameters == {"temperature": 0, "max_output_tokens": 900}
        model = ExperimentModel()
        models.append(model)
        return model

    run = evaluate(protocol, knowledge, freeze(protocol, knowledge), factory, human_corrections={"A0": 2})
    assert run.source_kind == "test_fixture"
    by_arm = {row.arm: row for row in run.results}
    assert list(by_arm) == ["A0", "A1", "A2", "A3", "A4"]
    baseline = by_arm["A0"]
    assert baseline.effective_model_call_limit == 5 and baseline.field_accuracy == 0
    assert baseline.wrong_update_rate == 1 and baseline.evidence_recall == pytest.approx(1 / 3)
    assert baseline.human_corrections == 2
    for name in ("A1", "A2", "A3", "A4"):
        row = by_arm[name]
        assert row.effective_model_call_limit == 7 and row.field_accuracy == 1
        assert row.conflict_precision == row.conflict_recall == row.conflict_f1 == 1
        assert row.evidence_validity == row.evidence_recall == 1
        assert row.wrong_update_rate == 0 and row.human_corrections is None
        assert (row.page_visits, row.model_calls, row.model_tokens) == (2, 6, 60)
        assert not row.failures
    first_prompts = [model.prompts[0][1] for model in models]
    assert ["confirmed_rules" in data for data in first_prompts] == [False, False, True, False, True]
    assert ["quality_priority" in data["available_sources"][0] for data in first_prompts] == [False, False, False, True, True]
    locked = freeze(protocol, knowledge)
    common = protocol.model_copy(update={"model_call_limit": 5})
    assert all(row.effective_model_call_limit == 5 for row in evaluate(common, knowledge, freeze(common, knowledge), factory).results)
    with pytest.raises(ValueError, match="frozen protocol"):
        evaluate(common, knowledge, locked, factory)


def test_freeze_rejects_alias_overlap_document_overlap_and_future_feedback():
    protocol, knowledge = eval_protocol(), eval_knowledge()
    alias_leak = protocol.model_copy(update={"entity_groups": {"holdout": "same", "learn": "same"}})
    with pytest.raises(ValueError, match="overlaps"):
        freeze(alias_leak, knowledge)
    feedback = knowledge.quality[0]
    duplicate = feedback.model_copy(update={"origin": feedback.origin.model_copy(update={
        "document_hashes": [protocol.snapshots[0].digest],
    })})
    with pytest.raises(ValueError, match="overlaps"):
        freeze(protocol, Knowledge(quality=(duplicate,)))
    future = feedback.model_copy(update={"created_at": datetime(2026, 7, 1, tzinfo=UTC)})
    with pytest.raises(ValueError, match="cutoff"):
        freeze(protocol, Knowledge(quality=(future,)))
