import re
from bisect import bisect_right
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import date
from itertools import accumulate
from string import punctuation
from typing import Literal
from unicodedata import normalize
from uuid import uuid4

from pydantic import ConfigDict, Field, ValidationError

try:
    from pypinyin import Style as _PinyinStyle, lazy_pinyin as _lazy_pinyin
except ImportError:  # pragma: no cover - fallback when pypinyin is unavailable
    _PinyinStyle = None
    _lazy_pinyin = None

from .domain import STUDBOOK, date_iso, normalized, normalized_name, risk_flags
from .models import Input, ShortText
from .research_web import BIRTH_CONTEXT, is_valid_panda_name


Category = Literal["location", "gender", "birth", "identity", "kinship", "event", "other"]
FLAGS = {"studbook_name_conflict", "gender_correction", "sensitive_identity_pii", "sensitive_precise_location"}
SEX_CORRECTION = re.compile(r"性别.{0,8}(?:纠正|更正|修正|改判|改为|变更)|原(?:以为|为|登记|认定).{0,16}(?:雌|雄).{0,18}(?:实为|实际|确认).{0,8}(?:雌|雄)")
FIELD_ALIASES = {"location": ("location", "current_location"), "gender": ("gender", "sex"),
                 "birth": ("birth_date", "date_of_birth", "birth"), "identity": ("studbook_id", "name"),
                 "kinship": ("mother", "father", "relationship", "kinship")}
BASELINE_FIELDS = {"location": "current_location", "gender": "gender", "birth": "birth_date", "identity": "studbook_id"}


class ModelFact(Input):
    model_config = ConfigDict(extra="ignore", allow_inf_nan=False)

    panda_name: ShortText
    studbook_id: str | None = Field(default=None, max_length=24)
    category: Category
    fact_statement: str = Field(min_length=1, max_length=1000)
    structured_fields: dict[str, str | bool | int | float | None] = Field(default_factory=dict, max_length=24)
    verbatim_quote: str = Field(max_length=2000)
    event_time: str | None = Field(default=None, max_length=64)
    valid_from: str | None = Field(default=None, max_length=64)
    published_at: str | None = Field(default=None, max_length=64)
    event_date: str | None = Field(default=None, max_length=64)
    effective_date: str | None = Field(default=None, max_length=64)
    published_on: str | None = Field(default=None, max_length=64)
    redline_flags: list[str] = Field(default_factory=list, max_length=12)


_FALLBACK_PINYIN = {
    "白": "bai", "云": "yun", "小": "xiao", "礼": "li", "物": "wu", "高": "gao",
    "华": "hua", "美": "mei", "生": "sheng", "苏": "su", "琳": "lin", "珍": "zhen",
    "子": "zi", "团": "tuan", "圆": "yuan", "香": "xiang", "欢": "huan", "福": "fu",
    "乐": "le", "贝": "bei", "丫": "ya", "萌": "meng", "兰": "lan", "奇": "qi",
    "平": "ping", "安": "an", "盼": "pan", "星星": "xing", "星": "xing", "月": "yue",
    "阳": "yang", "光": "guang", "花": "hua", "和": "he", "叶": "ye", "七": "qi",
    "仔": "zai", "渝": "yu", "爱": "ai", "宝": "bao", "力": "li", "真": "zhen",
    "晓": "xiao", "晓晓": "xiao", "蕾": "lei", "比": "bi", "仙": "xian", "女": "nv",
    "林": "lin", "惠": "hui", "泰": "tai", "山": "shan", "伦": "lun", "添": "tian",
    "洋": "yang", "雅": "ya", "竹": "zhu", "韵": "yun", "青": "qing", "川": "chuan",
    "蜀": "shu", "蓉": "rong", "锦": "jin", "绣": "xiu", "庆": "qing", "大": "da",
    "二": "er", "三": "san", "四": "si", "五": "wu", "六": "liu", "八": "ba", "九": "jiu",
}

_MONTH_NAMES = {
    # French
    "janvier": 1, "janv": 1, "février": 2, "fevrier": 2, "févr": 2, "fevr": 2,
    "mars": 3, "avril": 4, "avr": 4, "mai": 5, "juin": 6, "juillet": 7, "juil": 7,
    "août": 8, "aout": 8, "septembre": 9, "sept": 9, "octobre": 10, "oct": 10,
    "novembre": 11, "nov": 11, "décembre": 12, "decembre": 12, "déc": 12, "dec": 12,
    # English
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "mar": 3,
    "april": 4, "apr": 4, "may": 5, "june": 6, "jun": 6, "july": 7, "jul": 7,
    "august": 8, "aug": 8, "september": 9, "sep": 9, "october": 10, "november": 11,
    "december": 12,
}
_DMY_MONTH_RE = re.compile(
    r"(?<!\d)(\d{1,2})(?:er|st|nd|rd|th)?\s+(?:de\s+)?([A-Za-zÀ-ÿ]+)\.?\s*,?\s*((?:18|19|20)\d{2})(?!\d)",
    re.I,
)
_MDY_MONTH_RE = re.compile(
    r"\b([A-Za-zÀ-ÿ]+)\.?\s+(\d{1,2})(?:er|st|nd|rd|th)?\s*,?\s*((?:18|19|20)\d{2})(?!\d)",
    re.I,
)
_MY_MONTH_RE = re.compile(
    r"\b([A-Za-zÀ-ÿ]+)\.?\s*,?\s*((?:18|19|20)\d{2})(?!\d)",
    re.I,
)
_AGE_VALUE_RE = re.compile(r"^\d{1,3}\s*(?:ans?|years?(?:\s*old)?|岁|个月|mois)$", re.I)
_PRONOUN_SUBJECT_RE = re.compile(
    r"\b(?:elle|il|son|sa|ses|lui|ce\s+panda|cette\s+femelle|ce\s+m[âa]le|she|he|her|his|its|this\s+panda)\b"
    r"|(?:她|他|它|其|该大熊猫|该熊猫|这只大熊猫)",
    re.I,
)
_PROFILE_LABELS = {
    "birth": re.compile(r"^(?:born|date of birth|birth date|dob|date de naissance|née?)(?=[\s:]|$)[\s:]*|^出生(?:日期|时间)?\s*:?\s*", re.I),
    "gender": re.compile(r"^(?:sex|gender|sexe)(?=[\s:]|$)[\s:]*|^性别\s*:?\s*", re.I),
    "location": re.compile(r"^(?:current place|current location|lieu actuel)(?=[\s:]|$)[\s:]*|^现居地?\s*[: ]\s*", re.I),
    "other": re.compile(r"^(?:life status|statut vital)(?=[\s:]|$)[\s:]*|^生存状态\s*:?\s*", re.I),
    "kinship": re.compile(r"^(?:mother|father|mère|père)(?=[\s:]|$)[\s:]*|^(?:母亲|父亲)\s*:?\s*", re.I),
}
_LIFE_STATUS = {
    "living": "living", "alive": "living", "vivant": "living", "vivante": "living", "在世": "living", "存活": "living",
    "deceased": "deceased", "dead": "deceased", "décédé": "deceased", "décédée": "deceased", "已故": "deceased", "去世": "deceased",
}
_DERIVED_PROFILE_FIELDS = {"age", "arrival_age", "birth_year"}
_NEWS_TIMING = re.compile(
    r"(?:近日|日前|今日|昨日|今晨|最新消息|宣布|首次亮相|\b(?:today|yesterday|recently|announced|debuted)\b)"
    r"|(?:aujourd['’]hui|récemment|a annoncé)", re.I,
)


def parse_multilingual_date(text: str | None) -> str | None:
    if not text:
        return None
    raw = normalize("NFKC", text).strip()
    if not raw:
        return None
    for match in _DMY_MONTH_RE.finditer(raw):
        month = _MONTH_NAMES.get(match[2].lower())
        if month:
            try:
                return date(int(match[3]), month, int(match[1])).isoformat()
            except ValueError:
                pass
    for match in _MDY_MONTH_RE.finditer(raw):
        month = _MONTH_NAMES.get(match[1].lower())
        if month:
            try:
                return date(int(match[3]), month, int(match[2])).isoformat()
            except ValueError:
                pass
    for match in _MY_MONTH_RE.finditer(raw):
        month = _MONTH_NAMES.get(match[1].lower())
        if month:
            return f"{match[2]}-{month:02}"
    return date_iso(raw)


def extract_all_dates(text: str) -> set[str]:
    found: set[str] = set()
    raw = normalize("NFKC", text)
    for match in _DMY_MONTH_RE.finditer(raw):
        month = _MONTH_NAMES.get(match[2].lower())
        if month:
            try:
                found.add(date(int(match[3]), month, int(match[1])).isoformat())
            except ValueError:
                pass
    for match in _MDY_MONTH_RE.finditer(raw):
        month = _MONTH_NAMES.get(match[1].lower())
        if month:
            try:
                found.add(date(int(match[3]), month, int(match[2])).isoformat())
            except ValueError:
                pass
    for match in _MY_MONTH_RE.finditer(raw):
        month = _MONTH_NAMES.get(match[1].lower())
        if month:
            found.add(f"{match[2]}-{month:02}")
    for m in re.finditer(r"(?<!\d)((?:18|19|20)\d{2})(?:[-年/](\d{1,2})(?:[-月/](\d{1,2})日?)?月?|年)?(?!\d)", raw):
        iso = date_iso(m[0])
        if iso:
            found.add(iso)
    return found


