"""Deterministic, published-only derivation of the public panda encyclopedia.

Everything in this module is computed from the local institution baseline plus
explicitly approved / published workbench revisions. No LLM calls, no pending
candidates, no rejected items, and no inferred facts beyond the textual
evidence quoted in ``evidence_excerpt``.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
from collections import Counter, defaultdict
from datetime import date, datetime
from pathlib import Path

from .institution_directory import resolve_country, resolve_official_url, resolve_province
from .miniprogram_publications import Publications
from .miniprogram_workbench import approved_updates

MEDIA_FILENAME = re.compile(r"^[a-f0-9]{24}(?:[a-f0-9]{8})?\.jpg$")
ATLAS_MEDIA_FILENAME = re.compile(r"^[a-f0-9]{24,36}\.jpg$")
VIDEO_FILENAME = re.compile(r"^[a-f0-9]{32}\.mp4$")
YEAR = re.compile(r"(?<!\d)(19\d{2}|20\d{2})(?!\d)")
LEADING_DATE = re.compile(r"^\s*(?P<y>\d{4})(?:[-年](?P<m>\d{1,2})(?:[-月](?P<d>\d{1,2})日?)?)?")
SENT_SPLIT = re.compile(r"[。；;！!？?\n]+")
DEATH_CUES_RE = re.compile(r"去世|离世|逝世|病逝|病故|夭折|不幸死亡|回归喵星|去往潘达星|回到潘达星")
RELATIVE_DEATH_CONTEXT_RE = re.compile(
    r"父亲|母亲|爸爸|妈妈|哥哥|弟弟|姐姐|妹妹|双胞胎|龙凤胎|孩子|幼仔|幼崽|崽崽|长子|次子|女儿|儿子|配偶|姨妈|祖母|外婆|姥姥|失去孩子|产下|生下|育有"
)
PARENS_RE = re.compile(r"（[^（）]*）|\([^()]*\)")
BIO_SECTION_RE = re.compile(
    r"^(家庭情况|外貌特征|生活习惯|性格特点|名字由来|成长经历|主要经历|基本情况|人物评价|荣誉记录)[：:]\s*(.*)$"
)
AREA_TYPE_LABELS = {"1": "动物园", "2": "熊猫村", "3": "友好社区", "4": "熊猫天堂"}
CLAUSE_SPLIT = re.compile(r"[，,、/]+")
PARENT_ROLES = [("父亲", "father"), ("爸爸", "father"), ("母亲", "mother"), ("妈妈", "mother")]
SIB_ROLES = ["兄弟姐妹", "双胞胎哥哥", "双胞胎弟弟", "双胞胎姐姐", "双胞胎妹妹",
             "同胞哥哥", "同胞弟弟", "同胞姐姐", "同胞妹妹",
             "兄弟", "姐妹", "哥哥", "弟弟", "姐姐", "妹妹"]
CHILD_ROLES = ["子女", "孩子", "儿子", "女儿"]
BIRTH_TWINS = ["龙凤胎", "双胞胎"]
ALL_ROLES = [role for role, _ in PARENT_ROLES] + SIB_ROLES + CHILD_ROLES + BIRTH_TWINS
ROLE_RE = re.compile("|".join(sorted({re.escape(role) for role in ALL_ROLES}, key=len, reverse=True)))
BIRTH_VERBS = ("生", "产", "育", "诞")
STOP_WORDS = ("不详", "未知", "未详", "不明", "待考", "无记录")
REL_WORDS = ("孩子", "子女", "父亲", "母亲", "爸爸", "妈妈", "配偶", "老婆", "丈夫", "儿子", "女儿")
COMPANION_MARKS = ("并称", "同住", "同框", "一起", "共同", "相伴", "玩耍", "齐名", "组合")
GENERIC_CUB_WORDS = ("宝宝", "宝贝", "幼仔", "幼崽", "双胞胎", "龙凤胎")
OPEN_PARENS = "（("
CLOSE_PARENS = "）)"
STRIP_LIST_LEAD = re.compile(r"^(?:有|育有|包括|分别是|分别为|是|叫|名为|大熊猫|熊猫|等)+")
GENDER_LABELS = {"雌性": "female", "雄性": "male", "0": "female", "1": "male"}

_CACHE = {}
_CACHE_LOCK = threading.Lock()


def _normalize_date(value):
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    try:
        if len(text) >= 10:
            return date.fromisoformat(text[:10]).isoformat()
        if re.fullmatch(r"\d{4}-\d{2}", text):
            return text
        if re.fullmatch(r"\d{4}", text):
            return text
    except ValueError:
        return None
    return None


def _match_date(text):
    found = LEADING_DATE.match(text or "")
    if not found:
        return None
    year = found.group("y")
    month = found.group("m")
    day = found.group("d")
    if day and month:
        return _normalize_date(f"{year}-{int(month):02d}-{int(day):02d}")
    if month:
        return f"{year}-{int(month):02d}"
    return year


FOOTNOTE_RE = re.compile(r"\[(?:\d+(?:[-–,，]\d+)*)\]\s*")


def _strip_footnotes(text):
    return FOOTNOTE_RE.sub("", text or "").strip()


def _date_key(value):
    if not value:
        return (9, 0, 0, 0, 0)
    parts = value.split("-")
    numbers = [int(part) if part.isdigit() else 0 for part in parts[:3]]
    numbers += [0] * (3 - len(numbers))
    year, month, day = numbers
    # Within one year, exact days rank before month-only and year-only summaries.
    precision = 0 if day else (1 if month else 2)
    return (0, year, precision, month, day)


def _load_rows(store):
    with store.connect() as db:
        exists = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_pandas'").fetchone()
        if not exists:
            return []
        # Research can update the working record before a separate publication decision.
        # Import and rebuild can preserve working fields. Use the latest institutional
        # snapshot before the first workbench revision.
        versions = {
            row["id"]: json.loads(row["data"])
            for row in db.execute("""
                WITH actions AS (
                    SELECT id, version,
                        json_extract(data, '$.action') IN ('seed', 'baseline_rebuild') AS institutional
                    FROM research_panda_versions
                ), first_workbench AS (
                    SELECT id, MIN(version) AS version FROM actions
                    WHERE institutional IS NOT TRUE
                    GROUP BY id
                ), baseline AS (
                    SELECT a.id, MAX(a.version) AS version FROM actions AS a
                    LEFT JOIN first_workbench AS w USING (id)
                    WHERE a.institutional AND (w.version IS NULL OR a.version < w.version)
                    GROUP BY a.id
                )
                SELECT v.id, v.data FROM research_panda_versions AS v
                JOIN baseline USING (id, version)
            """)
        }
        rows = []
        for row in db.execute("SELECT data FROM research_pandas"):
            record = json.loads(row[0])
            baseline = versions.get(record.get("id"))
            if baseline:
                snapshot = baseline.get("structured_snapshot") or {}
                for field in ("name", "studbook_id", "aliases", "gender", "current_location",
                              "birth_date", "location_history", "state_valid_from", "events"):
                    if field in snapshot:
                        record[field] = snapshot[field]
                record["base_summary"] = snapshot.get("base_summary") or ""
                record["summary"] = (record["base_summary"] if "base_summary" in snapshot
                                     else baseline.get("summary") or "")
                record["updated_at"] = baseline.get("created_at") or record.get("created_at")
            elif (record.get("version") or 1) > 1:
                # A versioned working copy with no known public baseline cannot be projected safely.
                continue
            rows.append(record)
        return rows


def _merged_records(store):
    rows = _load_rows(store)
    approved = approved_updates(store)
    publications = Publications(store)
    events = publications.latest_state()
    records = []
    for raw in rows:
        if not isinstance(raw, dict):
            continue
        legacy = (raw.get("legacy_panda_id") or "").strip()
        if not legacy:
            continue
        record = dict(raw)
        update = approved.get(legacy)
        event_fields = set(events.get(legacy, {}))
        if update:
            if update.get("area_name"):
                record["current_location"] = update["area_name"]
            if "birthday" not in event_fields and update.get("birthday"):
                record["birth_date"] = update["birthday"]
            if "gender" not in event_fields and update.get("gender"):
                record["gender"] = update["gender"]
            record["_approved_biography"] = list(update.get("biography") or [])
            record["_approved_updated_at"] = update.get("updated_at")
        published_fields = {field: item["value"] for field, item in events.get(legacy, {}).items()}
        if published_fields.get("birthday"):
            record["birth_date"] = published_fields["birthday"]
        if published_fields.get("gender") in {"0", "1"}:
            record["gender"] = published_fields["gender"]
        moment = max(
            filter(None, [
                record.get("_approved_updated_at"),
                *(event.get("created_at") for event in events.get(legacy, {}).values()),
            ]),
            key=str,
            default=None,
        )
        record["_updated_at"] = moment or record.get("updated_at")
        records.append(record)
    return records


def _gender_label(record):
    value = (record.get("gender") or "").strip()
    if value in ("雌性", "雄性"):
        return value
    return {"0": "雌性", "1": "雄性"}.get(value)


def _date_parts(value: str | None) -> tuple[int, int | None, int | None] | None:
    norm = _normalize_date(value)
    if not norm:
        return None
    parts = [int(part) for part in norm.split("-") if part.isdigit()]
    if not parts:
        return None
    return (
        parts[0],
        parts[1] if len(parts) > 1 else None,
        parts[2] if len(parts) > 2 else None,
    )


def _life_status(record, enrichment=None):
    if (record.get("die_time") or "").strip():
        return "deceased"
    enrich = enrichment or {}
    if str(enrich.get("area_type") or "").strip() == "4":
        return "deceased"

    birth_parts = _date_parts(record.get("birth_date"))
    if birth_parts and birth_parts[0] <= 1990:
        return "unknown"

    location = (record.get("current_location") or "").strip() or (enrich.get("region_name") or "").strip()
    if not birth_parts and not location:
        return "unknown"

    subject_name = (record.get("name") or "").strip()
    subject_tokens = tuple(tok for tok in (subject_name, *(record.get("aliases") or [])) if tok and len(tok) >= 2)
    texts = (
        enrich.get("biography"),
        record.get("summary"),
        record.get("base_summary"),
        enrich.get("grow_history"),
        record.get("grow_history"),
    )
    for text in texts:
        if not isinstance(text, str) or not text.strip():
            continue
        for sentence in SENT_SPLIT.split(text):
            cleaned = PARENS_RE.sub("", sentence).strip()
            if not cleaned:
                continue
            if "档案记录缺失" in cleaned:
                return "unknown"
            match = DEATH_CUES_RE.search(cleaned)
            if not match:
                continue
            if RELATIVE_DEATH_CONTEXT_RE.search(cleaned):
                continue
            prefix = cleaned[:match.start()]
            if (
                re.match(r"^\s*于?\s*\d{4}", cleaned)
                or any(marker in prefix for marker in ("他", "她", "它", "最终"))
                or any(token in prefix for token in subject_tokens)
            ):
                return "unknown"

    return "living"


def _age_label(birth_date: str | None, death_date: str | None, status: str, *, today: date | None = None) -> str | None:
    if status == "unknown":
        return None
    birth = _date_parts(birth_date)
    if not birth:
        return None
    if status == "deceased":
        death = _date_parts(death_date)
        if not death:
            return None
        y2, m2, d2 = death
        prefix = "享年 "
    else:
        ref = today or date.today()
        y2, m2, d2 = ref.year, ref.month, ref.day
        prefix = ""
    y1, m1, d1 = birth
    years = y2 - y1
    if m1 is not None and m2 is not None:
        if d1 is not None and d2 is not None:
            if (m2, d2) < (m1, d1):
                years -= 1
        elif m2 < m1:
            years -= 1
    if years < 0:
        return None
    if years == 0:
        return f"{prefix}不足 1 岁" if prefix else "不足 1 岁"
    return f"{prefix}{years} 岁"


def _split_biography_sections(text: str | None) -> list[dict[str, str]]:
    if not text or not isinstance(text, str):
        return []
    sections: list[dict[str, str]] = []
    current_title: str | None = None
    buffer: list[str] = []
    has_explicit_heading = False

    def flush():
        nonlocal buffer
        body = "\n".join(line for line in buffer if line).strip()
        if body:
            sections.append({"title": current_title or "基本情况", "body": body})
        buffer = []

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = BIO_SECTION_RE.match(line)
        if match:
            flush()
            has_explicit_heading = True
            current_title = match.group(1).strip()
            rest = match.group(2).strip()
            if rest:
                buffer.append(rest)
        else:
            buffer.append(line)
    flush()
    if not has_explicit_heading and len(sections) <= 1:
        return []
    return sections


def _institution_bucket(record):
    return (record.get("current_location") or "").strip() or None


class KinshipExtractor:
    def __init__(self, records):
        self.by_legacy = {record["legacy_panda_id"]: record for record in records}
        self.token_index = defaultdict(set)
        for record in records:
            for token in [record.get("name"), *(record.get("aliases") or [])]:
                token = (token or "").strip()
                if token:
                    self.token_index[token].add(record["legacy_panda_id"])
        self.tokens = sorted((token for token in self.token_index if len(token) >= 2),
                             key=len, reverse=True)
        self.token_prefixes = defaultdict(list)
        for index, token in enumerate(self.tokens):
            self.token_prefixes[token[:2]].append(index)
        self._subject_cache = {}

    def gender_of(self, legacy):
        return GENDER_LABELS.get((self.by_legacy[legacy].get("gender") or "").strip(), "")

    def resolve(self, token, want_gender=None):
        ids = self.token_index.get(token)
        if not ids:
            return None
        if len(ids) == 1:
            return next(iter(ids))
        if want_gender:
            gendered = [legacy for legacy in ids if self.gender_of(legacy) == want_gender]
            if len(gendered) == 1:
                return gendered[0]
        return None

    def subject_tokens(self, subject):
        if subject in self._subject_cache:
            return self._subject_cache[subject]
        record = self.by_legacy[subject]
        tokens = {record.get("name") or "", *(record.get("aliases") or [])}
        tokens = {token.strip() for token in tokens
                  if token and token.strip() and self.token_index.get(token.strip()) == {subject}}
        self._subject_cache[subject] = tokens
        return tokens

    @staticmethod
    def _paren_depths(text):
        depth = [0] * len(text)
        level = 0
        for index, char in enumerate(text):
            if char in OPEN_PARENS:
                depth[index] = level
                level += 1
            elif char in CLOSE_PARENS:
                level = max(0, level - 1)
                depth[index] = level
            else:
                depth[index] = level
        return depth

    def _names_in(self, window, want_gender=None):
        return [(start, end, token, self.resolve(token, want_gender))
                for start, end, token in self._tokens_in_zone(window)]

    def _tokens_in_zone(self, zone):
        found = []
        used = []
        prefixes = {zone[index:index + 2] for index in range(len(zone) - 1)}
        # Keep the original longest-first and insertion-order precedence for overlaps.
        candidates = sorted(index for prefix in prefixes for index in self.token_prefixes.get(prefix, ()))
        for index in candidates:
            token = self.tokens[index]
            start = zone.find(token)
            while start != -1:
                end = start + len(token)
                if not any(s < end and start < e for s, e in used):
                    used.append((start, end))
                    found.append((start, end, token))
                start = zone.find(token, start + 1)
        found.sort()
        return found

    def _genitive_foreign_owner(self, sent, pos, subject, subject_tokens):
        zone = sent[max(0, pos - 24):pos]
        cut = zone.rfind("的")
        if cut < 0:
            return False
        owner_zone = zone[:cut]
        for start, _end, token in reversed(self._tokens_in_zone(owner_zone)):
            ids = self.token_index.get(token)
            if not ids:
                continue
            if token in subject_tokens or subject in ids:
                return False
            if start > 0 and owner_zone[start - 1] in "与和跟":
                return False
            return True
        return False

    def _companion_owner_is_other(self, sent, pos, subject, subject_tokens):
        if pos < 1 or sent[pos - 1] not in "与和跟":
            return False
        zone = sent[max(0, pos - 40):pos - 1]
        hits = self._tokens_in_zone(zone)
        if not hits:
            return False
        _start, _end, token = hits[-1]
        ids = self.token_index.get(token) or set()
        if token in subject_tokens or subject in ids:
            return False
        return bool(ids)

    def _foreign_birth_owner(self, sent, pos, subject, subject_tokens):
        head = sent[:pos]
        for _start, end, token in reversed(self._tokens_in_zone(head)):
            ids = self.token_index.get(token) or set()
            if token in subject_tokens or subject in ids:
                return False
            tail = head[end:end + 10]
            if any(verb in tail for verb in ("产下", "生下", "诞下", "生育", "育有")):
                if self._subject_in_window(head[end:], subject_tokens):
                    return False
                return True
        return False

    def _linked_foreign_owner(self, sent, marker, subject, subject_tokens):
        tail = sent[marker.end():marker.end() + 6].lstrip()
        if not tail.startswith(("为", "是")):
            return False
        boundary = max(sent.rfind(char, 0, marker.start())
                       for char in "，,。；;！!？?\n")
        zone = sent[boundary + 1:marker.start()]
        for _start, _end, token in reversed(self._tokens_in_zone(zone)):
            ids = self.token_index.get(token) or set()
            if token in subject_tokens or subject in ids:
                return False
            if ids:
                return True
        return False

    def _adjacent_foreign_owner(self, sent, pos, subject, subject_tokens):
        zone = sent[max(0, pos - 12):pos]
        hits = self._tokens_in_zone(zone)
        if not hits:
            return False
        _start, end, token = hits[-1]
        if end != len(zone):
            return False
        ids = self.token_index.get(token) or set()
        if token in subject_tokens or subject in ids:
            return False
        return bool(ids)

    @staticmethod
    def _appositive_pair(sent, marker):
        return sent[max(0, marker.start() - 3):marker.start()] == "双胞胎"

    @staticmethod
    def _companion_phrase(window, start, end):
        if start >= 1 and window[start - 1] in "与和跟":
            tail = window[end:end + 8]
            if any(mark in tail for mark in COMPANION_MARKS):
                return True
        return False

    @staticmethod
    def _candidate_ok(sent, abs_start, abs_end):
        after = sent[abs_end:abs_end + 1]
        if after in ("的", "仔", "崽"):
            return False
        if after and after in "“‘\"「『":
            return False
        if sent[abs_end:abs_end + 2] == "熊猫":
            return False
        if sent[abs_end:abs_end + 2] == "家族":
            return False
        if abs_start > 0 and sent[abs_start - 1] == "的":
            return False
        return True

    @staticmethod
    def _clause_candidate_ok(clause, start, end, token):
        if token in GENERIC_CUB_WORDS:
            return False
        after = clause[end:end + 1]
        if after in ("的", "仔", "崽"):
            return False
        if start > 0 and clause[start - 1] == "的":
            return False
        return True

    @staticmethod
    def _birth_verb_tail(sent, abs_end):
        return any(verb in sent[abs_end:abs_end + 4] for verb in ("生育", "产下", "生下", "诞下"))

    @staticmethod
    def _year_tail(sent, abs_end):
        return bool(re.match(r"\d{4}", sent[abs_end:abs_end + 4]))

    @staticmethod
    def _org_tail(sent, abs_end):
        tail = sent[abs_end:abs_end + 8]
        return any(mark in tail for mark in ("公司", "有限", "制品", "集团", "中心", "基地", "动物园"))

    @staticmethod
    def _generic_cub_context(sent, abs_start, token):
        return token in GENERIC_CUB_WORDS and abs_start > 0 and sent[abs_start - 1] in "胎小幼"

    def _subject_in_window(self, window, subject_tokens):
        return any(token in window for token in subject_tokens)

    def extract(self, text, subject):
        edges = []
        subject_tokens = self.subject_tokens(subject)
        for sent in SENT_SPLIT.split(text or ""):
            sent = sent.strip()
            if not sent:
                continue
            depths = self._paren_depths(sent)
            markers = []
            for marker in ROLE_RE.finditer(sent):
                if depths[marker.start()] != 0:
                    continue
                if self._genitive_foreign_owner(sent, marker.start(), subject, subject_tokens):
                    continue
                if self._companion_owner_is_other(sent, marker.start(), subject, subject_tokens):
                    continue
                role = marker.group(0)
                if role in ("父亲", "爸爸", "母亲", "妈妈") and self._adjacent_foreign_owner(
                        sent, marker.start(), subject, subject_tokens):
                    continue
                if role in SIB_ROLES:
                    if (marker.start() >= 2 and sent[marker.start() - 2:marker.start()] == "熊猫"
                            and sent[marker.end():marker.end() + 1] in "“‘\"「『"):
                        continue
                    if self._linked_foreign_owner(sent, marker, subject, subject_tokens):
                        continue
                    if self._foreign_birth_owner(sent, marker.start(), subject, subject_tokens):
                        continue
                if role in BIRTH_TWINS:
                    prefix = sent[max(0, marker.start() - 6):marker.start()]
                    if not any(verb in prefix for verb in BIRTH_VERBS):
                        continue
                    role = "龙凤胎"
                markers.append((marker, role))
            for index, (marker, role) in enumerate(markers):
                start_tail = marker.end()
                end_tail = markers[index + 1][0].start() if index + 1 < len(markers) else len(sent)
                raw = sent[start_tail:end_tail]
                cut = len(raw)
                for char in OPEN_PARENS:
                    found = raw.find(char)
                    if found != -1:
                        cut = min(cut, found)
                window = raw[:cut][:36]
                if any(word in window[:8] for word in STOP_WORDS):
                    continue
                if window[:1] in ("，", ",") and window[1:2] in "这此该其":
                    continue
                if role in ("父亲", "爸爸", "母亲", "妈妈") or role in SIB_ROLES:
                    window = window.split("，")[0].split(",")[0]
                if role in ("兄弟", "姐妹") and self._appositive_pair(sent, marker):
                    skip_pair = False
                    for offset, char in enumerate(window[:10]):
                        if char in "和、":
                            prefix = window[:offset]
                            if offset >= 2 and not any(p in prefix for p in "，。；、") \
                                    and self._names_in(prefix):
                                skip_pair = True
                            break
                    if skip_pair:
                        continue
                base_abs = start_tail
                if role in ("父亲", "爸爸", "母亲", "妈妈"):
                    want = "male" if role in ("父亲", "爸爸") else "female"
                    candidates = [
                        candidate for candidate in self._names_in(window, want)
                        if self._candidate_ok(sent, base_abs + candidate[0], base_abs + candidate[1])
                        and not self._generic_cub_context(sent, base_abs + candidate[0], candidate[2])
                        and not self._companion_phrase(window, candidate[0], candidate[1])
                        and not self._org_tail(sent, base_abs + candidate[1])
                    ]
                    if not candidates:
                        continue
                    _start, _end, token, legacy = candidates[0]
                    if legacy is None:
                        continue
                    edges.append(dict(relation="parent", other=legacy, role=role, token=token,
                                      window=window, sent=sent))
                elif role in SIB_ROLES:
                    candidates = [
                        candidate for candidate in self._names_in(window)
                        if self._candidate_ok(sent, base_abs + candidate[0], base_abs + candidate[1])
                        and not self._generic_cub_context(sent, base_abs + candidate[0], candidate[2])
                        and not self._companion_phrase(window, candidate[0], candidate[1])
                        and not self._birth_verb_tail(sent, base_abs + candidate[1])
                        and not self._year_tail(sent, base_abs + candidate[1])
                        and not self._org_tail(sent, base_abs + candidate[1])
                    ]
                    if not candidates:
                        continue
                    _start, _end, token, legacy = candidates[0]
                    if legacy is None:
                        continue
                    edges.append(dict(relation="sibling", other=legacy, role=role, token=token,
                                      window=window, sent=sent))
                elif role in BIRTH_TWINS or role in ("子女", "孩子"):
                    if self._subject_in_window(window, subject_tokens):
                        continue
                    if self._subject_in_window(raw[:24], subject_tokens):
                        continue
                    child_role = "龙凤胎" if role in BIRTH_TWINS else role
                    for clause in CLAUSE_SPLIT.split(window):
                        clause = STRIP_LIST_LEAD.sub("", clause.strip())
                        if not clause or any(word in clause for word in REL_WORDS):
                            continue
                        candidates = [candidate for candidate in self._names_in(clause)
                                      if self._clause_candidate_ok(clause, *candidate[:3])]
                        if candidates:
                            _start, _end, token, legacy = candidates[0]
                            if legacy is not None:
                                edges.append(dict(relation="child", other=legacy, role=child_role,
                                                  token=token, window=clause, sent=sent))
                else:
                    if self._subject_in_window(window, subject_tokens):
                        continue
                    window = window.split("，")[0].split(",")[0]
                    candidates = [
                        candidate for candidate in self._names_in(window)
                        if self._candidate_ok(sent, base_abs + candidate[0], base_abs + candidate[1])
                        and not self._generic_cub_context(sent, base_abs + candidate[0], candidate[2])
                        and not self._companion_phrase(window, candidate[0], candidate[1])
                        and not self._birth_verb_tail(sent, base_abs + candidate[1])
                        and not self._org_tail(sent, base_abs + candidate[1])
                    ]
                    if not candidates:
                        continue
                    _start, _end, token, legacy = candidates[0]
                    if legacy is None:
                        continue
                    edges.append(dict(relation="child", other=legacy, role=role, token=token,
                                      window=window, sent=sent))
        return [edge for edge in edges if edge["other"] != subject]


def _excerpt(sentence):
    return (sentence or "").strip()[:160]


def build_edges(records):
    extractor = KinshipExtractor(records)
    by_legacy = extractor.by_legacy
    edges = {}

    def add(subject, other, relation, role, source_type, evidence):
        if subject == other or subject not in by_legacy or other not in by_legacy:
            return
        key = (subject, relation, other)
        existing = edges.get(key)
        if existing and existing["source_type"] == "structured_record":
            return
        if existing and source_type != "structured_record":
            return
        edges[key] = dict(subject=subject, other=other, relation=relation, role=role,
                          source_type=source_type, evidence_excerpt=evidence)

    for record in records:
        subject = record["legacy_panda_id"]
        for field, role, label in (("father_legacy_id", "父亲", "父亲"),
                                   ("mother_legacy_id", "母亲", "母亲")):
            parent = (record.get(field) or "").strip()
            if not parent or parent not in by_legacy:
                continue
            name = (record.get("father_name") if field == "father_legacy_id" else record.get("mother_name")) or parent
            add(subject, parent, "parent", role, "structured_record",
                f"结构化谱系记录：{label} {name}（{parent}）")
        for text in dict.fromkeys(text for text in (record.get("summary"), record.get("base_summary"))
                                  if isinstance(text, str) and text.strip()):
            for edge in extractor.extract(text, subject):
                add(subject, edge["other"], edge["relation"], edge["role"], "summary_text",
                    f"{_excerpt(edge['sent'])}")
    return list(edges.values())


def resolve_media_dirs(snapshot_dir=None) -> list[Path]:
    override = (os.environ.get("PANDA_PUBLIC_MEDIA_DIR") or "").strip()
    candidates = [Path(override)] if override else []
    if snapshot_dir:
        snapshot = Path(snapshot_dir)
        candidates.extend([
            snapshot / "gallery",
            snapshot / "historical-thumbnails",
            snapshot.parent / "static" / "historical-thumbnails",
            snapshot / "static" / "historical-thumbnails",
        ])
    dirs: list[Path] = []
    seen: set[Path] = set()
    for path in candidates:
        try:
            directory = path.resolve()
            if directory.is_dir() and directory not in seen:
                seen.add(directory)
                dirs.append(directory)
        except (OSError, RuntimeError):
            continue
    return dirs


def resolve_media_dir(snapshot_dir=None) -> Path | None:
    override = (os.environ.get("PANDA_PUBLIC_MEDIA_DIR") or "").strip()
    paths = [Path(override)] if override else []
    if snapshot_dir:
        snapshot = Path(snapshot_dir)
        paths.extend([
            snapshot / "historical-thumbnails",
            snapshot.parent / "static" / "historical-thumbnails",
            snapshot / "static" / "historical-thumbnails",
            snapshot / "gallery",
        ])
    fallback = None
    for path in paths:
        try:
            directory = path.resolve()
            if not directory.is_dir():
                continue
            fallback = fallback or directory
            with os.scandir(directory) as entries:
                if any(entry.name.lower().endswith(".jpg") and entry.is_file() for entry in entries):
                    return directory
        except (OSError, RuntimeError):
            continue
    return fallback


def resolve_media_file(directory: Path, filename: str) -> Path | None:
    if not MEDIA_FILENAME.fullmatch(filename):
        return None
    try:
        candidate = (directory / filename).resolve()
        if candidate.parent == directory and candidate.is_file():
            return candidate
    except (OSError, RuntimeError):
        pass
    return None


def resolve_media_file_in_dirs(
    snapshot_dir, filename: str, *, media_dirs: list[Path] | None = None
) -> Path | None:
    if not MEDIA_FILENAME.fullmatch(filename):
        return None
    dirs = media_dirs if media_dirs is not None else resolve_media_dirs(snapshot_dir)
    for directory in dirs:
        candidate = resolve_media_file(directory, filename)
        if candidate is not None:
            return candidate
    return None


def resolve_video_dir(snapshot_dir=None) -> Path | None:
    override = (os.environ.get("PANDA_PUBLIC_VIDEO_DIR") or "").strip()
    paths = [Path(override)] if override else []
    if snapshot_dir:
        snapshot = Path(snapshot_dir)
        paths.extend([
            snapshot / "videos",
            snapshot / "static" / "videos",
        ])
    fallback = None
    for path in paths:
        try:
            directory = path.resolve()
            if not directory.is_dir():
                continue
            fallback = fallback or directory
            with os.scandir(directory) as entries:
                if any(entry.name.lower().endswith(".mp4") and entry.is_file() for entry in entries):
                    return directory
        except (OSError, RuntimeError):
            continue
    return fallback


def resolve_video_file(directory: Path, filename: str) -> Path | None:
    if not VIDEO_FILENAME.fullmatch(filename):
        return None
    try:
        candidate = (directory / filename).resolve()
        if candidate.parent == directory and candidate.is_file():
            return candidate
    except (OSError, RuntimeError):
        pass
    return None


MALFORMED_PROTOCOL = re.compile(r"^(https?)//+", re.IGNORECASE)

# Canonical wild-habitat names used when no ``public_atlas.json`` snapshot ships with the build.
CANONICAL_MOUNTAINS = [
    ("mtn_qionglai", "邛崃山系", ["汶川县", "宝兴县", "都江堰市", "大邑县", "芦山县", "崇州市"]),
    ("mtn_minshan", "岷山山系", ["平武县", "九寨沟县", "青川县", "北川县", "什邡市", "松潘县"]),
    ("mtn_qinling", "秦岭山系", ["佛坪县", "周至县", "太白县", "洋县", "宁陕县"]),
    ("mtn_daxiangling", "大相岭山系", ["荥经县", "洪雅县"]),
    ("mtn_xiaoxiangling", "小相岭山系", ["石棉县", "冕宁县"]),
    ("mtn_liangshan", "凉山山系", ["美姑县", "马边县", "越西县"]),
]
CANONICAL_RESERVES = [
    ("reserve_park", "大熊猫国家公园"),
    ("reserve_wolong", "卧龙国家级自然保护区"),
    ("reserve_fengtongzhai", "蜂桶寨国家级自然保护区"),
    ("reserve_liziping", "四川栗子坪国家级自然保护区"),
    ("reserve_tangjiahe", "唐家河国家级自然保护区"),
    ("reserve_wanglang", "王朗国家级自然保护区"),
    ("reserve_foping", "佛坪国家级自然保护区"),
    ("reserve_dafengding", "美姑大风顶国家级自然保护区"),
    ("reserve_baishuijiang", "白水江国家级自然保护区"),
]


def _valid_atlas_filename(filename) -> str | None:
    if not isinstance(filename, str):
        return None
    if not filename or ".." in filename or "/" in filename or "\\" in filename:
        return None
    return filename if ATLAS_MEDIA_FILENAME.fullmatch(filename) else None


def atlas_media_dirs(snapshot_dir=None) -> list[Path]:
    """Ordered candidate directories that may hold atlas media files."""
    candidates: list[Path] = []
    if snapshot_dir:
        snapshot = Path(snapshot_dir)
        candidates.extend([snapshot / "atlas-media", snapshot / "media"])
    override = (os.environ.get("PANDA_PUBLIC_MEDIA_DIR") or "").strip()
    if override:
        candidates.append(Path(override) / "atlas-media")
    dirs: list[Path] = []
    seen: set[Path] = set()
    for path in candidates:
        try:
            directory = path.resolve()
            if directory.is_dir() and directory not in seen:
                seen.add(directory)
                dirs.append(directory)
        except (OSError, RuntimeError):
            continue
    return dirs


def resolve_atlas_media_file(snapshot_dir, filename) -> Path | None:
    """Resolve one atlas media filename inside the approved snapshot directories."""
    name = _valid_atlas_filename(filename)
    if name is None:
        return None
    for directory in atlas_media_dirs(snapshot_dir):
        try:
            candidate = (directory / name).resolve()
            if candidate.parent == directory and candidate.is_file():
                return candidate
        except (OSError, RuntimeError):
            continue
    return None


def public_atlas_media_url(filename: str) -> str:
    return f"/api/v1/public/atlas-media/{filename}"


def _normalize_institution_name(text: str | None) -> str:
    """Whitespace / parenthesis-insensitive key for matching atlas zoo names."""
    value = PARENS_RE.sub("", (text or "").strip())
    return re.sub(r"\s+", "", value).lower()


def remote_video_base() -> str:
    """Optional CDN/static-hosting prefix that serves the curated videos directly.

    A malformed prefix such as ``https//host/path`` (missing the colon) is
    normalised to ``https://host/path`` before trailing slashes are stripped.
    """
    base = (os.environ.get("PANDA_PUBLIC_VIDEO_BASE_URL") or "").strip()
    base = MALFORMED_PROTOCOL.sub(lambda match: f"{match.group(1).lower()}://", base)
    return base.rstrip("/")


def public_video_url(filename: str) -> str:
    base = remote_video_base()
    if base:
        return f"{base}/{filename}"
    return f"/api/v1/public/video/{filename}"


class PublicWikiCatalog:
    def __init__(self, records, snapshot_dir=None):
        self.records = records
        self.snapshot_dir = snapshot_dir
        self.atlas_data = self._load_atlas(snapshot_dir)
        self.zoo_index = {}
        for zoo in self.atlas_data.get("zoos") or []:
            if not isinstance(zoo, dict):
                continue
            key = _normalize_institution_name(zoo.get("name"))
            if key and key not in self.zoo_index:
                self.zoo_index[key] = zoo
        self.by_id = {record["id"]: record for record in records if record.get("id")}
        self.by_legacy = {record["legacy_panda_id"]: record for record in records}
        self.edges = build_edges(records)
        self.parents_of = defaultdict(list)
        self.children_of = defaultdict(list)
        self.siblings_of = defaultdict(list)
        self.edge_index = defaultdict(list)
        for edge in self.edges:
            subject, other, relation = edge["subject"], edge["other"], edge["relation"]
            self.edge_index[subject].append(edge)
            if relation == "parent":
                self.parents_of[subject].append(edge)
                self.children_of[other].append(edge)
            elif relation == "child":
                self.children_of[subject].append(edge)
                self.parents_of[other].append(edge)
            else:
                self.siblings_of[subject].append(edge)
                self.siblings_of[other].append(edge)
        self.enrichment_map = self._load_enrichment(snapshot_dir)
        self.country_map = {}
        self.official_url_map = {}
        for record in records:
            legacy = record["legacy_panda_id"]
            self.country_map[legacy] = self._resolve_country(record)
            self.official_url_map[legacy] = self._resolve_official_url(record)
        legacy_photos = self._load_photos(snapshot_dir)
        self.gallery_map, self.video_map = self._load_media_index(
            snapshot_dir, self.enrichment_map, legacy_photos
        )
        self.photo_map = {
            legacy: files[0] for legacy, files in self.gallery_map.items() if files
        }
        self.photo_frequency = Counter(self.photo_map.values())

    @staticmethod
    def _load_atlas(snapshot_dir):
        if not snapshot_dir:
            return {}
        path = Path(snapshot_dir) / "public_atlas.json"
        try:
            payload = json.loads(path.read_text("utf-8-sig"))
        except (OSError, ValueError):
            return {}
        return payload if isinstance(payload, dict) else {}

    @staticmethod
    def _load_enrichment(snapshot_dir):
        if not snapshot_dir:
            return {}
        path = Path(snapshot_dir) / "public_enrichment.json"
        try:
            payload = json.loads(path.read_text("utf-8-sig"))
        except (OSError, ValueError):
            return {}
        if not isinstance(payload, dict):
            return {}
        items = payload.get("items") or payload.get("entries") or {}
        return items if isinstance(items, dict) else {}

    @staticmethod
    def _load_media_index(snapshot_dir, enrichment_map, legacy_photos):
        if not snapshot_dir and not (os.environ.get("PANDA_PUBLIC_MEDIA_DIR") or "").strip():
            return {}, {}
        media_dirs = resolve_media_dirs(snapshot_dir)
        video_dir = resolve_video_dir(snapshot_dir)
        gallery_map = {}
        video_map = {}
        legacy_ids = set(enrichment_map) | set(legacy_photos)
        for legacy in legacy_ids:
            entry = enrichment_map.get(legacy) or {}
            files = []
            seen = set()
            for fname in entry.get("gallery") or ():
                if not isinstance(fname, str) or fname in seen:
                    continue
                if resolve_media_file_in_dirs(snapshot_dir, fname, media_dirs=media_dirs) is not None:
                    seen.add(fname)
                    files.append(fname)
            fallback = legacy_photos.get(legacy)
            if fallback and fallback not in seen:
                if resolve_media_file_in_dirs(snapshot_dir, fallback, media_dirs=media_dirs) is not None:
                    files.append(fallback)
            if files:
                gallery_map[legacy] = files
            if video_dir is not None or remote_video_base():
                videos = []
                vseen = set()
                for vname in entry.get("videos") or ():
                    if not isinstance(vname, str) or vname in vseen:
                        continue
                    if not VIDEO_FILENAME.fullmatch(vname):
                        continue
                    if remote_video_base() or resolve_video_file(video_dir, vname) is not None:
                        vseen.add(vname)
                        videos.append(vname)
                if videos:
                    video_map[legacy] = videos
        return gallery_map, video_map

    @staticmethod
    def _load_photos(snapshot_dir):
        if not snapshot_dir and not (os.environ.get("PANDA_PUBLIC_MEDIA_DIR") or "").strip():
            return {}
        media_dirs = resolve_media_dirs(snapshot_dir)
        if not media_dirs:
            return {}
        try:
            snapshot = json.loads((Path(snapshot_dir) / "snapshot.json").read_text("utf-8-sig"))
        except (OSError, ValueError):
            return {}
        photos = {}
        for entry in snapshot.get("entries") or []:
            legacy = str(entry.get("id") or "")
            image = entry.get("pandaImg") or ""
            name = image.rsplit("/", 1)[-1]
            if legacy and resolve_media_file_in_dirs(snapshot_dir, name, media_dirs=media_dirs) is not None:
                photos[legacy] = name
        return photos

    @staticmethod
    def snapshot_dir():
        location = os.environ.get("PANDA_MINIPROGRAM_SNAPSHOT_DIR")
        return location if location else None

    def _related_ids(self, legacy):
        related = set()
        for collection in (self.parents_of, self.children_of, self.siblings_of):
            related.update(edge["other"] for edge in collection.get(legacy, []))
        return related

    def kinship_count(self, legacy):
        return len(self._related_ids(legacy))

    @staticmethod
    def _profile_completeness(record):
        fields = ("studbook_id", "birth_date", "die_time", "gender",
                  "current_location", "birth_place", "summary", "grow_history")
        return sum(1 for field in fields if record.get(field))

    def _enrichment(self, record):
        return self.enrichment_map.get(record["legacy_panda_id"]) or {}

    def _display_location(self, record):
        loc = (record.get("current_location") or "").strip()
        if loc:
            return loc
        return (self._enrichment(record).get("region_name") or "").strip() or None

    def _place_texts(self, record):
        """Ordered place strings used for deterministic country / URL resolution."""
        enrichment = self._enrichment(record)
        hierarchy = enrichment.get("region_hierarchy") or {}
        values = [
            record.get("current_location"),
            enrichment.get("region_name"),
            hierarchy.get("zoo") if isinstance(hierarchy, dict) else None,
            hierarchy.get("county") if isinstance(hierarchy, dict) else None,
            hierarchy.get("city") if isinstance(hierarchy, dict) else None,
            hierarchy.get("province") if isinstance(hierarchy, dict) else None,
        ]
        return [(value or "").strip() for value in values
                if isinstance(value, str) and value.strip()]

    def _resolve_country(self, record):
        birth = record.get("birth_place")
        birth_text = (birth or "").strip() if isinstance(birth, str) else ""
        return resolve_country(*self._place_texts(record),
                               birth_texts=(birth_text,) if birth_text else ())

    def _resolve_official_url(self, record):
        return resolve_official_url(*self._place_texts(record))

    def _aliases(self, record):
        name = (record.get("name") or "").strip()
        enrichment = self._enrichment(record)
        merged = []
        seen = set()
        for raw in (*(record.get("aliases") or ()), *(enrichment.get("former_names") or ())):
            token = (raw or "").strip()
            if not token or token == name or token in seen:
                continue
            seen.add(token)
            merged.append(token)
        return merged

    def card(self, record):
        legacy = record["legacy_panda_id"]
        enrichment = self._enrichment(record)
        status = _life_status(record, enrichment)
        birth_date = _normalize_date(record.get("birth_date"))
        death_date = _normalize_date(record.get("die_time"))
        gallery_files = self.gallery_map.get(legacy) or []
        video_files = self.video_map.get(legacy) or []
        return {
            "id": record.get("id"),
            "legacy_panda_id": legacy,
            "name": record.get("name"),
            "aliases": self._aliases(record),
            "studbook_id": record.get("studbook_id"),
            "gender": _gender_label(record),
            "life_status": status,
            "birth_date": birth_date,
            "death_date": death_date,
            "age_label": _age_label(birth_date, death_date, status),
            "display_location": self._display_location(record),
            "location_label_type": "last_recorded" if status in ("deceased", "unknown") else "current",
            "country": self.country_map.get(legacy),
            "institution_official_url": self.official_url_map.get(legacy),
            "photo_url": (public_media_url(self.photo_map[legacy])
                          if legacy in self.photo_map else None),
            "photo_count": len(gallery_files),
            "has_video": bool(video_files),
            "family_name": enrichment.get("family_name") or None,
            "kinship_count": self.kinship_count(legacy),
            "updated_at": record.get("_updated_at"),
        }

    def _panda_ref(self, record):
        """Compact deterministic reference used by directory / same-park lists."""
        legacy = record["legacy_panda_id"]
        status = _life_status(record, self._enrichment(record))
        return {
            "id": record.get("id"),
            "legacy_panda_id": legacy,
            "name": record.get("name"),
            "studbook_id": record.get("studbook_id"),
            "life_status": status,
            "photo_url": (public_media_url(self.photo_map[legacy])
                          if legacy in self.photo_map else None),
        }

    def _sample_key(self, item):
        """Unique real panda photos and living pandas first; shared fallback illustrations last."""
        legacy = item.get("legacy_panda_id") or ""
        filename = self.photo_map.get(legacy)
        freq = self.photo_frequency.get(filename, 999) if filename else 999
        gallery_len = len(self.gallery_map.get(legacy) or ())
        return (
            0 if (filename and freq <= 2) else (1 if filename else 2),
            0 if item.get("life_status") == "living" else 1,
            -min(gallery_len, 10),
            item.get("name") or "",
            legacy,
        )

    def _province_label(self, records, country):
        for record in records:
            province = resolve_province(*self._place_texts(record))
            if province:
                return province
        if country == "海外":
            return "海外"
        if country == "中国港澳台":
            return "中国港澳台"
        return "其他地区"

    def institutions_directory(self):
        """Aggregate the recorded pandas into a zoo / breeding-base directory."""
        groups = defaultdict(list)
        for record in self.records:
            location = self._display_location(record)
            if location:
                groups[location].append(record)

        items = []
        for name, records in groups.items():
            ordered = sorted(records, key=lambda record: record["legacy_panda_id"])
            countries = Counter(self.country_map.get(record["legacy_panda_id"])
                                for record in ordered
                                if self.country_map.get(record["legacy_panda_id"]))
            country = min(countries, key=lambda value: (-countries[value], value)) if countries else None
            official_url = next(
                (self.official_url_map.get(record["legacy_panda_id"]) for record in ordered
                 if self.official_url_map.get(record["legacy_panda_id"])), None)
            refs = sorted((self._panda_ref(record) for record in ordered), key=self._sample_key)
            living_count = sum(1 for ref in refs if ref["life_status"] == "living")
            deceased_count = sum(1 for ref in refs if ref["life_status"] == "deceased")
            cover = next((ref["photo_url"] for ref in refs if ref["photo_url"]), None)
            item = {
                "name": name,
                "country": country,
                "province": self._province_label(ordered, country),
                "official_url": official_url,
                "total_count": len(refs),
                "living_count": living_count,
                "deceased_count": deceased_count,
                "sample_pandas": refs[:4],
                "cover_photo_url": cover,
            }
            self._enrich_institution(item)
            items.append(item)

        items.sort(key=lambda item: (-item["living_count"], -item["total_count"], item["name"]))
        return {
            "items": items,
            "summary": {
                "institution_count": len(items),
                "total_pandas": sum(item["total_count"] for item in items),
                "countries": sorted({item["country"] for item in items if item["country"]}),
                "provinces": sorted({item["province"] for item in items if item["province"]}),
            },
        }

    def _atlas_photo_urls(self, raw: dict) -> tuple[str | None, list[str]]:
        """Resolve an atlas entry's cover and photo list to servable URLs."""
        photos: list[str] = []
        for name in raw.get("photos") or []:
            if resolve_atlas_media_file(self.snapshot_dir, name) is not None:
                photos.append(public_atlas_media_url(name))
        cover_raw = raw.get("cover_photo")
        cover = None
        if isinstance(cover_raw, str) and resolve_atlas_media_file(self.snapshot_dir, cover_raw) is not None:
            cover = public_atlas_media_url(cover_raw)
        elif photos:
            cover = photos[0]
        return cover, photos

    def _record_text_blob(self, record) -> str:
        """Concatenated, non-authoritative text used only for deterministic matching."""
        enrichment = self._enrichment(record)
        parts: list[str] = []
        for value in (record.get("current_location"), record.get("birth_place"),
                      record.get("summary"), record.get("base_summary"),
                      record.get("grow_history")):
            if isinstance(value, str):
                parts.append(value)
        for value in record.get("events") or []:
            if isinstance(value, str):
                parts.append(value)
        for change in record.get("location_history") or []:
            if isinstance(change, dict):
                parts.extend(str(item) for item in change.values() if isinstance(item, str))
        for value in enrichment.get("biography") or []:
            if isinstance(value, str):
                parts.append(value)
        if isinstance(enrichment.get("region_name"), str):
            parts.append(enrichment["region_name"])
        return "\n".join(parts)

    def _sample_photo_for_place(self, place: str | None) -> str | None:
        if not isinstance(place, str) or not place.strip():
            return None
        best = None
        for record in self.records:
            legacy = record["legacy_panda_id"]
            if place not in self._record_text_blob(record):
                continue
            filename = self.photo_map.get(legacy)
            if not filename:
                continue
            rank = self._sample_key(self._panda_ref(record))
            if best is None or rank < best[0]:
                best = (rank, public_media_url(filename))
        return best[1] if best else None

    def _records_for_place_names(self, *names) -> list:
        keys: list[str] = []
        for value in names:
            if isinstance(value, (list, tuple, set)):
                keys.extend(str(item) for item in value if isinstance(item, str) and item)
            elif isinstance(value, str) and value:
                keys.append(value)
        if not keys:
            return []
        return [record for record in self.records
                if any(key in self._record_text_blob(record) for key in keys)]

    def _enrich_institution(self, item: dict) -> None:
        name = (item.get("name") or "").strip()
        if "繁育" in name:
            item["kind_label"] = "繁育研究基地"
        elif "研究" in name or "基地" in name:
            item["kind_label"] = "保护研究基地"
        else:
            item["kind_label"] = "动物园"
        zoo = self.zoo_index.get(_normalize_institution_name(name))
        if not zoo:
            return
        if zoo.get("address"):
            item["address"] = zoo["address"]
        if zoo.get("business_time"):
            item["business_time"] = zoo["business_time"]
        cover, photos = self._atlas_photo_urls(zoo)
        if cover:
            item["cover_photo_url"] = cover
        if photos:
            item["zoo_photos"] = photos
        website = zoo.get("web_site")
        if (not item.get("official_url") and isinstance(website, str)
                and website.startswith(("http://", "https://"))):
            item["official_url"] = website

    def _resolve_atlas_or_sample(self, raw: dict, place: str | None) -> tuple[str | None, list[str]]:
        cover, photos = self._atlas_photo_urls(raw)
        return (cover or self._sample_photo_for_place(place), photos)

    def _atlas_counties(self) -> list[dict]:
        raw_items = self.atlas_data.get("counties")
        if isinstance(raw_items, list) and raw_items:
            counties = []
            for raw in raw_items:
                if not isinstance(raw, dict):
                    continue
                item = dict(raw)
                item["category"] = "county"
                item["kind_label"] = "熊猫村县"
                item["region_type"] = "community"
                cover, photos = self._resolve_atlas_or_sample(raw, raw.get("name"))
                item["cover_photo_url"] = cover
                item["photos"] = photos
                villages = []
                for raw_village in raw.get("villages") or []:
                    if not isinstance(raw_village, dict):
                        continue
                    village = dict(raw_village)
                    v_cover, v_photos = self._resolve_atlas_or_sample(
                        village, village.get("name") or raw.get("name"))
                    village["cover_photo_url"] = v_cover
                    village["photos"] = v_photos
                    villages.append(village)
                item["villages"] = villages
                item["village_count"] = raw.get("village_count") or len(villages)
                matched = self._records_for_place_names(raw.get("name"))
                refs = sorted((self._panda_ref(record) for record in matched), key=self._sample_key)
                item["sample_pandas"] = refs[:4]
                item["panda_count"] = len(refs)
                counties.append(item)
            counties.sort(key=lambda entry: (-entry.get("panda_count", 0), entry.get("name") or ""))
            return counties
        return self._fallback_counties()

    def _fallback_counties(self) -> list[dict]:
        from .public_good import _county_tokens

        groups: dict[str, list] = defaultdict(list)
        for record in self.records:
            seen: set[str] = set()
            for text in (self._record_text_blob(record), *self._place_texts(record)):
                for token in _county_tokens(text):
                    if token not in seen:
                        seen.add(token)
                        groups[token].append(record)
        counties = []
        for name, records in groups.items():
            refs = sorted((self._panda_ref(record) for record in records), key=self._sample_key)
            cover = next((ref["photo_url"] for ref in refs if ref["photo_url"]), None)
            province = self._province_label(records, None)
            counties.append({
                "id": f"county_{name}",
                "name": name,
                "province": province,
                "region_label": province,
                "description": "",
                "sections": {},
                "photos": [],
                "villages": [],
                "village_count": 0,
                "forester_count": 0,
                "panda_count": len({record["legacy_panda_id"] for record in records}),
                "sample_pandas": refs[:4],
                "cover_photo_url": cover,
                "category": "county",
                "kind_label": "熊猫村县",
                "region_type": "community",
            })
        counties.sort(key=lambda entry: (-entry["panda_count"], entry["name"]))
        return counties

    def _habitat_entry(self, raw: dict) -> dict:
        item = dict(raw)
        item["category"] = "habitat"
        item["region_type"] = "wild_habitat"
        cover, photos = self._resolve_atlas_or_sample(raw, raw.get("name"))
        item["cover_photo_url"] = cover
        item["photos"] = photos
        if self.records:
            matched = self._records_for_place_names(raw.get("name"), raw.get("counties"))
            item["archive_mentions_count"] = len(matched)
            refs = sorted((self._panda_ref(record) for record in matched), key=self._sample_key)
            item["sample_pandas"] = [
                {"id": ref["id"], "name": ref["name"], "studbook_id": ref["studbook_id"]}
                for ref in refs[:6]
            ]
        return item

    def _atlas_habitats(self) -> list[dict]:
        raw_items = self.atlas_data.get("habitats")
        if isinstance(raw_items, list) and raw_items:
            return [self._habitat_entry(raw) for raw in raw_items if isinstance(raw, dict)]
        habitats = []
        for identifier, name, counties in CANONICAL_MOUNTAINS:
            habitats.append(self._habitat_entry({
                "id": identifier, "name": name, "kind": "mountain",
                "kind_label": "分布山系 · 野生栖息地", "province": "四川省",
                "region": "四川省 · 横断山东缘", "summary": "",
                "counties": list(counties), "archive_mentions_count": 0,
                "sample_pandas": [], "cover_photo": None,
            }))
        for identifier, name in CANONICAL_RESERVES:
            habitats.append(self._habitat_entry({
                "id": identifier, "name": name, "kind": "reserve",
                "kind_label": "自然保护区 · 野生栖息地", "province": "四川省",
                "region": "四川省 · 野生栖息地", "summary": "",
                "counties": [], "archive_mentions_count": 0,
                "sample_pandas": [], "cover_photo": None,
            }))
        return habitats

    def atlas_homes(self) -> dict:
        """Cached per catalog instance; the catalog itself is rebuilt when data changes."""
        cached = self.__dict__.get("_atlas_homes_cache")
        if cached is None:
            cached = self._build_atlas_homes()
            self.__dict__["_atlas_homes_cache"] = cached
        return cached

    def _build_atlas_homes(self) -> dict:
        """Captive institutions, panda-village counties and wild habitats, kept apart."""
        institutions = self.institutions_directory()["items"]
        for item in institutions:
            item["category"] = "institution"
            item["region_type"] = "captive"
        counties = self._atlas_counties()
        habitats = self._atlas_habitats()
        provinces = sorted({
            value for entry in (*institutions, *counties, *habitats)
            for value in [entry.get("province")] if value
        })
        return {
            "institutions": institutions,
            "counties": counties,
            "habitats": habitats,
            "summary": {
                "institution_count": len(institutions),
                "county_count": len(counties),
                "village_count": sum(entry.get("village_count") or 0 for entry in counties),
                "habitat_count": len(habitats),
                "provinces": provinces,
            },
        }

    def _keepers(self) -> list[dict]:
        keepers = []
        for record in sorted(self.records, key=lambda item: item.get("legacy_panda_id") or ""):
            legacy = record.get("legacy_panda_id") or ""
            entry = self.enrichment_map.get(legacy) or {}
            mentions = [item for item in entry.get("people_mentions") or []
                        if isinstance(item, dict)]
            if not mentions:
                continue
            excerpts = [item["excerpt"] for item in mentions
                        if isinstance(item.get("excerpt"), str) and item["excerpt"].strip()]
            label = next((item["label"] for item in mentions
                          if isinstance(item.get("label"), str) and item["label"].strip()), None)
            filename = self.photo_map.get(legacy)
            keepers.append({
                "id": f"keeper_{legacy}",
                "role_type": "keeper",
                "role_label": "熊猫饲养",
                "name": label or f"{record.get('name') or '大熊猫'}饲养团队",
                "panda_id": legacy,
                "panda_name": record.get("name"),
                "region_label": self._display_location(record) or "",
                "summary": excerpts[0] if excerpts else "",
                "story": "\n".join(dict.fromkeys(excerpts)),
                "cover_photo_url": public_media_url(filename) if filename else None,
            })
        return keepers

    def atlas_guardians(self) -> dict:
        """Cached per catalog instance; the catalog itself is rebuilt when data changes."""
        cached = self.__dict__.get("_atlas_guardians_cache")
        if cached is None:
            cached = self._build_atlas_guardians()
            self.__dict__["_atlas_guardians_cache"] = cached
        return cached

    def _build_atlas_guardians(self) -> dict:
        """Foresters, keepers and partner organizations, stripped of contact PII."""
        foresters = []
        for raw in self.atlas_data.get("foresters") or []:
            if not isinstance(raw, dict):
                continue
            cover, photos = self._atlas_photo_urls(raw)
            foresters.append({
                "id": raw.get("id"),
                "role_type": "forester",
                "role_label": "山林巡护",
                "name": raw.get("name") or "",
                "village_name": raw.get("village_name") or "",
                "county_name": raw.get("county_name") or "",
                "region_label": raw.get("region_label") or "",
                "woodland_mu": raw.get("woodland_mu"),
                "summary": raw.get("summary") or "",
                "story": raw.get("story") or "",
                "cover_photo_url": cover,
                "photos": photos,
            })
        organizations = []
        for raw in self.atlas_data.get("organizations") or []:
            if not isinstance(raw, dict):
                continue
            cover, photos = self._atlas_photo_urls(raw)
            organizations.append({
                "id": raw.get("id"),
                "role_type": "organization",
                "role_label": "公益同行",
                "name": raw.get("name") or "",
                "summary": raw.get("summary") or "",
                "story": raw.get("story") or "",
                "cover_photo_url": cover,
                "photos": photos,
            })
        keepers = self._keepers()
        items = [*foresters, *keepers, *organizations]
        return {
            "items": items,
            "summary": {
                "total": len(items),
                "forester_count": len(foresters),
                "keeper_count": len(keepers),
                "organization_count": len(organizations),
            },
        }

    def same_park(self, record, limit=12):
        """Other pandas recorded at the exact same display location.

        ``same_park_total`` counts every other panda at that location, excluding
        the focal panda itself.
        """
        location = self._display_location(record)
        if not location:
            return [], 0
        focal = record["legacy_panda_id"]
        others = [
            self._panda_ref(other) for other in self.records
            if other["legacy_panda_id"] != focal and self._display_location(other) == location
        ]
        others.sort(key=self._sample_key)
        return others[:limit], len(others)

    def _node(self, legacy, relation):
        record = self.by_legacy.get(legacy)
        if not record:
            return None
        card = self.card(record)
        return {
            "id": legacy,
            "name": card["name"],
            "gender": card["gender"],
            "life_status": card["life_status"],
            "studbook_id": card["studbook_id"],
            "photo_url": card["photo_url"],
            "relation": relation,
        }

    def _unique_nodes(self, edges, relation, seen):
        nodes = []
        for edge in edges:
            other = edge["other"]
            if other in seen:
                continue
            node = self._node(other, relation)
            if node is None:
                continue
            seen.add(other)
            nodes.append(node)
        return nodes

    @staticmethod
    def _relation_label(node, relation, via_parent=None):
        """Deterministic Chinese label relative to the focal panda."""
        gender = node.get("gender")
        male = gender == "雄性"
        female = gender == "雌性"
        if relation == "center":
            return "本人"
        if relation == "parent":
            return "父亲" if male else "母亲" if female else "父母"
        if relation == "child":
            return "儿子" if male else "女儿" if female else "子女"
        if relation == "sibling":
            return "兄弟" if male else "姐妹" if female else "同胞"
        if relation == "grandparent":
            parent_gender = (via_parent or {}).get("gender")
            if parent_gender == "雄性":
                return "爷爷" if male else "奶奶" if female else "祖辈"
            if parent_gender == "雌性":
                return "外公" if male else "外婆" if female else "祖辈"
            return "祖辈"
        return "亲属"

    def family_graph(self, legacy):
        center = self._node(legacy, "center")
        if center is None:
            return None
        center["relation_label"] = self._relation_label(center, "center")
        seen = {legacy}
        parents = self._unique_nodes(self.parents_of.get(legacy, []), "parent", seen)
        siblings = self._unique_nodes(self.siblings_of.get(legacy, []), "sibling", seen)
        children = self._unique_nodes(self.children_of.get(legacy, []), "child", seen)
        for node in parents:
            node["relation_label"] = self._relation_label(node, "parent")
        for node in siblings:
            node["relation_label"] = self._relation_label(node, "sibling")
        for node in children:
            node["relation_label"] = self._relation_label(node, "child")
        grandparents = []
        grandparent_parents = {}
        for parent in parents:
            for edge in self.parents_of.get(parent["id"], []):
                if edge["other"] in seen:
                    continue
                node = self._node(edge["other"], "grandparent")
                if node is None:
                    continue
                seen.add(edge["other"])
                node["relation_label"] = self._relation_label(node, "grandparent", parent)
                grandparents.append(node)
                grandparent_parents[node["id"]] = parent["id"]
        nodes = [center, *parents, *siblings, *children, *grandparents]
        edges = [{"source": node["id"], "target": legacy, "relation": "parent"}
                 for node in parents]
        edges += [{"source": node["id"], "target": legacy, "relation": "sibling"}
                  for node in siblings]
        edges += [{"source": legacy, "target": node["id"], "relation": "child"}
                  for node in children]
        edges += [{"source": node["id"], "target": grandparent_parents[node["id"]],
                   "relation": "grandparent"}
                  for node in grandparents]
        edges = [edge for edge in edges if edge["source"] != edge["target"]]
        return {
            "center": center,
            "parents": parents,
            "siblings": siblings,
            "children": children,
            "grandparents": grandparents,
            "nodes": nodes,
            "edges": edges,
            "has_second_hop": bool(grandparents),
        }

    def timeline(self, record):
        legacy = record["legacy_panda_id"]
        items = []
        seen = set()

        def push(item_date, title, description, source_type, source_label, evidence=None):
            description = _strip_footnotes(description)
            if not description:
                return
            key = (item_date or "", description)
            if key in seen:
                return
            seen.add(key)
            items.append({
                "date": item_date,
                "date_label": item_date or "日期待考",
                "title": title,
                "description": description[:400],
                "source_type": source_type,
                "source_label": source_label,
                "evidence_excerpt": _excerpt(evidence or description),
            })

        birth = _normalize_date(record.get("birth_date"))
        birth_year = int(birth[:4]) if birth and birth[:4].isdigit() else None
        if birth:
            detail = record.get("birth_place") or "原库记录出生日期"
            push(birth, "出生", f"出生于{detail}", "archive", "原库档案")
        death = _normalize_date(record.get("die_time"))
        if death:
            push(death, "去世", "原库记录去世", "archive", "原库档案")
        for event in record.get("events") or []:
            if not isinstance(event, str) or not event.strip():
                continue
            push(_match_date(event), "档案事件", event, "archive", "原库事件")
        for change in record.get("location_history") or []:
            if not isinstance(change, dict):
                continue
            location = change.get("location")
            if not location:
                continue
            push(_normalize_date(change.get("valid_from")), "地点变更",
                 f"记录地点：{location}", "archive", "原库地点记录")
        for text in (record.get("summary"), record.get("base_summary")):
            if not isinstance(text, str):
                continue
            for sentence in SENT_SPLIT.split(text):
                sentence = sentence.strip()
                if not sentence or not YEAR.search(sentence):
                    continue
                found = YEAR.search(sentence)
                # Summary sentences about parents/siblings (e.g. 美兰 born 2006) must not
                # appear as pre-birth timeline entries for the subject itself.
                if birth_year is not None and int(found.group(1)) < birth_year:
                    continue
                push(found.group(1), "生平记载", sentence, "summary_text", "原库生平记载")
        for entry in record.get("_approved_biography") or []:
            if not isinstance(entry, (list, tuple)) or not entry:
                continue
            moment = entry[0] if isinstance(entry[0], str) else None
            statement = entry[1] if len(entry) > 1 else None
            source = entry[2] if len(entry) > 2 else None
            if not isinstance(statement, str) or not statement.strip():
                continue
            item_date = _match_date(statement) or _normalize_date(moment)
            push(item_date, "审核发布", statement, "approved_update",
                 f"审核发布（来源：{source or '工作台审核'}）", statement)
        items.sort(key=lambda item: (_date_key(item["date"]), item["title"]))
        return items

    def stories(self, record):
        enrichment = self._enrichment(record)
        stories = []
        grow = record.get("grow_history") or enrichment.get("grow_history")
        if isinstance(grow, str):
            for sentence in SENT_SPLIT.split(grow):
                sentence = _strip_footnotes(sentence)
                if len(sentence) >= 12:
                    stories.append({"title": "成长记录", "body": sentence[:300],
                                    "source_label": "原库成长记录"})
                if len(stories) >= 4:
                    break
        if not stories:
            summary = enrichment.get("biography") or record.get("summary")
            if isinstance(summary, str):
                for sentence in SENT_SPLIT.split(summary):
                    sentence = _strip_footnotes(sentence)
                    if len(sentence) >= 18 and not any(word in sentence for word in REL_WORDS):
                        stories.append({"title": "生平片段", "body": sentence[:300],
                                        "source_label": "原库生平记载"})
                    if len(stories) >= 3:
                        break
        for entry in (record.get("_approved_biography") or [])[:2]:
            if isinstance(entry, (list, tuple)) and len(entry) > 1 and isinstance(entry[1], str):
                stories.append({"title": "审核发布", "body": _strip_footnotes(entry[1])[:300],
                                "source_label": f"审核发布（来源：{entry[2] if len(entry) > 2 and entry[2] else '工作台审核'}）"})
        return stories

    def detail(self, identifier):
        record = self.by_id.get(identifier) or self.by_legacy.get(identifier)
        if record is None:
            return None
        legacy = record["legacy_panda_id"]
        enrichment = self._enrichment(record)
        card = self.card(record)
        timeline = self.timeline(record)
        stories = self.stories(record)
        graph = self.family_graph(legacy)
        edges = self.edge_index.get(legacy, [])
        structured = sum(1 for edge in edges if edge["source_type"] == "structured_record")
        biography = (enrichment.get("biography") or record.get("summary") or "").strip() or None
        biography_sections = _split_biography_sections(biography)
        gallery_files = self.gallery_map.get(legacy) or []
        gallery = [
            {"url": public_media_url(fname), "is_cover": idx == 0}
            for idx, fname in enumerate(gallery_files)
        ]
        video_files = self.video_map.get(legacy) or []
        panda_name = record.get("name") or "大熊猫"
        videos = [
            {"url": public_video_url(vname), "title": f"{panda_name} 公开影像 {idx + 1}"}
            for idx, vname in enumerate(video_files)
        ]
        area_type = enrichment.get("area_type") or None
        same_park_pandas, same_park_total = self.same_park(record)
        return card | {
            "birth_place": record.get("birth_place") or enrichment.get("birth_place_resolved") or None,
            "death_date": card["death_date"],
            "location": card["display_location"],
            "country": card["country"],
            "institution_official_url": card["institution_official_url"],
            "same_park_pandas": same_park_pandas,
            "same_park_total": same_park_total,
            "intro": (record.get("summary") or biography or "")[:240] or None,
            "personality_traits": enrichment.get("personality_traits") or None,
            "biography": biography,
            "biography_sections": biography_sections,
            "family_name": enrichment.get("family_name") or None,
            "ancestral_place": enrichment.get("ancestral_place") or None,
            "area_type": area_type,
            "area_type_label": enrichment.get("area_type_label") or AREA_TYPE_LABELS.get(str(area_type or "")),
            "region_name": enrichment.get("region_name") or None,
            "region_hierarchy": enrichment.get("region_hierarchy") or None,
            "is_wild": enrichment.get("is_wild") if "is_wild" in enrichment else None,
            "reference_material": list(enrichment.get("reference_material") or ()),
            "gallery": gallery,
            "gallery_count": len(gallery),
            "videos": videos,
            "people_mentions": list(enrichment.get("people_mentions") or ()),
            "related_works": [],
            "fan_groups": [],
            "family_graph": graph,
            "timeline": timeline,
            "stories": stories,
            "provenance_summary": {
                "kinship_edges": len(edges),
                "structured_edges": structured,
                "text_edges": len(edges) - structured,
                "timeline_items": len(timeline),
                "story_items": len(stories),
                "source_labels": sorted({item["source_label"] for item in timeline}
                                        | {story["source_label"] for story in stories}),
                "note": "来自原库结构化记录与生平文本确定性解析，零 LLM、零编造",
            },
        }

    def filters(self):
        status_counter = Counter()
        gender_counter = Counter()
        institutions = Counter()
        countries = Counter()
        for record in self.records:
            status_counter[_life_status(record, self._enrichment(record))] += 1
            gender_counter[_gender_label(record) or "未知"] += 1
            location = self._display_location(record)
            if location:
                institutions[location] += 1
            country = self.country_map.get(record["legacy_panda_id"])
            if country:
                countries[country] += 1
        with_kinship = set()
        for edge in self.edges:
            with_kinship.add(edge["subject"])
            with_kinship.add(edge["other"])
        country_list = [
            {"name": name, "count": count}
            for name, count in sorted(countries.items(), key=lambda item: (-item[1], item[0]))
            if count
        ]
        return {
            "total": len(self.records),
            "life_status": {
                "living": status_counter.get("living", 0),
                "deceased": status_counter.get("deceased", 0),
                "unknown": status_counter.get("unknown", 0),
            },
            "genders": [
                {"value": label, "count": gender_counter.get(label, 0)}
                for label in ("雌性", "雄性", "未知")
            ],
            "institutions": [
                {"name": name, "count": count}
                for name, count in sorted(institutions.items(), key=lambda item: (-item[1], item[0]))
            ],
            "pandas_with_kinship": len(with_kinship),
            "countries": country_list,
            "country_filter_available": bool(country_list),
            "country_note": ("已基于已收录地点解析国家与地区维度" if country_list
                             else "国家维度暂无已解析的收录地点"),
        }

    def global_family_graph(self):
        adjacency = defaultdict(set)
        for edge in self.edges:
            subject, other = edge["subject"], edge["other"]
            adjacency[subject].add(other)
            adjacency[other].add(subject)

        components = []
        seen = set()
        for legacy in self.by_legacy:
            if legacy in seen:
                continue
            seen.add(legacy)
            component = []
            stack = [legacy]
            while stack:
                current = stack.pop()
                component.append(current)
                for neighbor in adjacency.get(current, ()):
                    if neighbor not in seen:
                        seen.add(neighbor)
                        stack.append(neighbor)
            if len(component) >= 2:
                components.append(component)

        def hub_of(component):
            return max(component, key=lambda legacy: (self.kinship_count(legacy), legacy))

        components.sort(key=lambda component: (
            len(component), self.kinship_count(hub_of(component)), hub_of(component)), reverse=True)

        cluster_of = {}
        cluster_sizes = {}
        hubs = {}
        for index, component in enumerate(components, start=1):
            hubs[index] = hub_of(component)
            cluster_sizes[index] = len(component)
            for legacy in component:
                cluster_of[legacy] = index

        nodes = []
        for record in self.records:
            legacy = record["legacy_panda_id"]
            enrichment = self._enrichment(record)
            birth = _normalize_date(record.get("birth_date"))
            cluster_id = cluster_of.get(legacy, 0)
            nodes.append({
                "id": legacy,
                "name": record.get("name"),
                "studbook_id": record.get("studbook_id"),
                "gender": _gender_label(record),
                "life_status": _life_status(record, enrichment),
                "birth_year": birth[:4] if birth else None,
                "institution": self._display_location(record),
                "kinship_count": self.kinship_count(legacy),
                "cluster_id": cluster_id,
                "cluster_size": cluster_sizes.get(cluster_id, 1),
                "photo_url": (public_media_url(self.photo_map[legacy])
                              if legacy in self.photo_map else None),
            })

        edges = []
        seen_pairs = set()
        for edge in self.edges:
            pair = frozenset((edge["subject"], edge["other"]))
            if len(pair) != 2 or pair in seen_pairs:
                continue
            seen_pairs.add(pair)
            edges.append({
                "source": edge["subject"],
                "target": edge["other"],
                "relation": edge["relation"],
                "role": edge["role"],
            })

        connected_nodes = sum(1 for node in nodes if node["cluster_id"] > 0)
        top_clusters = [
            {"cluster_id": index, "size": cluster_sizes[index],
             "hub_id": hubs[index], "hub_name": self.by_legacy[hubs[index]].get("name")}
            for index in sorted(cluster_sizes)[:8]
        ]
        return {
            "nodes": nodes,
            "edges": edges,
            "stats": {
                "total_nodes": len(nodes),
                "connected_nodes": connected_nodes,
                "isolated_nodes": len(nodes) - connected_nodes,
                "total_edges": len(self.edges),
                "rendered_edges": len(edges),
                "cluster_count": len(components),
                "top_clusters": top_clusters,
            },
        }

    def listing(self, *, q="", life_status="all", institution="", country="", gender="",
                sort="updated_desc", page=1, page_size=24):
        keyword = (q or "").strip().lower()
        records = self.records
        if keyword:
            def matches(record):
                enrichment = self._enrichment(record)
                fields = [record.get("name") or "", record.get("studbook_id") or "",
                          record.get("legacy_panda_id") or "", enrichment.get("family_name") or ""]
                fields += self._aliases(record)
                return any(keyword in str(field).lower() for field in fields)
            records = [record for record in records if matches(record)]
        if life_status in ("living", "deceased", "unknown"):
            records = [record for record in records
                       if _life_status(record, self._enrichment(record)) == life_status]
        if institution:
            records = [record for record in records
                       if self._display_location(record) == institution]
        if country:
            records = [record for record in records
                       if self.country_map.get(record["legacy_panda_id"]) == country]
        if gender:
            records = [record for record in records if _gender_label(record) == gender]
        if sort == "studbook_asc":
            records = sorted(records, key=lambda record: (
                int(record["studbook_id"]) if str(record.get("studbook_id") or "").isdigit() else 10 ** 9,
                record.get("name") or ""))
        elif sort == "kinship_first":
            records = sorted(records, key=lambda record: (-self.kinship_count(record["legacy_panda_id"]),
                                                          record.get("name") or ""))
        else:
            def default_rank(record):
                legacy = record["legacy_panda_id"]
                return (str(record.get("_updated_at") or ""),
                        1 if legacy in self.photo_map else 0,
                        self.kinship_count(legacy),
                        self._profile_completeness(record),
                        record.get("name") or "")
            records = sorted(records, key=default_rank, reverse=True)
        total = len(records)
        page = max(1, page)
        page_size = min(48, max(1, page_size))
        start = (page - 1) * page_size
        return {
            "items": [self.card(record) for record in records[start:start + page_size]],
            "total": total,
            "page": page,
            "page_size": page_size,
            "pages": (total + page_size - 1) // page_size if total else 0,
        }


