"""公益计划：野生祖先/栖息地确定性溯源 + 公众共建投稿存储与审核。

本模块只做两件事，且都不依赖模型：

1. ``build_public_traceability(catalog)`` 从已审核的公开百科目录
   （``catalog_for_store(store)``）确定性地统计祖籍、出生地、野外救助地、
   放归地与亲缘链上的野生祖先。所有引文均取自记录原文，逐句保留，
   不做改写、不补写、不跨字段混用。
2. ``public_contributions`` 表与增删查改函数，为公众投稿提供本地 SQLite
   存储，投稿默认 ``pending``，只有人工审核 ``approved`` 后才会公开。

编码约束：零 LLM、零网络、零编造；缺一手依据时返回 ``None``，
让前端显示“暂无可核实记录”。
"""

from __future__ import annotations

import re
import uuid
from collections import Counter
from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .institution_directory import resolve_province
from .public_text import LEGACY_ID, sanitize_text

# ---------------------------------------------------------------------------
# 投稿类型 / 数据模型
# ---------------------------------------------------------------------------

ContributionKind = Literal["correction", "supplement", "volunteer_claim", "village_clue", "follow_note"]
ContributionStatus = Literal["pending", "approved", "rejected"]

KIND_LABELS: dict[str, str] = {
    "correction": "事实纠错",
    "supplement": "资料补充",
    "village_clue": "栖息地与村落线索",
    "volunteer_claim": "志愿者守护认领",
    "follow_note": "关注留言",
}



class ContributionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: ContributionKind
    panda_id: str = Field(default="", max_length=64)
    panda_name: str = Field(default="", max_length=60)
    title: str = Field(min_length=1, max_length=80)
    content: str = Field(min_length=1, max_length=2000)
    source_clue: str = Field(default="", max_length=500)
    contributor_name: str = Field(default="", max_length=40)
    region_tag: str = Field(default="", max_length=60)

    @field_validator("panda_id", "panda_name", "title", "content", "source_clue",
                     "contributor_name", "region_tag")
    @classmethod
    def _normalize(cls, value: str) -> str:
        return sanitize_text(value)

    @model_validator(mode="after")
    def _require_body(self):
        if not self.title:
            raise ValueError("title must not be blank")
        if not self.content:
            raise ValueError("content must not be blank")
        if self.panda_id and not LEGACY_ID.fullmatch(self.panda_id):
            raise ValueError("panda_id must be a legacy identifier")
        return self


class ContributionReview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    decision: Literal["approve", "reject"]
    review_note: str = Field(default="", max_length=500)

    @field_validator("review_note")
    @classmethod
    def _normalize(cls, value: str) -> str:
        return sanitize_text(value)


# ---------------------------------------------------------------------------
# SQLite 存储
# ---------------------------------------------------------------------------

SCHEMA = """
CREATE TABLE IF NOT EXISTS public_contributions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    panda_id TEXT,
    panda_name TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    source_clue TEXT NOT NULL DEFAULT '',
    contributor_name TEXT NOT NULL DEFAULT '',
    region_tag TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    review_note TEXT NOT NULL DEFAULT '',
    reviewer TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS public_contributions_status
    ON public_contributions(status, created_at DESC);
"""

_COLUMNS = (
    "id", "kind", "panda_id", "panda_name", "title", "content", "source_clue",
    "contributor_name", "region_tag", "status", "review_note", "reviewer",
    "created_at", "reviewed_at",
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def ensure_tables(store) -> None:
    """幂等建表，兼容 ``tmp_path`` 与内存 SQLite 测试库。"""
    with store.connect() as db:
        exists = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='public_contributions'"
        ).fetchone()
    if exists:
        return
    with store.connect(write=True) as db:
        db.executescript(SCHEMA)


def _row_to_dict(row) -> dict[str, Any]:
    return {column: row[column] for column in _COLUMNS}


def create_contribution(store, payload: ContributionCreate) -> dict[str, Any]:
    ensure_tables(store)
    item = {
        "id": uuid.uuid4().hex,
        "kind": payload.kind,
        "panda_id": payload.panda_id or None,
        "panda_name": payload.panda_name,
        "title": payload.title,
        "content": payload.content,
        "source_clue": payload.source_clue,
        "contributor_name": payload.contributor_name,
        "region_tag": payload.region_tag,
        "status": "pending",
        "review_note": "",
        "reviewer": "",
        "created_at": _now_iso(),
        "reviewed_at": None,
    }
    with store.connect(write=True) as db:
        db.execute(
            "INSERT INTO public_contributions (" + ", ".join(_COLUMNS) + ")"
            " VALUES (" + ", ".join("?" for _ in _COLUMNS) + ")",
            tuple(item[column] for column in _COLUMNS),
        )
    return item


def list_contributions(store, status: str | None = None) -> list[dict[str, Any]]:
    ensure_tables(store)
    sql = "SELECT * FROM public_contributions"
    params: tuple = ()
    if status:
        sql += " WHERE status = ?"
        params = (status,)
    sql += " ORDER BY created_at DESC, id DESC"
    with store.connect() as db:
        return [_row_to_dict(row) for row in db.execute(sql, params)]


