import re
import unicodedata
from collections import defaultdict
from difflib import SequenceMatcher
from hashlib import sha256
from typing import Literal
from uuid import uuid4

from pydantic import Field, HttpUrl, computed_field, model_validator

from .models import (
    AtomicFact, CandidateDiff, ConflictVariant, DatasetScope, Evidence, EvidenceTier, FieldResult, Grounding, Input,
    RetrievalMode, RiskFlag, Verdict,
)


TIER_RULE_STATUS = "draft_pending_confirmation"
DATE = re.compile(r"(?<!\d)((?:18|19|20)\d{2})(?:[-年/](\d{1,2})(?:[-月/](\d{1,2})日?)?月?|年)?(?!\d)")
STUDBOOK = re.compile(r"(?:谱[系係](?:号|编号)?|studbook)\s*[：:#号-]?\s*([A-Za-z]*\d{2,12})", re.I)
NAMED = re.compile(r"(?:对应主体|主体|名称(?:为)?|名为|对应名字|记为个体)\s*[：:=]?\s*([\u3400-\u9fffA-Za-z][\u3400-\u9fffA-Za-z ·-]{0,30})")
SEX = re.compile(r"雌性|雄性|雌(?:性)?(?=[。；，、\s]|$)|雄(?:性)?(?=[。；，、\s]|$)")
LOCATION = re.compile(r"(出生于|迁至|迁往|迁入|转入|移至|现居(?:于)?|目前(?:居住|生活)在|居住于)\s*[：:]?\s*(.{1,80})")
COORDINATES = re.compile(r"经纬度|精确地理位置|具体野外观测点位|(?:经度|纬度|北纬|南纬|东经|西经)\s*[:：]?\s*[-+]?\d|\b[-+]?\d{1,3}\.\d{3,}\s*[,，]\s*[-+]?\d{1,3}\.\d{3,}|(?:观测点|洞穴|栖息点|巢穴).{0,12}(?:坐标|详细地址|门牌)")
PRIVATE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)|(?:未成年人|未成年|农户).{0,18}(?:姓名|名叫|身份|住址|电话|联系方式|身份证|为[\u4e00-\u9fff]{2,4})|(?:未成年人|农户)\s*[张王李赵刘陈杨黄周吴郑孙]某|(?:姓名|身份证|联系方式).{0,18}(?:未成年人|农户)", re.S)
SPLIT = re.compile(r"[；;。！？!?\n]+|(?<!\d)[，,](?!\d)|[，,](?=(?:18|19|20)\d{2})|(?:并于|并在|随后于|后于)(?=(?:18|19|20)\d{2})")
KINSHIP = re.compile(r"(生母|母亲|生父|父亲|后代|亲属|幼崽|父系|伴侣)\s*(?:为|是|[:：])?\s*([\u3400-\u9fffA-Za-z][\u3400-\u9fffA-Za-z ·-]{0,30})")
EVENT = re.compile(r"野外放归|放归|获救|救助|去世|死亡|获奖|繁育|产下|被发现|转运")


class PandaEntity(Input):
    id: str
    name: str = Field(min_length=1, max_length=120)
    studbook_id: str | None = Field(default=None, max_length=24)
    aliases: list[str] = Field(default_factory=list, max_length=20)
    tier_label: str | None = None

    @computed_field
    @property
    def entity_key(self) -> str:
        return self.id


class EncyclopediaStatement(Input):
    id: str
    entity_id: str
    category: str = Field(min_length=1, max_length=120)
    original_statement: str = Field(min_length=1, max_length=12000)
    ledger_status: str | None = None
    ledger_reason: str | None = None
    ledger_source: str | None = None
    as_of: str | None = None
    source_sheet: str
    source_row_index: int = Field(ge=1)
    raw_row: dict[str, str | int | float | bool | None]
    atomic_facts: list[AtomicFact]


class DomainBatch(Input):
    dataset_scope: DatasetScope
    is_mock_sample: bool
    entities: list[PandaEntity]
    statements: list[EncyclopediaStatement]
    tier_rule_status: Literal["draft_pending_confirmation"] = TIER_RULE_STATUS

    @model_validator(mode="after")
    def demo_label(self):
        if self.is_mock_sample != (self.dataset_scope == "public_demo"):
            raise ValueError("Demo data requires both public_demo and is_mock_sample")
        return self