def public_media_url(filename: str) -> str:
    return f"/api/v1/public/media/{filename}"


_PHOTO_CACHE = {}
_PHOTO_LOCK = threading.Lock()


def photo_urls_by_legacy(snapshot_dir=None):
    """Map ``legacy_panda_id`` to its public media URL when a local snapshot exists."""
    directory = snapshot_dir or PublicWikiCatalog.snapshot_dir()
    if not directory and not (os.environ.get("PANDA_PUBLIC_MEDIA_DIR") or "").strip():
        return {}
    snap_rev = _file_revision(Path(directory) / "snapshot.json") if directory else None
    enrich_rev = _file_revision(Path(directory) / "public_enrichment.json") if directory else None
    if directory and snap_rev is None and enrich_rev is None:
        return {}
    key = (str(Path(directory).resolve()) if directory else "", snap_rev, enrich_rev, _media_revision(directory))
    with _PHOTO_LOCK:
        cached = _PHOTO_CACHE.get(key)
    if cached is not None:
        return cached
    enrichment_map = PublicWikiCatalog._load_enrichment(directory)
    legacy_photos = PublicWikiCatalog._load_photos(directory)
    gallery_map, _ = PublicWikiCatalog._load_media_index(directory, enrichment_map, legacy_photos)
    urls = {legacy: public_media_url(files[0]) for legacy, files in gallery_map.items() if files}
    with _PHOTO_LOCK:
        if len(_PHOTO_CACHE) > 4:
            _PHOTO_CACHE.clear()
        _PHOTO_CACHE[key] = urls
    return urls