def contribution_stats(store) -> dict[str, int]:
    ensure_tables(store)
    stats = {"pending": 0, "approved": 0, "rejected": 0, "total": 0}
    with store.connect() as db:
        for row in db.execute(
            "SELECT status, COUNT(*) AS n FROM public_contributions GROUP BY status"
        ):
            key = str(row["status"])
            stats[key] = int(row["n"])
            stats["total"] += int(row["n"])
    return stats


def review_contribution(
    store, contribution_id: str, decision: str, review_note: str = "", reviewer: str = "",
) -> dict[str, Any] | None:
    ensure_tables(store)
    status = "approved" if decision == "approve" else "rejected"
    with store.connect(write=True) as db:
        updated = db.execute(
            "UPDATE public_contributions SET status = ?, review_note = ?, reviewer = ?, reviewed_at = ?"
            " WHERE id = ? RETURNING *",
            (status, review_note, reviewer, _now_iso(), contribution_id),
        ).fetchone()
    return _row_to_dict(updated) if updated else None


# ---------------------------------------------------------------------------
# 语义分层：祖籍 / 出生地 / 野外救助 / 放归 / 野生祖先
# ---------------------------------------------------------------------------

INSTITUTION_MARKERS = (
    "繁育研究基地", "研究基地", "保护研究中心", "研究中心", "动物园", "基地",
    "社区", "城区", "园区", "公园", "城市",
)
HABITAT_MARKERS = ("自然保护区", "保护区", "栖息地", "野外", "林区", "山区", "山系", "峡谷")
VILLAGE_MARKERS = ("村", "寨")
ORIGIN_MARKERS = ("野外", "救助", "救护", "捕获", "自然保护区")
ORIGIN_CONTEXT = ("出生", "救", "捕获", "来自", "发现")
ORIGIN_EXCLUDES = ("培训", "放归", "圈", "基地", "动物园", "社区")
ORIGIN_PLACE_HINTS = ("省", "县", "市", "州", "保护区", "野外", "山", "林")

SENTENCE_SPLIT = re.compile(r"[。；;!?！？\r\n]+")

# County / prefecture aggregation is purely textual: only real recorded place
# strings are scanned, and only administrative suffixes (县 / 市 / 州) count.
COUNTY_TOKEN = re.compile(r"[\u4e00-\u9fff]{2,4}(?:县|市|州)")
COUNTY_TOKEN_BLACKLIST = frozenset({
    "自治州", "自治县", "地区", "城区", "社区", "州市", "县市", "省市", "全市", "全县",
})
ETHNIC_AUTONOMOUS = (
    "藏族", "羌族", "彝族", "苗族", "土家族", "回族", "壮族", "白族", "傣族",
    "哈尼族", "傈僳族", "拉祜族", "佤族", "纳西族", "景颇族", "布依族", "侗族",
    "瑶族", "朝鲜族", "蒙古族", "满族", "黎族", "畲族",
)
PROVINCE_STRIP = (
    "维吾尔自治区", "壮族自治区", "回族自治区", "自治区", "特别行政区",
    "北京市", "上海市", "天津市", "重庆市",
    "四川省", "陕西省", "广东省", "江苏省", "浙江省", "辽宁省", "湖南省", "山东省",
    "云南省", "湖北省", "福建省", "河南省", "河北省", "山西省", "安徽省", "江西省",
    "贵州省", "甘肃省", "青海省", "海南省", "吉林省", "黑龙江省", "西藏", "新疆",
    "宁夏", "内蒙古", "广西", "四川", "陕西", "广东", "江苏", "浙江", "辽宁", "湖南",
    "山东", "云南", "湖北", "福建", "河南", "河北", "山西", "安徽", "江西", "贵州",
    "甘肃", "青海", "海南", "吉林", "黑龙江",
)
# Habitat names without an administrative suffix are only accepted when the text
# does not describe a captive base / zoo.
HABITAT_COUNTY_MARKERS = (("卧龙", "四川省"), ("碧峰峡", "四川省"), ("唐家河", "四川省"),
                          ("栗子坪", "四川省"))
INSTITUTION_QUALIFIERS = ("基地", "研究中心", "动物园", "繁育", "公园", "保护研究中心")


def _truthy_flag(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"true", "1", "yes"}:
            return True
        if lowered in {"false", "0", "no"}:
            return False
    return None


def _enrichment(catalog, record: dict) -> dict:
    entry = catalog.enrichment_map.get(record.get("legacy_panda_id") or "")
    return entry if isinstance(entry, dict) else {}


def _wild_flag(catalog, record: dict) -> bool | None:
    return _truthy_flag(_enrichment(catalog, record).get("is_wild"))


def _sentences(text: Any) -> list[str]:
    if not isinstance(text, str):
        return []
    return [part.strip() for part in SENTENCE_SPLIT.split(text) if part.strip()]


def _place_strings(catalog, record: dict) -> list[str]:
    enrichment = _enrichment(catalog, record)
    values: list[str] = []
    for key in ("ancestral_place", "birth_place_resolved", "region_name", "current_location"):
        value = enrichment.get(key)
        if isinstance(value, str) and value.strip():
            values.append(value.strip())
    hierarchy = enrichment.get("region_hierarchy")
    if isinstance(hierarchy, dict):
        joined = " · ".join(
            str(hierarchy[key]).strip()
            for key in ("province", "city", "county", "township", "village", "zoo", "community")
            if isinstance(hierarchy.get(key), str) and str(hierarchy[key]).strip()
        )
        if joined:
            values.append(joined)
    for key in ("birth_place", "current_location", "birthplace"):
        value = record.get(key)
        if isinstance(value, str) and value.strip():
            values.append(value.strip())
    seen: list[str] = []
    for value in values:
        if value not in seen:
            seen.append(value)
    return seen