class TierRules(Input):
    tier_rule_status: Literal["draft_pending_confirmation"] = TIER_RULE_STATUS
    allow_inferred: bool = True
    require_publication_date_for_a: bool = False
    authoritative_trust_labels: list[str] = Field(default_factory=lambda: ["authoritative"])

    def grade(self, evidence: Evidence, trust: str, direct: bool) -> EvidenceTier:
        if evidence.evidence_kind == "search_snippet" or not evidence.id or not evidence.excerpt or not evidence.retrieved_at:
            return "C_unverified"
        if (direct and evidence.evidence_kind == "fetched_evidence" and trust in self.authoritative_trust_labels
                and (evidence.published_on or not self.require_publication_date_for_a)):
            return "A_verified"
        return "B_inferred" if self.allow_inferred else "C_unverified"


class TrustedSource(Input):
    domain: str = Field(pattern=r"^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z][a-z0-9-]*$")
    name: str = Field(min_length=1, max_length=120)
    trust_tier: str = Field(default="supporting", max_length=40)
    authorized: bool = False
    dataset_scope: DatasetScope = "institution_official"
    is_mock_sample: bool = False


class VerifyOptions(Input):
    retrieval_mode: RetrievalMode = "fixed_sources"
    model_decomposition: bool = False


class CandidateInput(Input):
    action: str = Field(pattern=r"^(save_edit|request_recheck|reject_candidate)$")
    candidate_statement: str | None = Field(default=None, min_length=1, max_length=12000)
    rationale: str = Field(min_length=1, max_length=500)
    reviewer: str | None = Field(default=None, min_length=1, max_length=120)


def normalized(text: str) -> str:
    return unicodedata.normalize("NFKC", " ".join(text.split())).casefold()


def normalized_name(text: str) -> str:
    return re.sub(r"[\W_]+", "", normalized(text))


def date_iso(text: str | None) -> str | None:
    if not text:
        return None
    match = DATE.search(text)
    if not match:
        return None
    year, month, day = match.groups()
    try:
        from datetime import date

        date(int(year), int(month or 1), int(day or 1))
    except ValueError:
        return None
    return year + (f"-{int(month):02}" if month else "") + (f"-{int(day):02}" if day else "")


def clauses(text: str) -> list[str]:
    return [item.strip(" ：:") for item in SPLIT.split(text) if item.strip(" ：:")]


def risk_flags(text: str) -> list[RiskFlag]:
    result: list[RiskFlag] = []
    if PRIVATE.search(text):
        result.append("sensitive_identity_pii")
    if COORDINATES.search(text):
        result.append("sensitive_precise_location")
    return result


def names_for(entity: PandaEntity) -> set[str]:
    return {normalized_name(name) for name in (entity.name, *entity.aliases) if normalized_name(name)}


def named_identity(text: str) -> str | None:
    match = NAMED.search(text)
    if not match:
        return None
    return re.split(r"的谱系|谱系|出生|性别|现居", match[1])[0].strip() or None


def classify(clause: str, entity: PandaEntity, ordinal: int) -> AtomicFact:
    when = date_iso(clause)
    book, place, sex = STUDBOOK.search(clause), LOCATION.search(clause), SEX.search(clause)
    kind = "other"
    value, location = normalized(clause), None
    attribute = None
    current = bool(re.search(r"现居|目前|截至|最新", clause))
    if book or named_identity(clause):
        kind = "identity"
        value = named_identity(clause) or (book[1] if book else clause)
    elif sex:
        kind, value = "sex", sex[0][0] + "性"
    elif place and place[1] != "出生于":
        kind = "location"
        location = re.split(r"并于|期间|之后", place[2])[0].strip()
        value = location
    elif "出生" in clause:
        kind = "birth"
        value = when or (place[2].strip() if place else clause)
        location = place[2].strip() if place else None
    elif kinship := KINSHIP.search(clause):
        kind = "kinship"
        attribute = {"生母": "母亲", "生父": "父亲"}.get(kinship[1], kinship[1])
        value = kinship[2].strip()
    elif event := EVENT.search(clause):
        kind = "event"
        attribute = {"获救": "救助", "死亡": "去世", "野外放归": "放归"}.get(event[0], event[0])
        value = when or clause
    elif when or "事件" in clause:
        kind = "event"
    flags = risk_flags(clause)
    claimed_name = named_identity(clause)
    if (book and entity.studbook_id and book[1].casefold() == entity.studbook_id.casefold() and claimed_name
            and normalized_name(claimed_name) not in names_for(entity)):
        flags.append("studbook_name_conflict")
    return AtomicFact(
        id=str(ordinal), kind=kind, attribute=attribute, original=clause, subject=entity.name, value=value, fact_date=when,
        location=location, current=current, risk_flags=flags, risk_level="mandatory_human_review" if flags else "low",
    )