def _file_revision(path):
    try:
        stat = path.stat()
        return (stat.st_ino, stat.st_mtime_ns, stat.st_size)
    except OSError:
        return None


def _db_revision(path):
    return (_file_revision(path), _file_revision(path.with_name(path.name + "-wal")))


def _media_revision(snapshot):
    dirs = resolve_media_dirs(snapshot)
    return tuple((d, _file_revision(d)) for d in dirs) if dirs else None


def _video_revision(snapshot):
    directory = resolve_video_dir(snapshot)
    return (directory, _file_revision(directory)) if directory is not None else None


def _atlas_media_revision(snapshot):
    dirs = atlas_media_dirs(snapshot)
    return tuple((d, _file_revision(d)) for d in dirs) if dirs else None


def _cache_key(store):
    path = Path(store.path).resolve()
    publications = path.with_name(path.name + ".miniprogram-publications.sqlite3")
    snapshot = PublicWikiCatalog.snapshot_dir()
    snapshot_revision = _file_revision(Path(snapshot) / "snapshot.json") if snapshot else None
    enrich_revision = _file_revision(Path(snapshot) / "public_enrichment.json") if snapshot else None
    atlas_revision = _file_revision(Path(snapshot) / "public_atlas.json") if snapshot else None
    return (str(path), _db_revision(path), _db_revision(publications), snapshot, snapshot_revision,
            enrich_revision, atlas_revision, _media_revision(snapshot), _video_revision(snapshot),
            _atlas_media_revision(snapshot))


def catalog_for_store(store):
    key = _cache_key(store)
    with _CACHE_LOCK:
        cached = _CACHE.get(key)
        if cached is not None:
            return cached
        catalog = PublicWikiCatalog(_merged_records(store), PublicWikiCatalog.snapshot_dir())
        if len(_CACHE) > 4:
            _CACHE.clear()
        _CACHE[key] = catalog
        return catalog


def reset_cache():
    with _CACHE_LOCK:
        _CACHE.clear()
