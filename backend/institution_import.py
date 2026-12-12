import os
import re
from datetime import date
from pathlib import Path

from .domain import normalized_name, risk_flags

DEFAULT_SQL_PATH = Path(
    os.environ.get("PANDA_INSTITUTION_SQL_PATH", "data/panda_community.sql")
)
GENDER_MAP = {"0": "雌性", "1": "雄性"}
_NONE_ALIASES = {"", "无", "暂无", "沒有", "没有", "none", "null", "-", "—", "/"}
_ALIAS_PREFIX = re.compile(
    r"^(?:昵称|别名|又名|原名|曾用名|英文名|外文名|小名|外号|俗称|昵称是|别名是)\s*[:：]?\s*", re.I
)
_HTML_TAG = re.compile(r"<[^>]+>")


def _parse_columns(sql_text: str, table: str) -> list[str]:
    pattern = re.compile(rf"CREATE TABLE\s+`?{re.escape(table)}`?\s*\((.*?)\)\s*(?:ENGINE|;)", re.S | re.I)
    match = pattern.search(sql_text)
    if not match:
        return []
    cols = []
    for line in match.group(1).splitlines():
        line = line.strip()
        if line.startswith("`"):
            col_match = re.match(r"`([^`]+)`", line)
            if col_match:
                cols.append(col_match.group(1))
    return cols


def _split_sql_statements(sql_text: str) -> list[str]:
    """Split a MySQL dump on semicolons while ignoring quoted content.

    Biography and grow-history text regularly contains ``;`` inside string
    literals; a naive non-greedy regex truncates statements there and silently
    drops the followed tuples.
    """
    statements: list[str] = []
    buffer: list[str] = []
    quote: str | None = None
    escaped = False
    i = 0
    length = len(sql_text)
    while i < length:
        char = sql_text[i]
        if quote is not None:
            buffer.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                if i + 1 < length and sql_text[i + 1] == quote:
                    buffer.append(sql_text[i + 1])
                    i += 2
                    continue
                quote = None
            i += 1
            continue
        if char in {"'", '"'}:
            quote = char
            buffer.append(char)
            i += 1
            continue
        if char == ";":
            statements.append("".join(buffer))
            buffer = []
            i += 1
            continue
        buffer.append(char)
        i += 1
    tail = "".join(buffer)
    if tail.strip():
        statements.append(tail)
    return [statement for statement in statements if statement.strip()]


def _split_tuples(values_str: str) -> list[list[str | None]]:
    rows: list[list[str | None]] = []
    i = 0
    n = len(values_str)
    escapes = {"n": "\n", "r": "\r", "t": "\t", "0": "\0", "Z": "\x1a"}
    while i < n:
        if values_str[i] == "(":
            i += 1
            row: list[str | None] = []
            while i < n:
                while i < n and values_str[i] in " \t\r\n":
                    i += 1
                if i >= n:
                    break
                if values_str[i] == ")":
                    i += 1
                    break
                if values_str[i] == "'":
                    i += 1
                    buf = []
                    while i < n:
                        ch = values_str[i]
                        if ch == "\\" and i + 1 < n:
                            nxt = values_str[i + 1]
                            buf.append(escapes.get(nxt, nxt))
                            i += 2
                        elif ch == "'" and i + 1 < n and values_str[i + 1] == "'":
                            buf.append("'")
                            i += 2
                        elif ch == "'":
                            i += 1
                            break
                        else:
                            buf.append(ch)
                            i += 1
                    row.append("".join(buf))
                else:
                    start = i
                    while i < n and values_str[i] not in ",)":
                        i += 1
                    token = values_str[start:i].strip()
                    row.append(None if token.upper() == "NULL" else token)
                while i < n and values_str[i] in " \t\r\n":
                    i += 1
                if i < n and values_str[i] == ",":
                    i += 1
            rows.append(row)
        else:
            i += 1
    return rows