def pinyin_aliases(name: str) -> set[str]:
    if not name or not re.search(r"[\u4e00-\u9fff]", name):
        return set()
    cjk = "".join(re.findall(r"[\u4e00-\u9fff]+", name))
    if not cjk:
        return set()
    if _lazy_pinyin is not None and _PinyinStyle is not None:
        parts = [re.sub(r"[^a-z]", "", token.lower()) for token in _lazy_pinyin(cjk, style=_PinyinStyle.NORMAL)]
    else:
        parts = [_FALLBACK_PINYIN.get(ch, "") for ch in cjk]
    syllables = [p for p in parts if p]
    if not syllables:
        return set()
    joined = "".join(syllables)
    spaced = " ".join(syllables)
    return {v for v in (normalized_name(joined), normalized_name(spaced)) if v}


def quote_text(value: str) -> str:
    return " ".join(normalize("NFKC", value).split())


def panda_names(panda: dict) -> set[str]:
    names: set[str] = set()
    for name in [panda["name"], *panda.get("aliases", [])]:
        if value := normalized_name(name):
            names.add(value)
        names.update(pinyin_aliases(name))
    return names


_TITLE_SEPARATOR = re.compile(r"\s[-–—·|]\s*|[·|]")
_EVENT_DATE_KEYS = ("event_date", "transfer_date", "arrival_date", "event_time", "valid_from", "effective_date")


def page_title_heading(page_title: str) -> str:
    return normalized_name(_TITLE_SEPARATOR.split(page_title or "", maxsplit=1)[0])


def panda_name_variants(panda_name: str) -> set[str]:
    variants: set[str] = set()
    for part in re.split(r"[（()）]", panda_name or ""):
        if value := normalized_name(part):
            variants.add(value)
            variants.update(pinyin_aliases(part))
    return variants


def page_title_matches(page_title: str, variants: set[str]) -> bool:
    heading = page_title_heading(page_title)
    return bool(heading and any(value and value in heading for value in variants))


_ALIAS_LABEL = re.compile(r"^(?:匿称|别名|又名|原名|曾用名|英文名|外文名|小名|外号|俗称|昵称|name|alias)\s*[:：]?\s*", re.I)
_LOCATION_ALIASES = {
    "chengdu research base of giant panda breeding": "成都大熊猫繁育研究基地",
    "chengdu giant panda breeding research base": "成都大熊猫繁育研究基地",
    "chengdu research base": "成都大熊猫繁育研究基地",
    "chengdu panda base": "成都大熊猫繁育研究基地",
    "chengdu": "成都",
    "wolong shenshuping": "卧龙神树坪基地",
    "shenshuping": "卧龙神树坪基地",
    "wolong": "卧龙",
    "bifengxia": "碧峰峡基地",
    "dujiangyan": "都江堰基地",
    "ya'an": "雅安碧峰峡基地",
    "yaan": "雅安碧峰峡基地",
    "beijing zoo": "北京动物园",
    "shanghai zoo": "上海动物园",
    "chongqing zoo": "重庆动物园",
    "guangzhou zoo": "广州动物园",
    "taipei zoo": "台北动物园",
    "ocean park": "香港海洋公园",
    "hong kong": "香港",
    "edinburgh zoo": "爱丁堡动物园",
    "royal zoological society of scotland": "爱丁堡动物园",
    "san diego zoo": "圣地亚哥动物园",
    "smithsonian national zoological park": "美国国家动物园",
    "national zoo": "美国国家动物园",
    "memphis zoo": "孟菲斯动物园",
    "zoo atlanta": "亚特兰大动物园",
    "atlanta zoo": "亚特兰大动物园",
    "atlanta": "亚特兰大动物园",
    "zoo parc de beauval": "法国博瓦勒动物园",
    "beauval": "法国博瓦勒动物园",
    "pairi daiza": "比利时天堂动物园",
    "ueno zoo": "东京上野动物园",
    "adventure world": "日本和歌山冒险世界",
    "wakayama": "日本和歌山冒险世界",
    "calgary zoo": "卡尔加里动物园",
    "toronto zoo": "多伦多动物园",
    "moscow zoo": "莫斯科动物园",
    "tierpark berlin": "柏林动物园",
    "berlin zoo": "柏林动物园",
    "schonbrunn": "维也纳美泉宫动物园",
    "vienna zoo": "维也纳美泉宫动物园",
    "river safari": "新加坡河川生态园",
    "everland": "韩国爱宝乐园",
}
_KINSHIP_KEYS = {
    "mother": "mother", "mère": "mother", "mere": "mother", "母亲": "mother", "生母": "mother",
    "妈妈": "mother", "female_parent": "mother",
    "father": "father", "père": "father", "pere": "father", "父亲": "father", "生父": "father",
    "爸爸": "father", "male_parent": "father",
    "partner": "partner", "mate": "partner", "配偶": "partner", "伴侣": "partner",
}
_KINSHIP_LABEL = re.compile(r"^(?:mother|father|mère|père|母亲|父亲|生母|生父|配偶|伴侣|partner)\s*[:：]\s*", re.I)


def split_alias_values(value: str) -> list[str]:
    if not isinstance(value, str):
        return []
    result: list[str] = []
    for token in re.split(r"[、,，;；/|]+", value):
        token = _ALIAS_LABEL.sub("", token.strip())
        token = token.strip(punctuation + "，。！？：；、（）()[]【】\"'“”‘’· ")
        if not token or token in {"无", "暂无", "none", "null", "-", "—"}:
            continue
        if len(token) > 60 or re.fullmatch(r"[\d\s./-]+", token):
            continue
        result.append(token)
    return list(dict.fromkeys(result))


def normalize_location_text(value: str) -> str:
    text = quote_text(value)
    folded = normalized(text)
    if not folded or not re.search(r"[a-z]", folded):
        return text
    for alias in sorted(_LOCATION_ALIASES, key=len, reverse=True):
        if re.search(rf"(?<![a-z]){re.escape(alias)}(?![a-z])", folded):
            return _LOCATION_ALIASES[alias]
    return text


def normalize_kinship_value(value: str) -> str:
    return _KINSHIP_LABEL.sub("", quote_text(value)).strip(punctuation + "，。！？：；、 ()（）")


def normalize_structured_fields(structured: dict) -> dict:
    result: dict[str, str] = {}
    alias_values: list[str] = []
    for key, value in structured.items():
        if value is None:
            continue
        canonical = _KINSHIP_KEYS.get(normalized(str(key)).strip())
        if canonical:
            cleaned = normalize_kinship_value(str(value))
            if cleaned:
                result.setdefault(canonical, cleaned)
            continue
        if key in {"location", "current_location"}:
            text = quote_text(str(value))
            if text:
                result["location"] = text
                canonical_location = normalize_location_text(text)
                if canonical_location != text:
                    result["location_zh"] = canonical_location
            continue
        if key in {"gender", "sex"}:
            raw = quote_text(str(value))
            if raw:
                result["gender"] = raw
                normalized_gender = sex(raw)
                if normalized_gender in {"雌性", "雄性"}:
                    result["gender_zh"] = normalized_gender
            continue
        if key in {"aliases", "alias", "former_name", "former_names", "nickname", "nicknames"}:
            alias_values.extend(split_alias_values(str(value)))
            continue
        if key in {"original_name", "english_name", "foreign_name"}:
            text = quote_text(str(value))
            if text:
                result.setdefault("original_name", text)
                alias_values.extend(split_alias_values(text))
            continue
        text = str(value)
        if len(text) <= 400:
            result[key] = text
    if alias_values:
        result["aliases"] = "、".join(dict.fromkeys(alias_values))
    return result


def clue_names(fact: dict) -> set[str]:
    names: set[str] = set()
    for part in re.split(r"[（()）]", fact.get("panda_name") or ""):
        if part.strip():
            names.add(part.strip())
    structured = fact.get("structured_fields") or {}
    for key in ("original_name", "english_name", "foreign_name", "former_name"):
        value = structured.get(key)
        if isinstance(value, str):
            names.update(split_alias_values(value))
    for key in ("aliases", "alias", "nickname", "nicknames"):
        value = structured.get(key)
        if isinstance(value, str):
            names.update(split_alias_values(value))
    return {name for name in names if 1 < len(name) <= 60}


def clue_name_variants(clues: dict) -> set[str]:
    variants: set[str] = set()
    for name in clues.get("names", set()) | clues.get("aliases", set()):
        if value := normalized_name(name):
            variants.add(value)
        variants.update(pinyin_aliases(name))
    return variants


def _fact_event_dates(fact: dict) -> set[str]:
    stored = fact.get("_event_dates")
    if stored is not None:
        return set(stored)
    structured = fact.get("structured_fields") or {}
    values = [fact.get(key) for key in ("event_date", "event_time", "valid_from")]
    values.extend(structured.get(key) for key in _EVENT_DATE_KEYS)
    dates: set[str] = set()
    for value in values:
        if value and (parsed := parse_multilingual_date(str(value))):
            dates.add(parsed)
    return dates


def _same_date(left: str, right: str) -> bool:
    if left == right:
        return True
    return len(left) >= 7 and len(right) >= 7 and (left.startswith(right) or right.startswith(left))