def _text_corpus(catalog, record: dict) -> list[tuple[str, str]]:
    """(字段名, 文本) 列表，供逐句取证使用。"""
    corpus: list[tuple[str, str]] = []
    for field in ("base_summary", "summary", "grow_history"):
        value = record.get(field)
        if isinstance(value, str) and value.strip():
            corpus.append((field, value))
    enrichment = _enrichment(catalog, record)
    biography = enrichment.get("biography")
    if isinstance(biography, str) and biography.strip():
        corpus.append(("biography", biography))
    return corpus


def _is_weak_place(text: str) -> bool:
    """机构/社区/城区等弱地点标记；除非同一字符串里出现强野外/保护区标记。"""
    if any(marker in text for marker in HABITAT_MARKERS):
        return False
    return any(marker in text for marker in INSTITUTION_MARKERS)


def outcome_habitat_signals(catalog, record: dict) -> tuple[bool, bool]:
    """返回 (有明确栖息地/保护区线索, 有村落线索)。"""
    places = _place_strings(catalog, record)
    habitat = False
    village = False
    for text in places:
        if any(marker in text for marker in HABITAT_MARKERS):
            habitat = True
        if any(marker in text for marker in VILLAGE_MARKERS) and "社区" not in text:
            village = True
    for _field, text in _text_corpus(catalog, record):
        for sentence in _sentences(text):
            if any(marker in sentence for marker in ("自然保护区", "保护区", "栖息地", "野外")) \
                    and not _is_weak_place(sentence):
                habitat = True
            if any(marker in sentence for marker in VILLAGE_MARKERS) and "社区" not in sentence:
                village = True
    return habitat, village


def _first_matching_sentence(catalog, record: dict, predicate) -> str | None:
    for _field, text in _text_corpus(catalog, record):
        for sentence in _sentences(text):
            if predicate(sentence):
                return sentence[:200]
    return None


def _is_origin_sentence(sentence: str) -> bool:
    """原文明确写到“野外出生/救助/捕获”，且不是培训圈、基地安置或社区记录。"""
    if any(marker in sentence for marker in ORIGIN_EXCLUDES):
        return False
    if not any(hint in sentence for hint in ORIGIN_PLACE_HINTS):
        return False
    return (
        any(marker in sentence for marker in ORIGIN_MARKERS)
        and any(context in sentence for context in ORIGIN_CONTEXT)
    )


def _is_release_sentence(sentence: str) -> bool:
    """原文明确写到放归地点；培训圈、培训后笼统表述不算。"""
    if "放归" not in sentence:
        return False
    if any(marker in sentence for marker in ("培训圈", "培训基地", "野化培训后")):
        return False
    return any(marker in sentence for marker in ("保护区", "县", "野外", "放归到", "放归至", "被放归"))


def _is_village_sentence(sentence: str) -> bool:
    if "社区" in sentence:
        return False
    return any(marker in sentence for marker in VILLAGE_MARKERS)


# ---------------------------------------------------------------------------
# 亲缘链：BFS 且防自环/防环
# ---------------------------------------------------------------------------

def _node(catalog, legacy: str) -> dict[str, Any] | None:
    record = catalog.by_legacy.get(legacy)
    if record is None:
        return None
    gender = record.get("gender") or None
    if gender in ("0", "1"):
        gender = "雌性" if gender == "0" else "雄性"
    return {
        "legacy_panda_id": legacy,
        "name": record.get("name") or "未命名个体",
        "studbook_id": record.get("studbook_id") or None,
        "gender": gender,
        "birth_date": record.get("birth_date") or None,
        "display_location": record.get("current_location") or None,
        "is_wild": _wild_flag(catalog, record),
    }


def _parent_edges(catalog, legacy: str) -> list[dict]:
    edges: list[dict] = []
    seen: set[str] = set()
    for edge in catalog.parents_of.get(legacy, []):
        other = edge.get("other")
        if not other or other == legacy or other in seen:
            continue
        if other not in catalog.by_legacy:
            continue
        seen.add(other)
        edges.append(edge)
    return edges


def trace_wild_lineage(catalog, legacy: str, *, max_nodes: int = 8, max_paths: int = 6) -> list[dict]:
    """从 ``legacy`` 沿 parents_of 向上 BFS，返回命中 is_wild=真 的路径。

    每条路径是 ``{"nodes": [...], "roles": [...], "depth": n, "wild_root": node}``。
    自环（other == cur）与环（visited 命中）都会被跳过，路径长度受限。
    """
    start = _node(catalog, legacy)
    if start is None:
        return []
    if start["is_wild"] is True:
        return [{"nodes": [start], "roles": [], "depth": 0, "wild_root": start}]

    paths: list[dict] = []
    seen_paths: set[tuple[str, ...]] = set()
    queue: list[tuple[str, list[dict], list[str], frozenset[str]]] = [
        (legacy, [start], [], frozenset({legacy})),
    ]
    while queue and len(paths) < max_paths:
        current, nodes, roles, visited = queue.pop(0)
        if len(nodes) >= max_nodes:
            continue
        for edge in _parent_edges(catalog, current):
            parent_id = edge.get("other")
            if not parent_id or parent_id in visited:
                continue
            parent = _node(catalog, parent_id)
            if parent is None:
                continue
            role = edge.get("role") or "亲代"
            next_nodes = nodes + [parent]
            next_roles = roles + [role]
            if parent["is_wild"] is True:
                key = tuple(node["legacy_panda_id"] for node in next_nodes)
                if key not in seen_paths:
                    seen_paths.add(key)
                    paths.append({
                        "nodes": next_nodes,
                        "roles": next_roles,
                        "depth": len(next_nodes) - 1,
                        "wild_root": parent,
                    })
                continue
            queue.append((parent_id, next_nodes, next_roles, visited | {parent_id}))

    paths.sort(key=lambda item: (item["depth"], tuple(n["legacy_panda_id"] for n in item["nodes"])))
    return paths