def _insert_statements(sql_text: str, table: str) -> list[tuple[list[str], str]]:
    statements = []
    pattern = re.compile(
        rf"^\s*INSERT\s+INTO\s+`?{re.escape(table)}`?(?:\s*\(([^)]+)\))?\s+VALUES\s+(.*)$", re.S | re.I
    )
    for statement in _split_sql_statements(sql_text):
        match = pattern.match(statement)
        if not match:
            continue
        columns = [c.strip().strip("`") for c in match.group(1).split(",")] if match.group(1) else []
        statements.append((columns, match.group(2)))
    return statements


def _extract_rows(sql_text: str, table: str) -> list[dict[str, str | None]]:
    cols = _parse_columns(sql_text, table)
    if not cols:
        return []
    records: list[dict[str, str | None]] = []
    for col_list, values in _insert_statements(sql_text, table):
        col_list = col_list or cols
        for row in _split_tuples(values):
            if len(row) == len(col_list):
                records.append(dict(zip(col_list, row)))
    return records


def _clean_date(raw: str | None) -> str | None:
    if not raw:
        return None
    candidate = raw.strip()[:10]
    try:
        return date.fromisoformat(candidate).isoformat()
    except ValueError:
        return None


def _clean_text(raw: str | None, limit: int = 800) -> str:
    if not raw:
        return ""
    text = _HTML_TAG.sub(" ", raw)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit]


def _clean_aliases(*values: str | None) -> list[str]:
    aliases: list[str] = []
    for value in values:
        if not value:
            continue
        text = _clean_text(value, 240)
        for token in re.split(r"[、,，;；/|]+", text):
            token = _ALIAS_PREFIX.sub("", token.strip()).strip("。．.！!？?…·・\"'“”‘’()（）【】[] ")
            if not token or token.casefold() in _NONE_ALIASES:
                continue
            if len(token) > 60 or re.fullmatch(r"[0-9\s\-/年月日.]+", token):
                continue
            aliases.append(token)
    return list(dict.fromkeys(aliases))


def _split_parenthetical_alias(name: str) -> tuple[str, list[str]]:
    match = re.match(r"^\s*(.*?)\s*[（(]\s*([^（）()]*)\s*[）)]\s*$", name)
    if not match:
        return name, []
    base = match.group(1).strip()
    inner = _ALIAS_PREFIX.sub("", match.group(2).strip()).strip()
    inner = re.sub(r"^(?:原)?英文名?$", "", inner, flags=re.I).strip()
    aliases = _clean_aliases(inner) if inner else []
    return (base or name), aliases


def _resolve_names(rows: list[dict], approved_rows: list[dict]) -> dict[str, str]:
    """Resolve a snapshot-wide panda id to its name (approved rows first)."""
    names: dict[str, str] = {}
    for row in rows:
        panda_id = row.get("id")
        name = _clean_text(row.get("panda_name"), 120)
        if panda_id and name and panda_id not in names:
            names[panda_id] = name
    for row in approved_rows:
        panda_id = row.get("id")
        name = _clean_text(row.get("panda_name"), 120)
        if panda_id and name:
            names[panda_id] = name
    return names


AREA_TABLES = {"1": "zoo", "2": "panda_village", "3": "friendly_community"}


def _area_names(sql_text: str) -> dict[tuple[str, str], str]:
    names: dict[tuple[str, str], str] = {}
    sources = (
        ("zoo", "zoo_name"),
        ("panda_village", "village_name"),
        ("friendly_community", "community_name"),
    )
    for table, name_key in sources:
        for row in _extract_rows(sql_text, table):
            if not (row.get("status") == "0" and row.get("del_flag") == "0" and row.get("apply_status") == "1"):
                continue
            area_id = row.get("id")
            label = _clean_text(row.get(name_key), 120)
            if area_id and label and (table, area_id) not in names:
                names[(table, area_id)] = label
    return names


def _resolve_location(row: dict, areas: dict[tuple[str, str], str]) -> str | None:
    area_id = row.get("area_id")
    table = AREA_TABLES.get((row.get("area_type") or "").strip())
    if not area_id or not table:
        return None
    return areas.get((table, area_id))