def fact_clues(fact: dict) -> dict:
    structured = fact.get("structured_fields") or {}
    birth_dates: set[str] = set()
    event_dates = set() if fact.get("category") == "birth" else _fact_event_dates(fact)
    for key in ("birth_date", "date_of_birth", "birth"):
        if parsed := parse_multilingual_date(str(structured.get(key) or "")):
            value = parsed[:10] if len(parsed) >= 10 else parsed
            if not any(_same_date(value, event_date) for event_date in event_dates):
                birth_dates.add(value)
    if not birth_dates and structured.get("birth_year"):
        birth_dates.add(str(structured["birth_year"]).strip()[:4])
    genders = {sex(str(structured.get("gender") or structured.get("sex") or ""))} & {"雌性", "雄性"}
    locations: set[str] = set()
    raw_location = str(structured.get("location") or structured.get("current_location") or "").strip()
    if raw_location:
        locations.add(normalize_location_text(raw_location))
    partners: set[str] = set()
    for key in ("partner", "mate", "配偶", "伴侣"):
        value = structured.get(key)
        if isinstance(value, str):
            partners.update(split_alias_values(value))
    mothers: set[str] = set()
    fathers: set[str] = set()
    for key in ("mother", "mère", "生母", "母亲"):
        value = structured.get(key)
        if isinstance(value, str):
            mothers.update(split_alias_values(normalize_kinship_value(value)))
    for key in ("father", "père", "生父", "父亲"):
        value = structured.get(key)
        if isinstance(value, str):
            fathers.update(split_alias_values(normalize_kinship_value(value)))
    names = {part.strip() for part in re.split(r"[（()）]", fact.get("panda_name") or "") if part.strip()}
    aliases = clue_names(fact) - names
    legacy_id = normalized(str(fact.get("legacy_panda_id") or structured.get("legacy_panda_id") or ""))
    return {
        "names": names,
        "aliases": aliases,
        "birth_dates": birth_dates,
        "genders": genders,
        "locations": locations,
        "partners": partners,
        "mothers": mothers,
        "fathers": fathers,
        "legacy_id": legacy_id,
        "studbook_id": normalized(str(fact.get("studbook_id") or structured.get("studbook_id") or "")),
    }


def merge_clues(target: dict, extra: dict) -> dict:
    target.setdefault("names", set()).update(extra.get("names") or ())
    target.setdefault("aliases", set()).update(extra.get("aliases") or ())
    for key in ("birth_dates", "genders", "locations", "partners", "mothers", "fathers", "co_mentions"):
        target.setdefault(key, set()).update(extra.get(key) or ())
    for key in ("legacy_id", "studbook_id"):
        if extra.get(key) and not target.get(key):
            target[key] = extra[key]
    return target


def page_clue_context(facts: list[dict]) -> dict[tuple[str, str], dict]:
    context: dict[tuple[str, str], dict] = defaultdict(dict)
    for fact in facts:
        if not fact.get("quote_grounded"):
            continue
        key = (fact.get("page_id") or "", normalized_name(fact["panda_name"]))
        merge_clues(context[key], fact_clues(fact))
    return dict(context)


def page_co_mentions(facts: list[dict], pandas: Sequence[dict]) -> dict[tuple[str, str], set[str]]:
    """Collect baseline pandas named on the same page as the subject panda.

    Profile pages routinely mention partners or kin (``Lun Lun`` next to
    ``Yang Yang``) without providing a structured field; these names help pick
    the right baseline record among same-name candidates.
    """
    mentions: dict[tuple[str, str], set[str]] = defaultdict(set)
    if not pandas:
        return {}
    by_page: dict[str, list[dict]] = defaultdict(list)
    for fact in facts:
        if fact.get("quote_grounded"):
            by_page[fact.get("page_id") or ""].append(fact)
    for page_facts in by_page.values():
        subject_labels = [str(fact.get("panda_name") or "") for fact in page_facts]
        for fact in page_facts:
            key = (fact.get("page_id") or "", normalized_name(fact["panda_name"]))
            self_variants = clue_name_variants(fact_clues(fact))
            text = normalized_name(" ".join([
                str(fact.get("panda_name") or ""),
                quote_text(fact.get("verbatim_quote") or ""),
                str(fact.get("fact_statement") or ""),
                *subject_labels,
            ]))
            if not text:
                continue
            for panda in pandas:
                names = panda_names(panda)
                if not names or names & self_variants:
                    continue
                if any(name and name in text for name in names):
                    label = str(panda.get("name") or "").strip()
                    if label:
                        mentions[key].add(label)
    return dict(mentions)


def _single(values: set[str]) -> str:
    return next(iter(values)) if len(values) == 1 else ""


def _birth_match(clue: str, panda_birth: str) -> bool:
    if not clue or not panda_birth:
        return False
    if len(clue) >= 10 and len(panda_birth) >= 10:
        return clue[:10] == panda_birth[:10]
    return clue[:4] == panda_birth[:4]


def _birth_conflict(clues: dict, panda: dict) -> bool:
    birth = _single(clues.get("birth_dates") or set())
    panda_birth = str(panda.get("birth_date") or "")
    return bool(birth and panda_birth and not _birth_match(birth, panda_birth))


def _gender_conflict(clues: dict, panda: dict) -> bool:
    gender = _single(clues.get("genders") or set())
    panda_gender = sex(str(panda.get("gender") or ""))
    return bool(gender and panda_gender in {"雌性", "雄性"} and gender != panda_gender)


def _location_match(clue: str, panda_location: str) -> bool:
    a, b = normalized(clue), normalized(panda_location)
    return bool(a and b and (a in b or b in a))


def _location_text_match(location: str, panda: dict) -> bool:
    target = normalized(location)
    text = normalized(" ".join([
        str(panda.get("current_location") or ""), str(panda.get("summary") or ""),
        str(panda.get("base_summary") or ""), str(panda.get("grow_history") or ""),
    ]))
    if not (target and text):
        return False
    if target in text:
        return True
    for suffix in ("动物园", "研究基地", "基地", "保护中心"):
        if target.endswith(suffix) and len(target) > len(suffix) and target[:-len(suffix)] in text:
            return True
    return False


def _location_conflict(clues: dict, panda: dict) -> bool:
    location = _single(clues.get("locations") or set())
    panda_location = str(panda.get("current_location") or "")
    if not (location and panda_location):
        return False
    return not (_location_match(location, panda_location) or _location_text_match(location, panda))


def _panda_text(panda: dict) -> str:
    events = panda.get("events") or []
    event_text = " ".join(
        str(event.get("statement") or event.get("description") or event.get("title") or "")
        if isinstance(event, dict) else str(event) for event in events
    )
    return normalized(" ".join([
        str(panda.get("summary") or ""), str(panda.get("base_summary") or ""),
        str(panda.get("grow_history") or ""), str(panda.get("father_name") or ""),
        str(panda.get("mother_name") or ""), " ".join(panda.get("aliases") or []), event_text,
    ]))


def _text_mentions(text: str, value: str) -> bool:
    target = normalized(value)
    if target and target in text:
        return True
    for variant in pinyin_aliases(value):
        if variant and variant in normalized_name(text):
            return True
    return False


def _mention_variants(value: str) -> set[str]:
    variants = {normalized_name(value)} | pinyin_aliases(value)
    variants.discard("")
    return variants


def _canonical_mentions(values: set[str], pandas: Sequence[dict], candidate: dict) -> set[str]:
    """Map co-mentioned names, often Latin-script, to baseline canonical names."""
    if not values or not pandas:
        return set()
    candidate_names = panda_names(candidate)
    mentions: set[str] = set()
    for value in values:
        variants = _mention_variants(value)
        if not variants or variants & candidate_names:
            continue
        for panda in pandas:
            if panda.get("id") == candidate.get("id"):
                continue
            if panda.get("name") and variants & panda_names(panda):
                mentions.add(panda["name"])
    return mentions


def _identity_score(clues: dict, panda: dict, pandas: Sequence[dict] = ()) -> int:
    score = 0
    birth = _single(clues.get("birth_dates") or set())
    if birth and _birth_match(birth, str(panda.get("birth_date") or "")):
        score += 2
    if _single(clues.get("genders") or set()) and not _gender_conflict(clues, panda):
        if sex(str(panda.get("gender") or "")) in {"雌性", "雄性"}:
            score += 2
    location = _single(clues.get("locations") or set())
    if location and (_location_match(location, str(panda.get("current_location") or ""))
                     or _location_text_match(location, panda)):
        score += 2
    text = _panda_text(panda)
    partners = set(clues.get("partners") or ()) | set(clues.get("co_mentions") or ())
    for value in partners:
        if _mention_variants(value) & panda_names(panda):
            continue
        if any(_text_mentions(text, mention) for mention in {value} | _canonical_mentions({value}, pandas, panda)):
            score += 2
    for value in (clues.get("mothers") or set()) | (clues.get("fathers") or set()):
        if _mention_variants(value) & panda_names(panda):
            continue
        if any(_text_mentions(text, mention) for mention in {value} | _canonical_mentions({value}, pandas, panda)):
            score += 1
    return score


def _unique_candidates(candidates: list[dict]) -> dict | None:
    unique: dict[str, dict] = {}
    for panda in candidates:
        unique.setdefault(panda["id"], panda)
    return next(iter(unique.values())) if len(unique) == 1 else None