def _wild_ancestor_ids(catalog, legacy: str, *, limit: int = 4, max_depth: int = 8) -> list[str]:
    """只判断布尔可达性，带 visited 防环，供统计使用。"""
    record = catalog.by_legacy.get(legacy)
    if record is None:
        return []
    if _wild_flag(catalog, record) is True:
        return [legacy]
    found: list[str] = []
    stack: list[tuple[str, frozenset[str], int]] = [(legacy, frozenset({legacy}), 0)]
    while stack and len(found) < limit:
        current, visited, depth = stack.pop()
        if depth >= max_depth:
            continue
        for edge in _parent_edges(catalog, current):
            parent_id = edge.get("other")
            if not parent_id or parent_id in visited:
                continue
            parent_record = catalog.by_legacy.get(parent_id)
            if parent_record is None:
                continue
            if _wild_flag(catalog, parent_record) is True:
                if parent_id not in found:
                    found.append(parent_id)
                continue
            stack.append((parent_id, visited | {parent_id}, depth + 1))
    return found


def _node_label(node: dict) -> str:
    studbook = node.get("studbook_id")
    return f"{node['name']}（#{studbook}）" if studbook else node["name"]


# ---------------------------------------------------------------------------
# 示范卡构建
# ---------------------------------------------------------------------------

SHOWCASE_SPECS: tuple[dict[str, Any], ...] = (
    {
        "key": "matriline",
        "legacy_panda_id": "1949496111446220801",
        "duplicate_legacy_id": "1950469278058799105",
        "fallback_name": "冰冰",
        "title": "跨代野生血缘 · 母系溯源示范",
        "summary": "从圈养个体出发，沿直系亲缘链逐代上溯，直到命中被档案标记为野生的祖先。",
        "evidence_keywords": ("野外", "救助", "卧龙", "宝兴", "青川", "唐家河", "广元"),
        "chains": True,
    },
    {
        "key": "rescue_migration",
        "legacy_panda_id": "1847930929809575938",
        "fallback_name": "雪雪",
        "title": "野外救护 · 跨区域迁徙繁育示范",
        "summary": "野外出生个体经救护进入圈养体系，再跨省迁往秦岭参与繁育；迁徙句与出生句分列展示。",
        "evidence_keywords": ("宝兴", "野外", "卧龙", "秦岭", "陕西", "1988", "共育"),
        "chains": False,
    },
    {
        "key": "release_training",
        "legacy_panda_id": "1847957275214467074",
        "fallback_name": "张想",
        "title": "野化培训 · 放归自然示范",
        "summary": "人工繁育个体经野化培训后放归保护区；出生地、培训地与放归地分列，避免与野生出生混为一谈。",
        "evidence_keywords": ("栗子坪", "石棉", "放归", "野化", "培训"),
        "chains": False,
    },
    {
        "key": "village_archive",
        "legacy_panda_id": "1849468513593348097",
        "fallback_name": "乐生",
        "title": "熊猫村与发现地 · 真实档案示范",
        "summary": "记录明确写到县、镇、村一级的发现地时原样展示；仅写机构社区或城区的不冒充熊猫村。",
        "evidence_keywords": ("邓池沟", "宝兴", "雅安", "发现", "村"),
        "chains": False,
    },
)


def _evidence_items(
    catalog, record: dict, keywords: tuple[str, ...], *, limit: int = 3,
    about: str | None = None, seen: set[str] | None = None,
) -> list[dict]:
    labels = {
        "base_summary": "原库机构摘要（base_summary）",
        "summary": "原库摘要（summary）",
        "grow_history": "成长记录（grow_history）",
        "biography": "机构补充传记（biography）",
    }
    seen = seen if seen is not None else set()
    items: list[dict] = []
    for field, text in _text_corpus(catalog, record):
        for sentence in _sentences(text):
            if sentence in seen:
                continue
            if not any(keyword in sentence for keyword in keywords):
                continue
            seen.add(sentence)
            items.append({
                "field": field,
                "label": labels.get(field, field),
                "about": about or record.get("name") or None,
                "excerpt": sentence[:200],
            })
            if len(items) >= limit:
                return items
    return items


def _duplicate_rows(catalog, name: str, exclude: list[str]) -> list[dict]:
    matches: list[dict] = []
    for record in catalog.records:
        if record.get("name") != name:
            continue
        legacy = record.get("legacy_panda_id") or ""
        if not legacy or legacy in exclude:
            continue
        matches.append({
            "legacy_panda_id": legacy,
            "name": record.get("name"),
            "studbook_id": record.get("studbook_id") or None,
        })
    return matches