def decompose(text: str, entity: PandaEntity, parts: list[str] | None = None) -> list[AtomicFact]:
    pieces = clauses(text)
    if parts and "".join(normalized(item) for item in clauses("；".join(parts))) == "".join(
        normalized(item) for item in pieces
    ):
        pieces = clauses("；".join(parts))
    return [classify(clause, entity, i) for i, clause in enumerate(pieces, 1)]


def time_matches(left: str | None, right: str | None) -> bool:
    return bool(left and right and (left.startswith(right) or right.startswith(left)))


def candidate_grounding_check(original: str, candidate: str, evidence: list[Evidence]) -> Grounding:
    allowed = {normalized(item) for item in clauses(original)}
    for item in evidence:
        if item.evidence_kind != "search_snippet" and item.evidence_tier != "C_unverified" and item.id:
            allowed.update(normalized(part) for part in clauses(item.excerpt))
    unsupported = [part for part in clauses(candidate) if normalized(part) not in allowed]
    return Grounding(passed=bool(clauses(candidate)) and not unsupported, unsupported_clauses=unsupported)


def candidate_diff(original: str, candidate: str) -> CandidateDiff:
    before, after = clauses(original), clauses(candidate)
    changes = [
        {"operation": tag, "before": "；".join(before[i:j]), "after": "；".join(after[k:l])}
        for tag, i, j, k, l in SequenceMatcher(a=before, b=after, autojunk=False).get_opcodes() if tag != "equal"
    ]
    return CandidateDiff(original=original, revised=candidate, changes=changes)


def evidence_for_fact(fact: AtomicFact, entity: PandaEntity, item: Evidence, homonym: bool) -> list[tuple[str, str, str | None, bool]]:
    page = normalized_name(item.excerpt)
    book = STUDBOOK.search(item.excerpt)
    explicit_name = named_identity(item.excerpt)
    names = names_for(entity)
    same_book = bool(book and entity.studbook_id and book[1].casefold() == entity.studbook_id.casefold())
    if (homonym and not same_book) or (book and entity.studbook_id and not same_book):
        return []
    if not (same_book or any(name in page for name in names)):
        return []
    if same_book and explicit_name and normalized_name(explicit_name) not in names:
        return [(explicit_name, item.excerpt, None, True)] if fact.kind == "identity" else []
    observations = []
    for part in clauses(item.excerpt):
        found = classify(part, entity, 0)
        if fact.kind != found.kind:
            continue
        if fact.kind == "identity" and not book and not explicit_name:
            continue
        if fact.kind == "location":
            if fact.current and not found.current:
                continue
            if not fact.current and (found.current or (fact.fact_date and not time_matches(fact.fact_date, found.fact_date))):
                continue
        if fact.kind == "event" and fact.attribute:
            if fact.attribute != found.attribute or (fact.fact_date and found.fact_date and fact.fact_date[:4] != found.fact_date[:4]):
                continue
        elif fact.kind == "kinship" and fact.attribute in {"母亲", "父亲"}:
            if fact.attribute != found.attribute:
                continue
        elif fact.kind in {"other", "kinship", "event"} and normalized(part) != normalized(fact.original):
            continue
        observations.append((found.value or part, part, found.fact_date, False))
    return observations