def _name_match(fact: dict, panda: dict) -> bool:
    return normalized_name(fact.get("panda_name") or "") in panda_names(panda)


@dataclass
class IdentityMatch:
    baseline: dict | None = None
    candidates: list[dict] = field(default_factory=list)
    matched_by: str = "unlisted"
    reason: str = ""
    ambiguous: bool = False


def resolve_identity(fact: dict, pandas: list[dict], clues: dict | None = None, *,
                     allow_gender_conflict: bool | None = None) -> IdentityMatch:
    clues = clues or fact_clues(fact)
    if allow_gender_conflict is None:
        allow_gender_conflict = fact.get("category") == "gender"
    studbook = clues.get("studbook_id") or ""
    legacy_id = clues.get("legacy_id") or ""
    key_matches = [
        panda for panda in pandas
        if (legacy_id and panda.get("legacy_panda_id")
            and normalized(str(panda["legacy_panda_id"])) == legacy_id)
        or (not legacy_id and studbook and panda.get("studbook_id")
            and normalized(str(panda["studbook_id"])) == studbook)
    ]
    variants = clue_name_variants(clues)
    name_matches = [panda for panda in pandas if variants & panda_names(panda)]
    candidates = list({panda["id"]: panda for panda in [*key_matches, *name_matches]}.values())

    if legacy_id:
        match = _unique_candidates([p for p in key_matches if normalized(str(p.get("legacy_panda_id"))) == legacy_id])
        if match:
            alias_match = bool(variants & panda_names(match))
            birth = _single(clues.get("birth_dates") or set())
            gender = _single(clues.get("genders") or set())
            birth_ok = bool(birth and _birth_match(birth, str(match.get("birth_date") or "")))
            gender_ok = bool(gender and gender == sex(str(match.get("gender") or "")))
            if alias_match or (birth_ok and gender_ok):
                return IdentityMatch(match, candidates or [match], "legacy_id", "按 legacy_panda_id 与名称/辅助线索唯一匹配")
            return IdentityMatch(None, candidates or [match], "legacy_unconfirmed",
                                 "legacy_panda_id 唯一，但名称/别名与出生、性别线索不一致", True)

    if studbook:
        keyed = [panda for panda in key_matches if panda.get("studbook_id")
                 and normalized(str(panda["studbook_id"])) == studbook]
        if len(keyed) == 1:
            panda = keyed[0]
            alias_match = bool(variants & panda_names(panda))
            birth = _single(clues.get("birth_dates") or set())
            gender = _single(clues.get("genders") or set())
            birth_ok = bool(birth and _birth_match(birth, str(panda.get("birth_date") or "")))
            gender_ok = bool(gender and gender == sex(str(panda.get("gender") or "")))
            if _birth_conflict(clues, panda):
                return IdentityMatch(None, candidates or keyed, "birth_conflict", "谱系号对应个体与网页出生日期矛盾", True)
            if alias_match:
                return IdentityMatch(panda, candidates, "alias" if not _name_match(fact, panda) else "name_studbook",
                                     "谱系号与名称/别名共同确认")
            if birth_ok and gender_ok:
                return IdentityMatch(panda, candidates, "studbook_joint", "谱系号与出生日期、性别共同确认")
            return IdentityMatch(None, candidates or keyed, "studbook_unconfirmed",
                                 "谱系号唯一，但缺少名称/别名或出生日期与性别的联合印证", True)
        if len(keyed) > 1:
            named = [panda for panda in keyed if variants & panda_names(panda)]
            pool = named or keyed
            compatible = [p for p in pool if not (_birth_conflict(clues, p) or _gender_conflict(clues, p))]
            if len(compatible) == 1:
                return IdentityMatch(compatible[0], candidates, "studbook_joint", "重复谱系号下按名称与辅助线索唯一确认")
            if len(compatible) > 1:
                scored = sorted(((_identity_score(clues, p, pandas), p) for p in compatible), key=lambda item: (-item[0], item[1]["id"]))
                if scored[0][0] > 0 and scored[0][0] > scored[1][0]:
                    return IdentityMatch(scored[0][1], candidates, "studbook_joint", "重复谱系号下按出生、性别、现居地与亲属线索唯一确认")
            return IdentityMatch(None, candidates or keyed, "duplicate_studbook",
                                 "同一谱系号对应多个个体，现有线索不足以唯一确认", True)

    if not name_matches:
        return IdentityMatch(None, [], "unlisted", "底库中没有对应个体")

    allow_gender_conflict = bool(allow_gender_conflict and len(name_matches) == 1)
    compatible = [panda for panda in name_matches
                  if not (_birth_conflict(clues, panda)
                          or (_gender_conflict(clues, panda) and not allow_gender_conflict))]
    if len(compatible) == 1:
        panda = compatible[0]
        return IdentityMatch(panda, candidates, "alias" if not _name_match(fact, panda) else "name",
                             "名称/别名匹配且无出生或性别矛盾")
    if len(compatible) > 1:
        disambiguated = [p for p in compatible if not _location_conflict(clues, p)]
        pool = disambiguated or compatible
        if len(pool) == 1:
            return IdentityMatch(pool[0], candidates, "name_joint", "同名个体按出生、性别、现居地与亲属线索唯一确认")
        scored = sorted(((_identity_score(clues, p, pandas), p) for p in pool), key=lambda item: (-item[0], item[1]["id"]))
        if scored[0][0] > 0 and (len(scored) == 1 or scored[0][0] > scored[1][0]):
            return IdentityMatch(scored[0][1], candidates, "name_joint", "同名个体按出生、性别、现居地与亲属线索唯一确认")
        return IdentityMatch(None, candidates, "ambiguous_name",
                             "存在多个同名个体，现有线索不足以唯一确认", True)
    if len(name_matches) == 1:
        return IdentityMatch(None, [], "unlisted_name_conflict",
                             "名称与底库同名个体的出生日期或性别线索矛盾，按未收录个体处理")
    return IdentityMatch(None, candidates, "ambiguous_name",
                         "存在多个同名个体且线索相互矛盾", True)


def matching_pandas(fact: dict, pandas: list[dict]) -> tuple[list[dict], list[dict]]:
    clues = fact_clues(fact)
    variants = clue_name_variants(clues)
    key = clues["studbook_id"]
    legacy_id = clues["legacy_id"]
    by_name = [panda for panda in pandas if variants & panda_names(panda)]
    by_key = [panda for panda in pandas if (
        (key and panda.get("studbook_id") and normalized(panda["studbook_id"]) == key)
        or (legacy_id and panda.get("legacy_panda_id") and normalized(str(panda["legacy_panda_id"])) == legacy_id)
    )]
    return by_name, by_key


def identified_panda(fact: dict, pandas: list[dict]) -> dict | None:
    return resolve_identity(fact, pandas).baseline


def sex(value: str) -> str:
    text = _PROFILE_LABELS["gender"].sub("", quote_text(value)).casefold().strip(punctuation + "，。！？：；、 ")
    if text in {"雌", "母", "雌性", "female", "femelle", "f"}:
        return "雌性"
    if text in {"雄", "公", "雄性", "male", "mâle", "m"}:
        return "雄性"
    return text


def normalized_value(category: str, value: str) -> str:
    if category == "gender":
        return sex(value)
    if category == "birth":
        parsed = parse_multilingual_date(value)
        if parsed:
            return parsed
    return normalized(value).strip(punctuation + "，。！？：；、 ")


def field_value(category: str, fields: dict) -> str | None:
    for key in FIELD_ALIASES.get(category, ()):
        item = fields.get(key)
        if key == "studbook_id" and isinstance(item, int) and not isinstance(item, bool):
            item = str(item)
        if isinstance(item, str) and item.strip():
            return item.strip()
    return None


def mentioned_value(category: str, value: str, quote: str) -> bool:
    if category == "gender" and sex(value) in {"雌性", "雄性"}:
        if sex(quote) == sex(value):
            return True
        pattern = (r"雌性|\b(?:female|femelle|f)\b" if sex(value) == "雌性" else r"雄性|\b(?:male|mâle|m)\b")
        return bool(re.search(pattern, quote, re.I))
    if category == "birth":
        parsed = parse_multilingual_date(value) or value
        if parsed in extract_all_dates(quote):
            return True
        parts = parsed.split("-")
        if len(parts) == 3 and all(part.isdigit() for part in parts):
            year, month, day = parts
            if re.search(rf"{year}[-/年]0?{int(month)}[-/月]0?{int(day)}(?!\d)", quote):
                return True
    return normalized(value) in normalized(quote)


def birth_value_supported(value: str, quote: str) -> bool:
    target = parse_multilingual_date(value)
    if not target:
        return False
    for clause in re.split(r"[。！？；;!?]", quote):
        for label in BIRTH_CONTEXT.finditer(clause):
            following = re.split(r"[，。；;]|,(?!\s*(?:18|19|20)\d{2}\b)", clause[label.end():], maxsplit=1)[0]
            if parse_multilingual_date(following[:100]) == target:
                return True
            # Chinese prose also places the date immediately before 出生.
            preceding = re.search(r"\d{4}年\d{1,2}月\d{1,2}日\s*$", clause[:label.start()])
            if preceding and parse_multilingual_date(preceding[0]) == target:
                return True
    return False