def _related_nodes(catalog, legacy: str, direction: str, limit: int = 8) -> list[dict]:
    collection = catalog.parents_of if direction == "parents" else catalog.children_of
    nodes: list[dict] = []
    seen: set[str] = set()
    for edge in collection.get(legacy, []):
        # parents_of 的对面是 other（亲代）；children_of 的对面是 subject（子代）。
        other = edge.get("other") if direction == "parents" else edge.get("subject")
        if not other or other == legacy or other in seen:
            continue
        seen.add(other)
        node = _node(catalog, other)
        if node is not None:
            nodes.append(node)
    return nodes[:limit]


def _place_field_rows(catalog, record: dict, wild_roots: list[dict]) -> list[dict]:
    enrichment = _enrichment(catalog, record)
    ancestral = enrichment.get("ancestral_place")
    birth = record.get("birth_place") or enrichment.get("birth_place_resolved")
    rescued = _first_matching_sentence(catalog, record, _is_origin_sentence)
    released = _first_matching_sentence(catalog, record, _is_release_sentence)
    village = _first_matching_sentence(catalog, record, _is_village_sentence)
    root_label = "、".join(_node_label(node) for node in wild_roots) or None
    return [
        {
            "key": "ancestral_place",
            "label": "祖籍 / 机构所在市县",
            "value": ancestral if isinstance(ancestral, str) and ancestral.strip() else None,
            "hint": "机构或当前所在市县，不等于野外出生地",
        },
        {
            "key": "birth_place",
            "label": "人工繁育基地出生地",
            "value": birth if isinstance(birth, str) and birth.strip() else None,
            "hint": "圈养出生记录，不代表野生来源",
        },
        {
            "key": "wild_rescue_or_origin",
            "label": "野外出生 / 野外救助地",
            "value": rescued,
            "hint": "仅在原文明确写到野外出生、救助或捕获时出现",
        },
        {
            "key": "reintroduction_target",
            "label": "野化培训后放归保护区",
            "value": released,
            "hint": "放归地不等于出生地或祖籍",
        },
        {
            "key": "village_or_habitat",
            "label": "原文写明的熊猫村 / 保护区地点",
            "value": village,
            "hint": "村、寨一级地名；社区与城区不计入熊猫村",
        },
        {
            "key": "ancestral_wild_root",
            "label": "沿亲缘链溯源的野生祖先",
            "value": root_label,
            "hint": "由直系亲缘链逐步上溯命中野生祖先",
        },
    ]


def _build_showcase(catalog, spec: dict[str, Any]) -> dict[str, Any] | None:
    legacy = spec["legacy_panda_id"]
    record = catalog.by_legacy.get(legacy)
    if record is None:
        return None
    subject = _node(catalog, legacy)
    if subject is None:
        return None

    paths = trace_wild_lineage(catalog, legacy) if spec["chains"] else []
    wild_roots: list[dict] = []
    for path in paths:
        root = path["wild_root"]
        if all(root["legacy_panda_id"] != node["legacy_panda_id"] for node in wild_roots):
            wild_roots.append(root)

    chain_label = None
    if paths:
        longest = max(paths, key=lambda item: item["depth"])
        chain_label = " ← ".join(_node_label(node) for node in longest["nodes"])
        extra = [
            _node_label(root) for root in wild_roots
            if root["legacy_panda_id"] not in {node["legacy_panda_id"] for node in longest["nodes"]}
        ]
        if extra:
            chain_label = f"{chain_label} ／ {'、'.join(extra)}"

    in_chain = {node["legacy_panda_id"] for path in paths for node in path["nodes"]}
    duplicates = _duplicate_rows(catalog, subject["name"], [legacy, *in_chain])

    children = _related_nodes(catalog, legacy, "children")
    parents = _related_nodes(catalog, legacy, "parents")

    # 链条示范的引文可以来自被溯源到的祖先，但必须标明出自哪一位个体。
    evidence: list[dict] = []
    seen_excerpts: set[str] = set()
    sources: list[tuple[dict, str]] = [(record, subject["name"])]
    if paths:
        ordered: list[str] = []
        for path in sorted(paths, key=lambda entry: -entry["depth"]):
            for node in path["nodes"][1:]:
                if node["legacy_panda_id"] not in ordered:
                    ordered.append(node["legacy_panda_id"])
        for node_legacy in ordered[:4]:
            ancestor_record = catalog.by_legacy.get(node_legacy)
            ancestor_node = _node(catalog, node_legacy)
            if ancestor_record is None or ancestor_node is None:
                continue
            sources.append((ancestor_record, _node_label(ancestor_node)))
    for source_record, about in sources:
        if len(evidence) >= 3:
            break
        evidence.extend(_evidence_items(
            catalog, source_record, spec["evidence_keywords"],
            limit=3 - len(evidence), about=about, seen=seen_excerpts,
        ))

    note = "引用逐句取自原文，未改写；同名但未建立亲缘关联的重复行不参与链条。"
    if duplicates:
        names = "、".join(
            f"{item['name']}（#{item['studbook_id']}）" if item["studbook_id"] else str(item["name"])
            for item in duplicates[:3]
        )
        note = note + f" 同库另有同名记录 {names} 未与主体关联，故不计入。"

    return {
        "key": spec["key"],
        "title": spec["title"],
        "summary": spec["summary"],
        "legacy_panda_id": legacy,
        "subject": subject,
        "chain_label": chain_label,
        "lineage_paths": paths,
        "place_fields": _place_field_rows(catalog, record, wild_roots),
        "parents": parents,
        "children": children,
        "evidence": evidence,
        "note": note,
    }