def extract_sanitized_pandas_from_sql(sql_path: str | Path | None = None) -> tuple[bool, list[dict]]:
    """Read-only extraction of public approved panda records from a local SQL dump.

    Never reads user, credential, phone, or open_id tables. Returns (available, records).
    """
    target = Path(sql_path) if sql_path else DEFAULT_SQL_PATH
    if not target.exists() or not target.is_file():
        return False, []
    sql_text = target.read_text(encoding="utf-8", errors="ignore")
    all_rows = _extract_rows(sql_text, "panda")
    approved: list[dict] = []
    for row in all_rows:
        if not (row.get("status") == "0" and row.get("del_flag") == "0" and row.get("apply_status") == "1"):
            continue
        if _clean_text(row.get("panda_name"), 120):
            approved.append(row)
    names = _resolve_names(all_rows, approved)
    areas = _area_names(sql_text)
    sanitized: list[dict] = []
    for row in approved:
        raw_name = _clean_text(row.get("panda_name"), 120)
        name, parenthetical_aliases = _split_parenthetical_alias(raw_name)
        if not name:
            continue
        studbook = _clean_text(row.get("pedigree"), 24) or None
        gender = GENDER_MAP.get((row.get("gender") or "").strip())
        birth_date = _clean_date(row.get("birthday"))
        current_location = _resolve_location(row, areas)
        birthplace_legacy_id = str(row["birthplace"]).strip() if row.get("birthplace") else None
        birth_place = areas.get(("zoo", birthplace_legacy_id)) if birthplace_legacy_id else None
        die_time = _clean_date(row.get("die_time"))
        father_legacy_id = str(row["father_id"]).strip() if row.get("father_id") else None
        mother_legacy_id = str(row["mother_id"]).strip() if row.get("mother_id") else None
        father_name = names.get(father_legacy_id) if father_legacy_id else None
        mother_name = names.get(mother_legacy_id) if mother_legacy_id else None
        grow_history = _clean_text(row.get("grow_history"), 400)
        bio = _clean_text(row.get("biography"), 600)
        traits = _clean_text(row.get("personality_traits"), 200)
        aliases = _clean_aliases(row.get("former_name"), *parenthetical_aliases)
        aliases = [alias for alias in aliases if normalized_name(alias) != normalized_name(name)]
        summary_parts = [part for part in (
            bio,
            f"性格特点：{traits}" if traits else "",
            f"成长经历：{grow_history}" if grow_history else "",
            f"出生地：{birth_place}" if birth_place else "",
        ) if part]
        summary = "；".join(summary_parts) or "暂无记录"
        record = {
            "legacy_panda_id": str(row["id"]) if row.get("id") is not None else None,
            "name": name,
            "studbook_id": studbook,
            "aliases": aliases,
            "gender": gender,
            "current_location": current_location,
            "birth_date": birth_date,
            "birth_place": birth_place,
            "birthplace_legacy_id": birthplace_legacy_id,
            "die_time": die_time,
            "father_legacy_id": father_legacy_id,
            "mother_legacy_id": mother_legacy_id,
            "father_name": father_name,
            "mother_name": mother_name,
            "grow_history": grow_history,
            "summary": summary[:2000],
            "source_snapshot": f"{target.name}:panda",
        }
        if risk_flags(f"{name} {' '.join(aliases)} {summary} {current_location or ''} {birth_place or ''}"):
            continue
        sanitized.append(record)
    return True, sanitized


if __name__ == "__main__":
    from .active_research import ActiveResearch
    from .ai_service import AIService
    from .main import Settings
    from .research_web import ResearchWeb
    from .store import Store

    settings = Settings.load()
    store = Store(settings.path)
    store.setup()
    ai = AIService(store, settings.ai_master_key, allow_workload=settings.ai_workload_approved,
                   env_defaults=settings.ai_env)
    research = ActiveResearch(store, ai, ResearchWeb())
    result = research.import_from_sql(actor="cli/institution_import")
    print(f"available={result['available']} imported={result['imported_count']} updated={result['updated_count']} skipped={result['skipped_count']}")