NEGATION_SPECULATION = re.compile(
    r"(?:并未|尚未|未能|绝非|不可能|预计可能|传闻|谣传|网传|辟谣|并非|未曾|否认"
    r"|\b(?:no longer|not|never|reportedly|unconfirmed|rumou?red)\b"
    r"|\b(?:ne\s+|n['’])[^.!?;]{1,50}\b(?:pas|plus|jamais)\b)", re.I,
)
HISTORICAL_CLAUSE = re.compile(
    r"(?:曾居|曾赴|曾于|此前|原居|昔日|当年|曾经|曾生活|曾旅居|抵达|迁往|迁至|转入|回国|返回|去世|离世|死亡"
    r"|est\s+arriv[ée]e?\s+en|a\s+s[ée]journ[ée]|avait|a\s+quitt[ée]|retourn[ée]e?\s+en|d[ée]c[ée]d[ée]"
    r"|arrived\s+in|lived\s+in|returned\s+to|moved\s+(?:to|from|back)|relocated|"
    r"went\s+on\s+(?:public\s+)?display|debuted|transferred|died)",
    re.I,
)
CURRENT_CLAIM = re.compile(r"(?:现居|目前|如今|当前|actuellement|aujourd'hui|vit\s+[àa]|r[ée]side|currently|now\s+lives)", re.I)


def check_multi_subject(panda_name: str, quote: str, statement: str, value: str | None) -> bool:
    norm_target = normalized_name(panda_name)
    if not norm_target:
        return False
    clauses = re.split(r"[,，。；;!?！？\n]+", quote)
    target_token = value or statement
    if not target_token:
        return False
    other_panda_clauses = [
        c for c in clauses
        if "大熊猫" in c and norm_target not in normalized_name(c)
    ]
    if not other_panda_clauses:
        return False
    for clause in clauses:
        if normalized(target_token) in normalized(clause):
            if "大熊猫" in clause and norm_target not in normalized_name(clause):
                return True
    return False


def check_historical_misattribution(category: str, quote: str, statement: str, value: str | None) -> bool:
    if category != "location" or not value:
        return False
    if CURRENT_CLAIM.search(statement) and not HISTORICAL_CLAUSE.search(statement):
        for clause in re.split(r"[,，。；;!?！？\n]+", quote):
            if normalized(value) in normalized(clause) and HISTORICAL_CLAUSE.search(clause) and not CURRENT_CLAIM.search(clause):
                return True
    return False

def supports_studbook(value: str, quote: str) -> bool:
    return any(normalized(match[1]) == normalized(value) for match in STUDBOOK.finditer(quote))


def facts_for_target(fact: dict, target: dict, pandas: list[dict]) -> bool:
    target_name, target_key = target.get("panda_name"), target.get("studbook_id")
    target_panda = next((panda for panda in pandas if panda["id"] == target.get("panda_id")), None)
    if target_panda is None and (target_name or target_key):
        target_panda = identified_panda({"panda_name": target_name or "", "studbook_id": target_key}, pandas)
    if not (target_name or target_key or target_panda):
        return True
    names = panda_names(target_panda) if target_panda else set()
    if target_name:
        names.add(normalized_name(target_name))
    return normalized_name(fact["panda_name"]) in names or bool(target_key and fact["studbook_id"]
            and normalized(target_key) == normalized(fact["studbook_id"]))


def extract_facts(raw_facts: list[dict], page: dict, text: str, site: dict | None,
                  *, directory_records: Sequence[dict] = (), listing_dates: Sequence[tuple[str, str]] = ()) -> list[dict]:
    lines = [line for raw_line in text[:8000].splitlines() if (line := quote_text(raw_line))]
    body = " ".join(lines)
    line_ends = list(accumulate(len(line) + 1 for line in lines))
    page_title = page.get("title") or ""
    facts = []
    seen = set()
    directory_evidence = {
        (normalized_name(record["panda_name"]), quote_text(record["raw_text"])): record
        for record in directory_records
    }
    dated_headlines = [(quote_text(row), value) for row, value in listing_dates]
    for raw in raw_facts[:20]:
        try:
            item = ModelFact.model_validate(raw)
        except ValidationError:
            continue
        statement = item.fact_statement.strip()
        if not statement or not is_valid_panda_name(item.panda_name):
            continue
        quoted = quote_text(item.verbatim_quote)
        pos = body.find(quoted) if quoted else -1
        grounded = bool(quoted and pos >= 0)
        directory_record = directory_evidence.get((normalized_name(item.panda_name), quoted), {})
        preceding_text = body[:pos] if pos >= 0 else ""
        structured = {key: str(value) if value is not None else None for key, value in item.structured_fields.items()
                      if len(key) <= 60 and (not isinstance(value, str) or len(value) <= 400)}
        structured = normalize_structured_fields(structured)
        flags = set(item.redline_flags) & FLAGS
        flags.update(risk_flags(quote_text(f"{statement} {item.verbatim_quote} {structured}")))
        if SEX_CORRECTION.search(f"{statement} {quoted}"):
            flags.add("gender_correction")
        category = item.category
        value = field_value(category, structured)
        if category == "birth":
            has_age = bool(
                structured.get("age")
                or structured.get("arrival_age")
                or (value and _AGE_VALUE_RE.match(value.strip()))
            )
            parsed_birth = parse_multilingual_date(value) if value else None
            if has_age and not (parsed_birth and len(parsed_birth) >= 7):
                continue
        if category in {"birth", "other"} and structured and structured.keys() <= _DERIVED_PROFILE_FIELDS:
            continue
        if category == "birth" and value and mentioned_value(category, value, quoted):
            directory_birth = parsed_birth and parsed_birth == directory_record.get("birth_date")
            listing_date = any(parsed_birth == listed and quoted in row for row, listed in dated_headlines)
            if not directory_birth and (listing_date or not birth_value_supported(value, quoted)):
                continue
        if category != "birth":
            for key in (*FIELD_ALIASES["birth"], "birth_year"):
                if key in structured and not birth_value_supported(structured[key] or "", quoted):
                    del structured[key]
        if category == "location":
            has_transfer = bool(structured.get("transfer_date") or structured.get("arrival_date"))
            if (has_transfer or HISTORICAL_CLAUSE.search(f"{statement} {quoted}")) and not CURRENT_CLAIM.search(statement):
                category = "event"
        if category == "gender" and not value:
            genders = [gender for gender in ("雌性", "雄性") if mentioned_value("gender", gender, quoted)]
            if len(genders) == 1:
                value = structured["gender"] = genders[0]
        if category == "birth" and not value:
            derived_birth = _quote_birth_date(quoted)
            if derived_birth:
                value = structured["birth_date"] = derived_birth
        claimed_studbook = item.studbook_id.strip() if item.studbook_id else None
        claimed_key = normalized(claimed_studbook) if claimed_studbook else ""
        quote_studbooks = {normalized(match[1]) for match in STUDBOOK.finditer(quoted)}
        source_studbooks = set(quote_studbooks)
        directory_studbook = normalized(directory_record.get("studbook_id") or "")
        if not source_studbooks and re.fullmatch(r"[a-z]*\d{2,12}", directory_studbook):
            source_studbooks.add(directory_studbook)
        quote_conflict = bool(claimed_key and quote_studbooks and claimed_key not in quote_studbooks)
        title_subject = page_title_matches(page_title, panda_name_variants(item.panda_name))
        page_studbook = bool(
            claimed_studbook and not quote_conflict and supports_studbook(claimed_studbook, body)
        )
        has_studbook = (not claimed_studbook or claimed_key in source_studbooks
                        or (page_studbook and title_subject))
        if claimed_key and source_studbooks and claimed_key not in source_studbooks and not page_studbook:
            flags.add("studbook_name_conflict")
        label = _PROFILE_LABELS.get(category)
        profile_label = label.match(quoted) if label else None
        structured_profile = bool(profile_label or (category == "gender" and sex(quoted) in {"雌性", "雄性"}))
        profile_anchors = set()
        if grounded and structured_profile and body.count(quoted) == 1:
            line_index = bisect_right(line_ends, pos)
            for line in reversed(lines[max(0, line_index - 12):line_index]):
                if label.match(line):
                    break
                profile_anchors.add(normalized_name(line))
            else:
                title_heading = re.split(r"\s[-–—·|]\s*|[·|]", page_title, maxsplit=1)[0]
                profile_anchors.add(normalized_name(title_heading))
        status_supported = False
        if category == "other" and profile_label:
            value = structured.get("life_status") or structured.get("status")
            status = _LIFE_STATUS.get(normalized(value or ""))
            status_supported = bool(status and status == _LIFE_STATUS.get(normalized(quoted[profile_label.end():]).strip(punctuation)))
        literal = normalized_value(category, statement) in normalized(quoted)
        value_supported = status_supported if category == "other" else bool(value and mentioned_value(category, value, quoted))
        claim_grounded = grounded and (value_supported if value else literal)
        claim_blocked = False
        if check_multi_subject(item.panda_name, quoted, statement, value):
            claim_grounded, claim_blocked = False, True
        if check_historical_misattribution(category, quoted, statement, value):
            claim_grounded, claim_blocked = False, True
        if NEGATION_SPECULATION.search(quoted):
            claim_grounded, claim_blocked = False, True
        published_at = page["published_on"]
        raw_event = (
            item.event_time
            or item.event_date
            or structured.get("event_time")
            or structured.get("event_date")
            or structured.get("transfer_date")
            or structured.get("arrival_date")
        )
        raw_valid = (item.valid_from or item.effective_date or structured.get("valid_from")
                     or structured.get("effective_date") or (structured.get("birth_date") if category == "birth" else None))
        quote_dates = extract_all_dates(quoted)
        event_time = grounded_date(raw_event, quote_dates)
        valid_from = grounded_date(raw_valid, quote_dates)
        explicit_events = {
            parsed for value in (raw_event, *(structured.get(key) for key in _EVENT_DATE_KEYS))
            if value and (parsed := parse_multilingual_date(str(value)))
        }
        needs_publication = (
            (category not in {"birth", "gender", "identity", "kinship", "location"} and not status_supported)
            or bool(category != "birth" and (raw_event or raw_valid))
            or bool(_NEWS_TIMING.search(f"{statement} {quoted}"))
        )
        statement_dates = {value for value in extract_all_dates(statement) if len(value) >= 7}
        if ((raw_event and not event_time) or (raw_valid and not valid_from)
                or any(not grounded_date(value, quote_dates) for value in statement_dates)):
            claim_grounded, claim_blocked = False, True
        tier = "C_unverified"
        if claim_grounded and site and (published_at or not needs_publication):
            tier = "A_verified" if published_at and site["trust_tier"] == "A_official" else "B_inferred"
        if not raw_event and (match := re.search(r"(?:19|20)\d{2}[-/年]\d{1,2}[-/月]\d{1,2}(?:日)?", statement)):
            event_time = grounded_date(match[0], quote_dates)
        if not valid_from and category == "location":
            valid_from = event_time
        dedup = (normalized_name(item.panda_name), claimed_studbook, category, normalized(statement), quoted)
        if dedup in seen:
            continue
        seen.add(dedup)
        facts.append(dict(
            id=f"fact_{uuid4().hex}", page_id=page["id"], panda_name=item.panda_name, studbook_id=claimed_studbook,
            category=category, fact_statement=statement, structured_fields=structured, verbatim_quote=item.verbatim_quote,
            quote_grounded=grounded, source_url=page["url"], source_name=site["name"] if site else page["domain"],
            published_on=published_at, published_at=published_at, event_time=event_time, valid_from=valid_from,
            observed_on=page.get("observed_on"),
            evidence_tier=tier, redline_flags=sorted(flags),
            triage_outcome=None, triage_reason=None, publish_queue_id=None, conflict_id=None,
            subject_anchored_in_page=False, corroboration_status=None, corroboration_sources=[],
            _claim_grounded=claim_grounded, _claim_blocked=claim_blocked,
            _studbook_grounded=has_studbook, _page_studbook_grounded=page_studbook, _is_watched=bool(site),
            _trust_tier=site["trust_tier"] if site else None,
            _domain=page["domain"], _digest=page["content_sha256"], _value=value,
            _page_title=page_title, _preceding_text=preceding_text,
            _profile_anchors=profile_anchors, _needs_publication=needs_publication,
            _event_dates=sorted(explicit_events),
        ))
    return facts