# ---------------------------------------------------------------------------
# 统计与整体响应
# ---------------------------------------------------------------------------

def _origin_flags(catalog, record: dict) -> dict[str, Any]:
    legacy = record.get("legacy_panda_id") or ""
    wild = _wild_flag(catalog, record) is True
    roots = [] if wild else _wild_ancestor_ids(catalog, legacy)
    habitat, village = outcome_habitat_signals(catalog, record)
    # 放归地、当前所在地、培训圈都不算“野生或村落一手来源”。
    origin_evidence = _first_matching_sentence(catalog, record, _is_origin_sentence) is not None
    return {
        "wild": wild,
        "roots": roots,
        "habitat": habitat,
        "village": village,
        "origin_evidence": origin_evidence,
        "verified": wild or bool(roots) or origin_evidence or village,
    }


def _is_captive_birth(catalog, record: dict) -> bool:
    enrichment = _enrichment(catalog, record)
    birth = record.get("birth_place") or enrichment.get("birth_place_resolved") or ""
    if not isinstance(birth, str) or not birth.strip():
        return False
    return any(marker in birth for marker in ("繁育研究基地", "研究基地", "研究中心", "动物园", "基地"))


def _longevity_roadmap(metrics: dict[str, int], duplicate_names: int) -> list[dict]:
    return [
        {
            "key": "village_clue",
            "title": "熊猫村 / 社区线索核验",
            "description": "对缺乏一手野生或村落依据的个体，公开征集可核验的村落、地名与口述线索，逐条人工核对。",
            "status": "open",
            "focus_count": metrics["unverified_origin_count"],
            "focus_label": "缺一手野生/村落依据",
        },
        {
            "key": "archive_supplement",
            "title": "老照片与机构史料补充",
            "description": "补充出生记录、迁移批文、历史照片与机构档案页码；有原文才写入，缺证据就留白。",
            "status": "open",
            "focus_count": metrics["missing_birthplace_count"],
            "focus_label": "缺出生地记录",
        },
        {
            "key": "correction",
            "title": "纠错修订",
            "description": "针对同名重复、时间线冲突与地点错位提交纠错；保留冲突各方说法与各自证据并列核对。",
            "status": "open",
            "focus_count": duplicate_names,
            "focus_label": "同名待核对",
        },
        {
            "key": "volunteer_claim",
            "title": "护林生态志愿者认领",
            "description": "认领有明确保护区或熊猫村记录的个体，参与后续巡护记录与生态线索回访。",
            "status": "open",
            "focus_count": metrics["true_panda_village_count"],
            "focus_label": "可认领村落/保护区档案",
        },
    ]


def _normalize_county_text(text: str) -> str:
    """Strip province and ethnic descriptors so only county / city tokens remain."""
    for ethnic in ETHNIC_AUTONOMOUS:
        text = text.replace(ethnic, "")
    text = text.replace("自治州", "州").replace("自治县", "县")
    for marker in PROVINCE_STRIP:
        text = text.replace(marker, "")
    return text


def _county_tokens(text: str) -> list[str]:
    """Extract real administrative place tokens from one recorded string."""
    if not isinstance(text, str) or not text.strip():
        return []
    tokens: list[str] = []
    for match in COUNTY_TOKEN.finditer(_normalize_county_text(text)):
        token = match.group(0)
        if token in COUNTY_TOKEN_BLACKLIST or "省" in token or "区" in token or "村" in token:
            continue
        if token not in tokens:
            tokens.append(token)
    if not any(qualifier in text for qualifier in INSTITUTION_QUALIFIERS):
        for marker, _province in HABITAT_COUNTY_MARKERS:
            if marker in text and marker not in tokens:
                tokens.append(marker)
    return tokens


def _county_sample(catalog, record: dict) -> dict[str, Any]:
    legacy = record.get("legacy_panda_id") or ""
    photo = catalog.photo_map.get(legacy)
    return {
        "legacy_panda_id": legacy or None,
        "name": record.get("name") or "未命名个体",
        "studbook_id": record.get("studbook_id") or None,
        "photo_url": f"/api/v1/public/media/{photo}" if photo else None,
    }