def evaluate_statement(
    statement: EncyclopediaStatement, entity: PandaEntity, evidence: list[Evidence], *,
    homonym: bool = False, identity_conflict: bool = False, facts: list[AtomicFact] | None = None,
) -> FieldResult:
    revised = []
    results = []
    facts = facts or statement.atomic_facts
    for fact in facts:
        groups: dict[str, list[tuple[Evidence, str, str, str | None]]] = defaultdict(list)
        flags: set[RiskFlag] = set(fact.risk_flags)
        if identity_conflict:
            flags.add("studbook_name_conflict")
        refs = []
        for item in evidence:
            if item.evidence_kind == "search_snippet":
                continue
            for value, text, when, contradicts_identity in evidence_for_fact(fact, entity, item, homonym):
                if item.id not in refs:
                    refs.append(item.id)
                if contradicts_identity:
                    flags.add("studbook_name_conflict")
                flags.update(risk_flags(text))
                if item.evidence_tier != "C_unverified":
                    groups[normalized(value)].append((item, value, text, when))
        if fact.kind in {"sex", "location"} and (fact.kind == "sex" or fact.current):
            dated_corrections = [
                (when, key) for key, rows in groups.items() for _, _, text, when in rows
                if when and re.search(r"鉴定|更正|确认|最新|目前|现居", text)
            ]
            if dated_corrections:
                recent = max(when for when, _ in dated_corrections)
                groups = {key: rows for key, rows in groups.items()
                          if any(not row[3] or row[3] >= recent for row in rows)}
        variants = [
            ConflictVariant(value=rows[0][1], statement=rows[0][2],
                            evidence_ids=list(dict.fromkeys(row[0].id for row in rows)))
            for rows in groups.values()
        ]
        tier: EvidenceTier = "C_unverified"
        status: Verdict = "insufficient"
        reason, new_text = "no_verified_body_evidence", fact.original
        if len(variants) > 1:
            flags.add("multi_version_conflict")
            status, reason = "conflict", "competing_evidence"
        elif "studbook_name_conflict" in flags and fact.kind == "identity":
            status, reason = "conflict", "studbook_name_conflict"
        elif "studbook_name_conflict" in flags:
            reason = "entity_identity_unresolved"
        elif groups:
            rows, = groups.values()
            tier = min(row[0].evidence_tier for row in rows)
            same = normalized(fact.value or "") == normalized(rows[0][1])
            status, reason = ("unchanged" if same else "update"), None
            if not same and not flags:
                new_text = rows[0][2]
        if status == "conflict" and groups:
            tier = min(row[0].evidence_tier for rows in groups.values() for row in rows)
        level = "mandatory_human_review" if flags else (
            "high" if status == "update" and fact.kind in {"identity", "birth"} else
            "medium" if status in {"insufficient", "update"} else "low"
        )
        revised.append(new_text)
        results.append(fact.model_copy(update={
            "evidence_ids": refs, "evidence_tier": tier,
            "change_status": status, "risk_flags": sorted(flags),
            "risk_level": level,
            "conflict_variants": variants if status == "conflict" else [], "missing_reason": reason,
        }))
    flags = sorted({flag for atom in results for flag in atom.risk_flags})
    statuses = {atom.change_status for atom in results}
    overall: Verdict = next((key for key in ("conflict", "update", "insufficient", "unchanged") if key in statuses), "insufficient")
    updated = any(before.original != after for before, after in zip(facts, revised))
    candidate = "；".join(revised) + "。" if updated and overall != "conflict" and not flags else None
    grounding = candidate_grounding_check(statement.original_statement, candidate, evidence) if candidate else None
    levels = ("mandatory_human_review", "high", "medium", "low")
    risk_level = next((level for level in levels if any(fact.risk_level == level for fact in results)), "low")
    return FieldResult(
        key="statement", label=statement.category, original_value=statement.original_statement, verdict=overall,
        change_status=overall, evidence_tier=min((item.evidence_tier for item in results), default="C_unverified"),
        evidence=evidence, review_note="红线需要人工复核" if flags else "按公开证据及事实时点核验",
        risk_flags=flags, risk_level=risk_level,
        atomic_facts=results, conflict_variants=[variant for fact in results for variant in fact.conflict_variants],
        candidate_statement=candidate if grounding and grounding.passed else None,
        candidate_diff=candidate_diff(statement.original_statement, candidate) if grounding and grounding.passed else None,
        candidate_grounding_check=grounding,
    )


def statement_id(sheet: str, row: int) -> str:
    return sha256(f"{sheet}:{row}".encode()).hexdigest()[:24]


def new_entity(name: str, studbook_id: str | None, aliases: list[str], tier: str | None) -> PandaEntity:
    return PandaEntity(id=uuid4().hex, name=name, studbook_id=studbook_id, aliases=aliases, tier_label=tier)