def grounded_date(value: str | None, dates: set[str]) -> str | None:
    parsed = parse_multilingual_date(value)
    if parsed and any(item == parsed or item.startswith(parsed + "-") for item in dates):
        return parsed
    return None


def identity_flags(fact: dict, pandas: list[dict], baseline: dict | None, *, matched_by: str = "") -> set[str]:
    flags = set(fact["redline_flags"])
    by_name, by_key = matching_pandas(fact, pandas)
    key = normalized(fact["studbook_id"] or "")
    if matched_by != "studbook_joint" and (
            (by_key and any(p not in by_name for p in by_key))
            or (not by_key and len(by_name) > 1 and baseline is None)
            or (key and not by_key and any(panda["studbook_id"] for panda in by_name))):
        flags.add("studbook_name_conflict")
    if baseline and baseline["gender"] and fact["category"] == "gender" and fact["_value"]:
        previous = sex(baseline["gender"])
        current = sex(fact["_value"])
        if previous in {"雌性", "雄性"} and current in {"雌性", "雄性"} and previous != current:
            flags.add("gender_correction")
    return flags


def supports_subject(fact: dict, baseline: dict | None) -> bool:
    aliases = {normalized_name(part) for part in re.split(r"[（()）]", fact["panda_name"]) if normalized_name(part)}
    aliases.update(pinyin_aliases(fact["panda_name"]))
    if baseline:
        aliases.update(panda_names(baseline))
    quote = normalized_name(fact["verbatim_quote"])
    if any(alias in quote for alias in aliases) or bool(
        fact["studbook_id"] and supports_studbook(fact["studbook_id"], quote_text(fact["verbatim_quote"])),
    ):
        fact["subject_anchored_in_page"] = True
        return True
    if aliases.intersection(fact.get("_profile_anchors", ())):
        fact["subject_anchored_in_page"] = True
        return True
    label = _PROFILE_LABELS.get(fact["category"])
    raw_quote = quote_text(fact["verbatim_quote"])
    structured_profile = bool(
        (label and label.match(raw_quote))
        or (fact["category"] == "gender" and sex(raw_quote) in {"雌性", "雄性"})
    )
    if fact["quote_grounded"] and structured_profile and page_title_matches(
            fact.get("_page_title") or "", aliases):
        fact["subject_anchored_in_page"] = True
        return True
    if _PRONOUN_SUBJECT_RE.search(fact["verbatim_quote"]):
        anchor = f"{fact.get('_page_title') or ''} {fact.get('_preceding_text') or ''}"
        anchor_text = normalized_name(anchor)
        if any(alias in anchor_text for alias in aliases) or bool(
            fact["studbook_id"] and supports_studbook(fact["studbook_id"], anchor),
        ):
            fact["subject_anchored_in_page"] = True
            return True
    return False


def domain_family(host: str) -> str:
    parts = host.split(".")
    suffix = ".".join(parts[-2:])
    return ".".join(parts[-3:]) if suffix in {"com.cn", "org.cn", "gov.cn", "net.cn", "co.uk", "com.au"} else suffix


def comparable_field(fact: dict) -> str:
    category = fact["category"]
    fields = fact["structured_fields"]
    if category == "kinship":
        role = next((key for key in FIELD_ALIASES[category] if fields.get(key)), None)
        return role or normalized(fact["fact_statement"])
    if category in {"event", "other"}:
        return normalized(fact["fact_statement"])
    return ""


def publication_fields(fact: dict) -> dict:
    category = fact["category"]
    value = field_value(category, fact["structured_fields"])
    supported = bool(value) and mentioned_value(category, value, fact["verbatim_quote"])
    if value and not supported and fact.get("_agent_cross_lingual"):
        supported = bool(fact.get("quote_grounded") or fact.get("_claim_grounded"))
    if not value or not supported:
        return {}
    if category == "location":
        display = fact["structured_fields"].get("location_zh") or value
        return {"current_location": display[:120]}
    if category == "gender" and sex(value) in {"雌性", "雄性"}:
        return {"gender": sex(value)}
    if category == "birth":
        parsed = parse_multilingual_date(value) or value
        try:
            return {"birth_date": date.fromisoformat(parsed).isoformat()}
        except ValueError:
            return {}
    if category == "identity":
        if fact["structured_fields"].get("studbook_id") is not None:
            return {"studbook_id": value[:24]}
        return {"name": value[:120]}
    return {}


def fact_effective_time(fact: dict) -> str | None:
    return parse_multilingual_date(fact.get("valid_from") or fact.get("event_time") or "")


def _page_aux_context(facts: list[dict]) -> dict[tuple[str, str], dict]:
    ctx: dict[tuple[str, str], dict] = defaultdict(dict)
    for f in facts:
        if not (f["_claim_grounded"] and f["_studbook_grounded"]):
            continue
        key = (f.get("page_id") or "", normalized_name(f["panda_name"]))
        sf = f.get("structured_fields") or {}
        if f["category"] == "birth":
            bval = field_value("birth", sf) or f.get("_value")
            if bval and (parsed := parse_multilingual_date(bval)):
                ctx[key].setdefault("birth_date", parsed)
        if sf.get("birth_date"):
            if parsed := parse_multilingual_date(str(sf["birth_date"])):
                ctx[key].setdefault("birth_date", parsed)
        if sf.get("birth_year"):
            ctx[key].setdefault("birth_year", str(sf["birth_year"]).strip()[:4])
        if f["category"] == "gender" and f.get("_value"):
            if sex(f["_value"]) in {"雌性", "雄性"}:
                ctx[key].setdefault("gender", sex(f["_value"]))
    return ctx


def _quote_birth_date(quote: str) -> str | None:
    candidates = sorted(item for item in extract_all_dates(quote)
                        if len(item) == 10 and birth_value_supported(item, quote))
    return candidates[0] if len(candidates) == 1 else None