def _county_entries(catalog, records: list[dict], limit: int = 16) -> list[dict[str, Any]]:
    """Deterministic county / habitat aggregation from already recorded place text."""
    buckets: dict[str, dict[str, Any]] = {}

    for record in records:
        texts = _place_strings(catalog, record)
        origin = _first_matching_sentence(catalog, record, _is_origin_sentence)
        release = _first_matching_sentence(catalog, record, _is_release_sentence)
        if origin:
            texts.append(origin)
        if release:
            texts.append(release)
        seen_tokens: list[tuple[str, str | None]] = []
        seen_names: set[str] = set()
        for text in texts:
            text_province = resolve_province(text)
            for token in _county_tokens(text):
                if token not in seen_names:
                    seen_names.add(token)
                    seen_tokens.append((token, resolve_province(token) or text_province))
        if not seen_tokens:
            continue
        habitat, village = outcome_habitat_signals(catalog, record)
        wild_or_village = _wild_flag(catalog, record) is True or habitat or village
        for token, token_province in seen_tokens:
            bucket = buckets.setdefault(token, {
                "pandas": {}, "provinces": {}, "wild_or_village": set(),
            })
            bucket["pandas"][record["legacy_panda_id"]] = record
            if token_province:
                bucket["provinces"][token_province] = bucket["provinces"].get(token_province, 0) + 1
            if wild_or_village:
                bucket["wild_or_village"].add(record["legacy_panda_id"])

    def _county_sample_rank(record: dict) -> tuple:
        legacy = record.get("legacy_panda_id") or ""
        photo = catalog.photo_map.get(legacy)
        freq = getattr(catalog, "photo_frequency", {}).get(photo, 999) if photo else 999
        enrichment = catalog.enrichment_map.get(legacy, {}) if hasattr(catalog, "enrichment_map") else {}
        life = (enrichment.get("life_status") or record.get("life_status") or "").lower()
        living = 0 if (life == "living" or (not record.get("die_time") and life != "deceased")) else 1
        gallery_len = len(getattr(catalog, "gallery_map", {}).get(legacy) or ())
        return (
            0 if (photo and freq <= 2) else (1 if photo else 2),
            living,
            -min(gallery_len, 10),
            record.get("name") or "",
            legacy,
        )

    raw_rows: list[tuple[str, str | None, int, int, list[dict]]] = []
    for name, bucket in buckets.items():
        ranked_records = sorted(bucket["pandas"].values(), key=_county_sample_rank)
        provinces = Counter(bucket["provinces"])
        province = (min(provinces, key=lambda value: (-provinces[value], value))
                    if provinces else None)
        raw_rows.append((name, province, len(bucket["pandas"]), len(bucket["wild_or_village"]), ranked_records))

    raw_rows.sort(key=lambda row: (-row[2], row[0]))
    seen_covers: set[str] = set()
    entries = []
    for name, province, panda_count, wov_count, ranked_records in raw_rows[:limit]:
        samples: list[dict[str, Any]] = []
        used_urls: set[str] = set()
        # Pick diverse covers across county cards when unique real photos are available.
        ordered = list(ranked_records)
        best_cover_idx = next(
            (
                i for i, rec in enumerate(ordered)
                if (url := _county_sample(catalog, rec)["photo_url"]) and url not in seen_covers
            ),
            0,
        )
        if best_cover_idx > 0:
            ordered.insert(0, ordered.pop(best_cover_idx))
        for rec in ordered:
            sample = _county_sample(catalog, rec)
            url = sample.get("photo_url")
            if url and url in used_urls and len(ordered) > 3:
                continue
            if url:
                used_urls.add(url)
            samples.append(sample)
            if len(samples) >= 3:
                break
        if samples and samples[0].get("photo_url"):
            seen_covers.add(samples[0]["photo_url"])
        entries.append({
            "name": name,
            "province": province,
            "panda_count": panda_count,
            "wild_or_village_count": wov_count,
            "sample_pandas": samples,
        })
    return entries