def _profile_claim_evidence(fact: dict) -> bool:
    if not (fact["_is_watched"] and fact["quote_grounded"] and fact["subject_anchored_in_page"]):
        return False
    if fact.get("_claim_blocked") or not fact["_studbook_grounded"] or fact["redline_flags"]:
        return False
    category = fact["category"]
    structured = fact["structured_fields"]
    quote = quote_text(fact["verbatim_quote"])
    value = field_value(category, structured)
    if category == "kinship":
        if value and mentioned_value(category, value, quote):
            return True
        role = re.match(r"^(mother|father|mère|père|母亲|父亲)\s*[:：]?\s*(.+)$", quote, re.I)
        partner = role[2].strip(punctuation + " …") if role else ""
        if not role or not 2 <= len(partner) <= 80:
            return False
        key = {"mère": "mother", "père": "father", "母亲": "mother", "父亲": "father"}.get(
            role[1].lower(), role[1].lower())
        structured[key] = partner
        fact["_value"] = partner
        return True
    label = _PROFILE_LABELS.get(category)
    match = label.match(quote) if label else None
    remainder = quote[match.end():].strip(punctuation + "，。！？：；、 \t\n") if match else ""
    if category == "gender":
        quoted_sex = sex(quote)
        if not match or quoted_sex not in {"雌性", "雄性"} or (value and sex(value) != quoted_sex):
            return False
        if not value:
            structured["gender"] = quoted_sex
            fact["_value"] = quoted_sex
        return True
    if category == "birth":
        target = parse_multilingual_date(value or "")
        if not target and remainder:
            target = parse_multilingual_date(remainder[:80])
        if not target:
            target = _quote_birth_date(quote)
        if not (target and len(target) == 10 and birth_value_supported(target, quote)):
            return False
        structured.setdefault("birth_date", target)
        fact["_value"] = value or target
        return True
    if category == "location":
        if not match:
            return False
        if value:
            return mentioned_value(category, value, quote)
        if not 2 <= len(remainder) <= 120:
            return False
        structured["location"] = remainder
        fact["_value"] = remainder
        return True
    if category == "other":
        status = _LIFE_STATUS.get(normalized(remainder))
        if not status or (value and _LIFE_STATUS.get(normalized(value)) != status):
            return False
        if not value:
            structured["life_status"] = status
            fact["_value"] = status
        return True
    return False


def _informational_skip(fact: dict) -> bool:
    return bool(fact["_is_watched"] and fact["category"] in {"event", "other"}
                and fact["quote_grounded"] and not fact["redline_flags"]
                and not fact.get("_claim_blocked"))


_EVENT_TERMS = re.compile(
    r"出生|去世|死亡|离世|抵达|迁往|迁至|迁居|搬家|展出|亮相|回国|返回|放归|救助|繁育|产下|幼崽|首次"
)
_EVENT_LOCATION = re.compile(r"[\u4e00-\u9fff]{2,12}(?:基地|动物园|保护中心|研究基地|生态园)")


def baseline_timeline_text(baseline: dict) -> str:
    events = baseline.get("events") or []
    statements = []
    for event in events:
        if isinstance(event, dict):
            statements.append(str(event.get("statement") or event.get("description") or event.get("title") or ""))
        else:
            statements.append(str(event))
    return normalized(" ".join([
        str(baseline.get("summary") or ""), str(baseline.get("base_summary") or ""),
        str(baseline.get("grow_history") or ""), str(baseline.get("birth_date") or ""),
        str(baseline.get("die_time") or ""), str(baseline.get("current_location") or ""),
        *statements,
    ]))


def _date_pair_match(left: str, right: str) -> bool:
    if left == right:
        return True
    if len(left) == 4 and right.startswith(left):
        return True
    if len(right) == 4 and left.startswith(right):
        return True
    return len(left) >= 7 and len(right) >= 7 and left[:7] == right[:7]


def event_in_baseline(fact: dict, baseline: dict) -> bool:
    if fact.get("category") not in {"event", "kinship", "other"}:
        return False
    timeline = baseline_timeline_text(baseline)
    statement = normalized(fact.get("fact_statement") or "")
    if not timeline or not statement:
        return False
    if len(statement) >= 6 and statement in timeline:
        return True
    quote = fact.get("verbatim_quote") or ""
    statement_dates = extract_all_dates(f"{statement} {quote}")
    timeline_dates = extract_all_dates(timeline)
    dated = any(_date_pair_match(a, b) for a in statement_dates for b in timeline_dates)
    if not dated:
        return False
    terms = set(_EVENT_TERMS.findall(statement))
    baseline_terms = set(_EVENT_TERMS.findall(timeline))
    if terms & baseline_terms:
        return True
    locations = {normalize_location_text(item) for item in re.findall(r"[\u4e00-\u9fff]{2,12}(?:基地|动物园|保护中心|研究基地|生态园)", statement)}
    return any(normalized(location) in timeline for location in locations)


def field_comparison(fact: dict, baseline: dict | None) -> dict:
    category = fact.get("category") or "other"
    field_key = BASELINE_FIELDS.get(category, "fact_statement")
    baseline_value = baseline.get(field_key) if baseline and field_key != "fact_statement" else None
    candidate_value = fact.get("_value") or field_value(category, fact.get("structured_fields") or {}) or fact.get("fact_statement")
    if not baseline:
        status = "missing_baseline"
    elif baseline_value and normalized_value(category, str(candidate_value)) == normalized_value(category, str(baseline_value)):
        status = "match"
    elif not baseline_value:
        status = "new_value"
    else:
        status = "conflict"
    labels = {"current_location": "现居地", "gender": "性别", "birth_date": "出生日期", "studbook_id": "谱系号"}
    return {
        "field_key": field_key,
        "field_label": labels.get(field_key, "事实描述"),
        "baseline_value": baseline_value,
        "candidate_value": candidate_value,
        "fact_id": fact.get("id"),
        "evidence": {
            "verbatim_quote": fact.get("verbatim_quote"),
            "source_url": fact.get("source_url"),
            "source_name": fact.get("source_name"),
            "published_on": fact.get("published_on") or fact.get("observed_on"),
        },
        "status": status,
        "conflict_id": fact.get("conflict_id"),
    }


def timeline_event(fact: dict) -> dict:
    event_time = fact.get("event_time") or fact.get("valid_from")
    collected_on = event_time or fact.get("published_on") or fact.get("observed_on")
    return {
        "event_time": collected_on,
        "date_kind": "event" if event_time else "collected",
        "statement": fact.get("fact_statement"),
        "fact_id": fact.get("id"),
        "evidence": {
            "verbatim_quote": fact.get("verbatim_quote"),
            "source_url": fact.get("source_url"),
            "source_name": fact.get("source_name"),
        },
    }


def summarize_candidates(candidates: list[dict]) -> str:
    parts = []
    for panda in candidates[:6]:
        details = [panda.get("name") or "未命名"]
        if panda.get("studbook_id"):
            details.append(f"谱系号{panda['studbook_id']}")
        if panda.get("gender"):
            details.append(str(panda["gender"]))
        if panda.get("birth_date"):
            details.append(f"生于{panda['birth_date']}")
        if panda.get("current_location"):
            details.append(f"现居{panda['current_location']}")
        parts.append("（" + "，".join(details) + "）")
    return "；".join(parts)


def identity_reason(match: IdentityMatch, fact: dict) -> str:
    if match.candidates:
        return f"{match.reason}。候选底库记录：{summarize_candidates(match.candidates)}。请人工确认网页信息对应的个体。"
    return f"{match.reason}。网页提到「{fact.get('panda_name')}」，但底库中暂无对应记录，请人工核实是否为新个体。"


def classify_facts(facts: list[dict], pandas: list[dict], target: dict,
                   *, extraction_complete: bool) -> list[tuple[dict | None, list[dict], str | None]]:
    by_name, by_studbook = defaultdict(set), defaultdict(set)
    groups = defaultdict(list)
    page_clues = page_clue_context(facts)
    page_categories: dict[tuple[str, str], set[str]] = defaultdict(set)
    for fact in facts:
        if fact.get("quote_grounded"):
            context = (fact.get("page_id") or "", normalized_name(fact["panda_name"]))
            page_categories[context].add(fact["category"])
    co_mentions = page_co_mentions(facts, pandas)
    identities: dict[tuple[str, str], IdentityMatch] = {}
    for fact in facts:
        if not facts_for_target(fact, target, pandas):
            continue
        context_key = (fact.get("page_id") or "", normalized_name(fact["panda_name"]))
        clues = page_clues.get(context_key)
        clues = merge_clues({}, clues) if clues else fact_clues(fact)
        if co_mentions.get(context_key):
            merge_clues(clues, {"co_mentions": co_mentions[context_key]})
        if context_key in page_clues:
            match = identities.get(context_key)
            if match is None:
                match = identities[context_key] = resolve_identity(
                    fact, pandas, clues,
                    allow_gender_conflict="gender" in page_categories.get(context_key, set()),
                )
        else:
            match = resolve_identity(fact, pandas, clues)
        baseline = match.baseline
        if not supports_subject(fact, baseline):
            fact["_claim_grounded"] = False
            fact["evidence_tier"] = "C_unverified"
        elif not fact["_claim_grounded"] and _profile_claim_evidence(fact):
            fact["_claim_grounded"] = True
            fact["_needs_publication"] = False
            fact["evidence_tier"] = (
                "A_verified" if fact["published_on"] and fact["_trust_tier"] == "A_official" else "B_inferred")
        if fact.get("subject_anchored_in_page") and fact.get("_page_studbook_grounded"):
            fact["_studbook_grounded"] = True
        flags = identity_flags(fact, pandas, baseline, matched_by=match.matched_by)
        if match.ambiguous:
            flags.add("studbook_name_conflict")
        name = normalized_name(fact["panda_name"])
        key = normalized(fact["studbook_id"] or "")
        if key and fact["quote_grounded"] and fact["_studbook_grounded"]:
            canonical = baseline["id"] if baseline and name in panda_names(baseline) else name
            by_name[canonical].add(key)
            by_studbook[key].add(canonical)
        fact["redline_flags"] = sorted(flags)
        fact["_baseline"] = baseline
        fact["_identity"] = match
        fact["_clues"] = clues
        fact["_name"] = name
        fact["_key"] = key
        fact["_canonical"] = baseline["id"] if baseline and name in panda_names(baseline) else name

    for fact in facts:
        if "_canonical" not in fact:
            continue
        key, canonical = fact["_key"], fact["_canonical"]
        match = fact["_identity"]
        name_conflict = len(by_name[canonical]) > 1
        key_conflict = bool(key and len(by_studbook[key]) > 1)
        category = fact["category"]
        if match.ambiguous:
            signature = "|".join(sorted(panda["id"] for panda in match.candidates)) or f"name:{fact['_name']}"
            group = (f"identity:{signature}", "identity", "")
        elif name_conflict or key_conflict:
            fact["redline_flags"] = sorted(set(fact["redline_flags"]) | {"studbook_name_conflict"})
            group = (f"name:{canonical}" if name_conflict else f"studbook:{key}", "identity", "")
        else:
            group = (fact["_baseline"]["id"] if fact["_baseline"] else canonical, category, comparable_field(fact))
        groups[group].append(fact)

    outputs = []
    for group_facts in groups.values():
        eligible = [fact for fact in group_facts if fact["quote_grounded"]]
        good = [fact for fact in eligible if fact["_claim_grounded"] and fact["_studbook_grounded"]]
        first_match = group_facts[0]["_identity"]
        identity_ambiguous = first_match.ambiguous
        baseline = next((fact["_baseline"] for fact in eligible if fact["_baseline"]), None)
        category = group_facts[0]["category"]
        values = {normalized_value(category, fact["_value"]) for fact in good if fact["_value"] and fact["category"] == category}
        known = baseline.get(BASELINE_FIELDS.get(category, "")) if baseline else None
        if category == "gender" and known and sex(known) not in {"雌性", "雄性"}:
            known = None
        base_valid_from = (date_iso((baseline.get("state_valid_from") or {}).get(BASELINE_FIELDS.get(category, ""), "") or "")
                           if baseline and category == "location" else None)
        id_conflict = (identity_ambiguous
                       or (len(eligible) > 1 and any(
                           len(by_name[fact["_canonical"]]) > 1 or len(by_studbook[fact["_key"]]) > 1 for fact in eligible)))
        competing = id_conflict
        if len(values) > 1 and not id_conflict:
            if category == "location":
                timed = [(fact_effective_time(f), normalized_value(category, f["_value"])) for f in good if f["_value"]]
                if timed and all(t for t, _ in timed):
                    by_time = defaultdict(set)
                    for t, v in timed:
                        by_time[t].add(v)
                    if all(len(vs) == 1 for vs in by_time.values()):
                        latest_t = max(by_time)
                        for f in good:
                            ft = fact_effective_time(f)
                            if ft and ft < latest_t:
                                f["_historical"] = True
                        values = by_time[latest_t]
                    else:
                        competing = True
                else:
                    competing = True
            else:
                competing = True
        flagged = {flag for fact in eligible for flag in fact["redline_flags"]}
        has_baseline_conflict = False
        if known and values - {normalized_value(category, known)}:
            if category == "location" and base_valid_from:
                for f in good:
                    if f.get("_historical"):
                        continue
                    fv = normalized_value(category, f["_value"] or "")
                    if not fv or fv == normalized_value(category, known):
                        continue
                    ft = fact_effective_time(f)
                    if not ft or ft == base_valid_from:
                        has_baseline_conflict = True
                    elif ft < base_valid_from:
                        f["_historical"] = True
            else:
                has_baseline_conflict = True
        if identity_ambiguous:
            conflict, reason = "identity_mismatch", (
                "identity_ambiguous" if len(first_match.candidates) > 1 else "identity_clue_conflict")
        elif competing:
            conflict, reason = "multi_source_competing", "competing_candidates"
        elif "studbook_name_conflict" in flagged:
            conflict, reason = "identity_mismatch", "redline_mandatory_review"
        elif flagged:
            conflict, reason = "redline_mandatory_review", "redline_mandatory_review"
        elif has_baseline_conflict:
            conflict, reason = "baseline_conflict", "conflict_with_baseline"
        else:
            conflict = reason = None

        for fact in group_facts:
            value = normalized_value(category, fact["_value"] or "")
            identical = bool(baseline and (normalized(fact["fact_statement"]) == normalized(baseline["summary"])
                             or (known and value == normalized_value(category, known))))
            if not fact["quote_grounded"]:
                outcome, detail = "needs_verification", "quote_ungrounded"
            elif conflict:
                outcome, detail = "conflict_review", reason
            elif fact.get("_historical"):
                outcome, detail = "unchanged", "historical_event_superseded"
            elif baseline and event_in_baseline(fact, baseline):
                outcome, detail = "unchanged", "already_in_timeline"
            elif not fact["_claim_grounded"] or not fact["_studbook_grounded"]:
                if _informational_skip(fact):
                    outcome, detail = "unchanged", "informational_event_skipped"
                else:
                    outcome, detail = "needs_verification", "claim_ungrounded"
            elif not extraction_complete:
                outcome, detail = "needs_verification", "extraction_incomplete"
            elif identical:
                outcome, detail = "unchanged", "already_matches_baseline"
            elif not fact["published_on"] and (not fact["_is_watched"] or fact["_needs_publication"]):
                if _informational_skip(fact):
                    outcome, detail = "unchanged", "informational_event_skipped"
                else:
                    outcome, detail = "needs_verification", "missing_published_date"
            else:
                if not fact["_is_watched"]:
                    claim = value or normalized(fact["fact_statement"])
                    sources = [other for other in good if other["published_on"] and not other.get("_historical")
                               and domain_family(fact["_domain"]) != domain_family(other["_domain"])
                               and fact["_digest"] != other["_digest"] and claim == (
                                   normalized_value(category, other["_value"]) if other["_value"]
                                   else normalized(other["fact_statement"]))
                               and fact_effective_time(fact) == fact_effective_time(other)]
                    fact["evidence_tier"] = "B_inferred" if sources else "C_unverified"
                    fact["corroboration_status"] = "corroborated" if sources else "uncorroborated"
                    fact["corroboration_sources"] = [dict(
                        url=other["source_url"], domain=other["_domain"], published_on=other["published_on"],
                        verbatim_quote=other["verbatim_quote"], matched=True,
                    ) for other in sources]
                if fact["evidence_tier"] == "C_unverified":
                    outcome, detail = "needs_verification", "unverified_external_domain"
                elif baseline is None:
                    outcome, detail = "new_panda_candidate", "unlisted_individual_candidate"
                else:
                    outcome, detail = "publish_queued", "no_conflict_verified"
            fact.update(triage_outcome=outcome, triage_reason=detail)
        outputs.append((baseline, group_facts, conflict))
    return outputs


def deterministic_facts_from_records(records: list[dict], page: dict) -> tuple[list[dict], bool]:
    if not records:
        return [], True
    raw_facts: list[dict] = []
    needs_ai = False
    for rec in records[:500]:
        if rec.get("needs_ai"):
            needs_ai = True
        name = (rec.get("panda_name") or "").strip()
        quote = (rec.get("raw_text") or "").strip()
        if not name or not quote:
            needs_ai = True
            continue
        studbook_id = rec.get("studbook_id")
        published_on = page.get("published_on")
        emitted = False
        if rec.get("location"):
            raw_facts.append({
                "panda_name": name,
                "studbook_id": studbook_id,
                "category": "location",
                "fact_statement": f"{name}现居{rec['location']}",
                "structured_fields": {"location": rec["location"]},
                "verbatim_quote": quote,
                "published_on": published_on,
                "redline_flags": [],
            })
            emitted = True
        if rec.get("birth_date"):
            raw_facts.append({
                "panda_name": name,
                "studbook_id": studbook_id,
                "category": "birth",
                "fact_statement": f"{name}出生日期为{rec['birth_date']}",
                "structured_fields": {"birth_date": rec["birth_date"]},
                "verbatim_quote": quote,
                "published_on": published_on,
                "redline_flags": [],
            })
            emitted = True
        if rec.get("gender"):
            raw_facts.append({
                "panda_name": name,
                "studbook_id": studbook_id,
                "category": "gender",
                "fact_statement": f"{name}性别为{rec['gender']}",
                "structured_fields": {"gender": rec["gender"]},
                "verbatim_quote": quote,
                "published_on": published_on,
                "redline_flags": [],
            })
            emitted = True
        if not emitted and studbook_id:
            raw_facts.append({
                "panda_name": name,
                "studbook_id": studbook_id,
                "category": "identity",
                "fact_statement": f"{name}谱系号为{studbook_id}",
                "structured_fields": {"studbook_id": studbook_id},
                "verbatim_quote": quote,
                "published_on": published_on,
                "redline_flags": [],
            })
            emitted = True
        if not emitted:
            needs_ai = True
    return raw_facts, needs_ai