def build_public_traceability(catalog) -> dict[str, Any]:
    """确定性汇总公开溯源数据；零 LLM、零编造、缺证据即 None。"""
    records = list(catalog.records)
    total = len(records)

    wild_flagged = 0
    wild_flagged_captive = 0
    captive = 0
    unknown_wild = 0
    with_wild_ancestor = 0
    habitat_count = 0
    village_count = 0
    neighborhood_count = 0
    verified = 0
    missing_birthplace = 0
    captive_born_wild_names: list[str] = []

    for record in records:
        flag = _wild_flag(catalog, record)
        if flag is True:
            wild_flagged += 1
            if _is_captive_birth(catalog, record):
                wild_flagged_captive += 1
                captive_born_wild_names.append(record.get("name") or record.get("legacy_panda_id") or "")
        elif flag is False:
            captive += 1
        else:
            unknown_wild += 1

        flags = _origin_flags(catalog, record)
        if flags["roots"]:
            with_wild_ancestor += 1
        if flags["habitat"]:
            habitat_count += 1
        if flags["village"]:
            village_count += 1
        if flags["verified"]:
            verified += 1

        places = _place_strings(catalog, record)
        if any(("社区" in text or "城区" in text) for text in places):
            neighborhood_count += 1

        enrichment = _enrichment(catalog, record)
        has_birth = bool(record.get("birth_place") or enrichment.get("birth_place_resolved"))
        has_birth = has_birth or any("出生" in sentence for sentence in _sentences(record.get("base_summary"))
                                     + _sentences(record.get("summary")))
        if not has_birth:
            missing_birthplace += 1

    name_counter: dict[str, int] = {}
    for record in records:
        name = (record.get("name") or "").strip()
        if name:
            name_counter[name] = name_counter.get(name, 0) + 1
    duplicate_names = sum(count - 1 for count in name_counter.values() if count > 1)

    metrics = {
        "total_pandas": total,
        "wild_flagged_count": wild_flagged,
        "wild_flagged_captive_born_count": wild_flagged_captive,
        "captive_count": captive,
        "unknown_wild_status_count": unknown_wild,
        "captive_with_wild_ancestor_count": with_wild_ancestor,
        "explicit_habitat_or_reserve_count": habitat_count,
        "true_panda_village_count": village_count,
        "institution_neighborhood_count": neighborhood_count,
        "verified_origin_count": verified,
        "unverified_origin_count": max(0, total - verified),
        "missing_birthplace_count": missing_birthplace,
        "duplicate_name_count": duplicate_names,
    }

    showcases: list[dict] = []
    showcase_notes: list[str] = []
    for spec in SHOWCASE_SPECS:
        case = _build_showcase(catalog, spec)
        if case is None:
            showcase_notes.append(
                f"当前底库未收录 {spec['fallback_name']}（legacy id {spec['legacy_panda_id']}），"
                "该示范卡不生成，也不以同名或近似记录替代。"
            )
            continue
        showcases.append(case)

    wild_note = (
        f"「野生基础标记」仅表示档案的初始野外标签；其中 {wild_flagged_captive} 只的出生地写着人工繁育机构"
        "（属于野化放归个体），不能等同于野外出生。"
    )
    if wild_flagged_captive == 0:
        wild_note = (
            "「野生基础标记」仅表示档案的初始野外标签，不自动等于野外出生；"
            "本次统计中未发现标记为野生但出生地写着人工繁育机构的个体。"
        )

    return {
        "generated_at": _now_iso(),
        "source_note": "全部数字与引文来自本地已审核机构底库的确定性统计，零 LLM、零编造。",
        "principles": [
            {"title": "原文核对", "body": "示范引文逐句取自记录原文，不做改写或补写。"},
            {"title": "严格区分祖籍 / 出生地 / 救助地 / 祖先",
             "body": "五类地点语义分开统计，绝不混为一谈。"},
            {"title": "缺乏依据不硬凑", "body": "缺一手证据的字段留空，并入长期共建规划。"},
            {"title": "公众提交先审后公开", "body": "投稿默认待审，人工批准后才进入公开共建墙。"},
        ],
        "metrics": metrics,
        "metric_notes": [
            wild_note,
            f"{with_wild_ancestor} 只非野生标记个体可以沿亲缘链上溯到野生祖先；"
            f"{metrics['unverified_origin_count']} 只暂无可核实的野生或村落一手依据。",
            "亲缘链遍历逐条维持已访问去重集合，自环（如个别记录的自身亲代）与环状谱系会被跳过。",
        ],
        "place_categories": [
            {
                "key": "ancestral_place",
                "label": "祖籍 / 机构所在市县",
                "description": "机构或个体当前所在市县，例如园区所在城区；不等于野外出生地。",
                "count": sum(1 for record in records
                             if isinstance(_enrichment(catalog, record).get("ancestral_place"), str)
                             and _enrichment(catalog, record).get("ancestral_place").strip()),
                "examples": _sample_places(
                    [_enrichment(catalog, record).get("ancestral_place") for record in records]
                ),
            },
            {
                "key": "birth_place",
                "label": "人工繁育基地出生地",
                "description": "圈养出生记录中的基地名称，只说明出生机构。",
                "count": sum(1 for record in records if record.get("birth_place")),
                "examples": _sample_places([record.get("birth_place") for record in records]),
            },
            {
                "key": "wild_rescue_or_origin",
                "label": "野外出生 / 野外救助地",
                "description": "原文明确写到野外出生、救助或捕获的地点。",
                "count": sum(1 for record in records
                             if _first_matching_sentence(catalog, record, _is_origin_sentence)),
                "examples": _sample_places([
                    _first_matching_sentence(catalog, record, _is_origin_sentence) for record in records
                ]),
            },
            {
                "key": "reintroduction_target",
                "label": "野化培训后放归保护区",
                "description": "人工繁育或野化训练后放归的保护区。",
                "count": sum(1 for record in records
                             if _first_matching_sentence(catalog, record, _is_release_sentence)),
                "examples": _sample_places([
                    _first_matching_sentence(catalog, record, _is_release_sentence) for record in records
                ]),
            },
            {
                "key": "ancestral_wild_root",
                "label": "沿亲缘链溯源的野生祖先",
                "description": "由直系亲缘链逐代上溯，命中带有野生标记的祖先。",
                "count": wild_flagged + with_wild_ancestor,
                "examples": [node["name"] for node in _sample_nodes(catalog)],
            },
        ],
        "showcases": showcases,
        "showcase_notes": showcase_notes,
        "counties": _county_entries(catalog, records),
        "captive_born_wild_examples": captive_born_wild_names[:5],
        "roadmap": _longevity_roadmap(metrics, duplicate_names),
        "contribution_kinds": [
            {"value": key, "label": label} for key, label in KIND_LABELS.items()
        ],
    }


def _sample_places(values: list[Any], limit: int = 3) -> list[str]:
    seen: list[str] = []
    for value in values:
        if not isinstance(value, str) or not value.strip():
            continue
        text = value.strip()
        if text in seen:
            continue
        seen.append(text)
        if len(seen) >= limit:
            break
    return seen


def _sample_nodes(catalog) -> list[dict]:
    samples: list[dict] = []
    for record in catalog.records:
        legacy = record.get("legacy_panda_id") or ""
        if _wild_flag(catalog, record) is True:
            continue
        if not _wild_ancestor_ids(catalog, legacy):
            continue
        node = _node(catalog, legacy)
        if node is not None:
            samples.append(node)
        if len(samples) >= 3:
            break
    return samples
