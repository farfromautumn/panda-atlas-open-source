import csv
import io
import re
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.utils.exceptions import InvalidFileException
from pydantic import Field

from .domain import DomainBatch, EncyclopediaStatement, date_iso, decompose, new_entity, normalized_name, risk_flags, statement_id
from .models import ConflictVariant, DatasetScope, Export, Input, ShortText
from .store import StoreError


MAX_UPLOAD = 5 * 1024 * 1024
SHEETS = ("候选修订清单", "证据清单", "冲突清单", "待考清单", "审核记录")
DISCLAIMER = "仅限线下核验导出，不回写生产数据库"
ALIASES = {
    "number": ("序号", "编号", "No"), "tier_label": ("层级", "分层"),
    "name": ("主体", "熊猫名称", "熊猫名", "中文名", "名称", "name", "Chinese name"),
    "category": ("类别", "条目类别", "分类", "category"),
    "statement": ("陈述", "百科陈述", "陈述内容", "内容", "statement"),
    "ledger_status": ("状态", "台账状态"), "ledger_reason": ("状态理由", "理由"),
    "ledger_source": ("数据来源", "来源", "来源名称+URL", "source"),
    "as_of": ("截至", "截至日期", "截止日期", "as of"),
    "studbook_id": ("谱系号", "谱系编号", "studbook", "studbook_id"),
    "aliases": ("别名", "昵称", "aliases"),
    "english_name": ("英文名", "英文名称", "English name"),
    "pinyin": ("拼音", "拼音名", "pinyin"),
}
REQUIRED = {"name", "category", "statement"}


class WorkbookImport(Input):
    title: ShortText
    dataset_scope: DatasetScope = "institution_official"
    is_mock_sample: bool = False
    column_mapping: dict[str, str] = Field(default_factory=dict)
    sheet_name: str | None = None
    header_row: int | None = Field(default=None, ge=1, le=50)


@dataclass
class Sheet:
    name: str
    header_row: int
    columns: list[str]
    rows: list[dict]


def scalar(value):
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def suggested(columns: list[str]) -> dict[str, str]:
    by_key = {normalized_name(col): col for col in columns}
    return {key: by_key[normalized_name(alias)] for key, aliases in ALIASES.items()
            if (alias := next((alias for alias in (key, *aliases) if normalized_name(alias) in by_key), None))}


def parse_sheet(name: str, rows: list, requested: int | None) -> Sheet | None:
    candidates = [(i, row) for i, row in enumerate(rows[:50], 1) if any(value is not None and value != "" for value in row)]
    if requested:
        candidates = [(i, row) for i, row in candidates if i == requested]
    if not candidates:
        return None
    offset, header = max(candidates, key=lambda pair: len(suggested([str(v or "") for v in pair[1]])))
    columns = [str(value).strip() if value is not None and str(value).strip() else f"列{j}" for j, value in enumerate(header, 1)]
    if len(columns) != len(set(columns)):
        raise StoreError(422, "duplicate_workbook_headers")
    result = []
    for index, row in enumerate(rows[offset:], offset + 1):
        if any(value is not None and value != "" for value in row):
            result.append({"source_row_index": index, "raw_row": dict(zip(columns, row))})
    return Sheet(name, offset, columns, result)


def read_workbook(filename: str, content: bytes, *, header_row: int | None = None) -> list[Sheet]:
    if len(content) > MAX_UPLOAD:
        raise StoreError(413, "workbook_upload_too_large")
    suffix = Path(filename).suffix.lower()
    tables: list[tuple[str, list]] = []
    try:
        if suffix == ".xlsx":
            with ZipFile(io.BytesIO(content)) as archive:
                if len(archive.infolist()) > 400 or sum(item.file_size for item in archive.infolist()) > 36 * 1024 * 1024:
                    raise StoreError(413, "workbook_expansion_limit")
            book = load_workbook(io.BytesIO(content), read_only=False, data_only=False, keep_links=False)
            try:
                if len(book.worksheets) > 16:
                    raise StoreError(422, "too_many_workbook_sheets")
                for sheet in book.worksheets:
                    if sheet.max_row > 1500 or sheet.max_column > 100:
                        raise StoreError(422, "workbook_dimensions_limit")
                    rows = []
                    for row_number, row in enumerate(sheet.iter_rows(), 1):
                        values = []
                        for cell in row:
                            value = scalar(cell.value)
                            hyperlink = cell.hyperlink.target if cell.hyperlink else None
                            if row_number > 1 and hyperlink and hyperlink.startswith("https://"):
                                value = f"{value or ''} {hyperlink}".strip()
                            values.append(value)
                        rows.append(values)
                    tables.append((sheet.title, rows))
            finally:
                book.close()
        elif suffix == ".csv":
            try:
                text = content.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = content.decode("gb18030")
            rows = list(csv.reader(io.StringIO(text, newline="")))
            if len(rows) > 1500 or any(len(row) > 100 for row in rows):
                raise StoreError(422, "workbook_dimensions_limit")
            tables.append((Path(filename).stem, rows))
        else:
            raise StoreError(422, "unsupported_workbook_format")
    except (BadZipFile, InvalidFileException, KeyError, OSError, csv.Error, UnicodeError, ValueError) as exc:
        raise StoreError(422, "invalid_workbook") from exc
    parsed = [sheet for name, rows in tables if (sheet := parse_sheet(name, rows, header_row))]
    if not parsed:
        raise StoreError(422, "empty_workbook")
    return parsed


def preview(sheets: list[Sheet]) -> dict:
    return {"sheets": [{
        "sheet_name": sheet.name, "header_row": sheet.header_row, "columns": sheet.columns,
        "suggested_column_mapping": suggested(sheet.columns), "rows": sheet.rows[:10], "row_count": len(sheet.rows),
    } for sheet in sheets]}


def optional(row: dict, mapping: dict, key: str) -> str | None:
    value = row.get(mapping.get(key))
    return str(value).strip() or None if value is not None else None


def adapt_workbook(sheets: list[Sheet], options: WorkbookImport) -> DomainBatch:
    if options.is_mock_sample != (options.dataset_scope == "public_demo"):
        raise StoreError(422, "demo_scope_requires_mock_label")
    if set(options.column_mapping) - ALIASES.keys():
        raise StoreError(422, "unknown_column_mapping_field")
    chosen = [sheet for sheet in sheets if not options.sheet_name or sheet.name == options.sheet_name]
    if not chosen:
        raise StoreError(422, "workbook_sheet_not_found")
    mappings = []
    registry = {}
    for sheet in sheets:
        mapping = suggested(sheet.columns)
        if sheet in chosen and options.column_mapping:
            if set(options.column_mapping.values()) <= set(sheet.columns):
                mapping.update(options.column_mapping)
            elif options.sheet_name:
                raise StoreError(422, "mapped_column_not_found")
            else:
                continue
        if REQUIRED <= mapping.keys() and sheet in chosen:
            mappings.append((sheet, mapping))
        elif "name" in mapping:
            for item in sheet.rows:
                raw = item["raw_row"]
                name, book = optional(raw, mapping, "name"), optional(raw, mapping, "studbook_id")
                if name:
                    registry.setdefault(normalized_name(name), {})[book] = row_aliases(raw, mapping)
    if not mappings:
        raise StoreError(422, "required_workbook_columns_missing")
    entities, statements = {}, []
    for sheet, mapping in mappings:
        for item in sheet.rows:
            raw = item["raw_row"]
            name, category, statement = (optional(raw, mapping, key) for key in ("name", "category", "statement"))
            if not any((name, category, statement)):
                continue
            if not all((name, category, statement)):
                raise StoreError(422, f"incomplete_statement_row:{sheet.name}:{item['source_row_index']}")
            if options.is_mock_sample and risk_flags(" ".join(str(value) for value in raw.values())):
                raise StoreError(422, "sensitive_data_in_public_demo")
            book = optional(raw, mapping, "studbook_id")
            known = registry.get(normalized_name(name), {})
            if not book and len(known) == 1:
                book = next(iter(known))
            aliases = list(dict.fromkeys([*row_aliases(raw, mapping), *known.get(book, [])]))
            key = normalized_name(name), book.casefold() if book else None
            tier = optional(raw, mapping, "tier_label")
            if key not in entities:
                entities[key] = new_entity(name, book, aliases[:20], tier)
            else:
                entity = entities[key]
                entity.aliases = list(dict.fromkeys([*entity.aliases, *aliases]))[:20]
            entity = entities[key]
            as_of = optional(raw, mapping, "as_of")
            statements.append(EncyclopediaStatement(
                id=statement_id(sheet.name, item["source_row_index"]), entity_id=entity.id, category=category,
                original_statement=statement, ledger_status=optional(raw, mapping, "ledger_status"),
                ledger_reason=optional(raw, mapping, "ledger_reason"), ledger_source=optional(raw, mapping, "ledger_source"),
                as_of=date_iso(as_of) or as_of, source_sheet=sheet.name, source_row_index=item["source_row_index"],
                raw_row=raw, atomic_facts=decompose(statement, entity),
            ))
    if not statements:
        raise StoreError(422, "no_statements_to_import")
    if len(entities) > 20 or len(statements) > 300:
        raise StoreError(422, "panda_pilot_batch_limit")
    return DomainBatch(dataset_scope=options.dataset_scope, is_mock_sample=options.is_mock_sample,
                       entities=list(entities.values()), statements=statements)


def row_aliases(raw, mapping):
    combined = [optional(raw, mapping, key) for key in ("aliases", "english_name", "pinyin")]
    return [name.strip() for text in combined if text for name in re.split(r"[、,，;；|/]", text) if name.strip()]


def build_export(export: Export, domain: DomainBatch | None) -> bytes:
    book = Workbook()
    book.remove(book.active)
    headers = (
        ("原行号", "原表名", "主体", "类别", "原陈述", "候选新陈述", "变化状态", "证据等级", "审核状态", "风险标记",
         "候选接地校验", "核验版本", "数据范围", "模拟样本"),
        ("主体", "字段", "证据 ID", "证据类型", "证据等级", "来源名", "URL", "发布日期", "取证时间", "摘录", "核验版本", "运行 ID"),
        ("主体", "字段", "版本陈述", "候选值", "证据 ID", "来源", "URL", "日期", "风险旗标"),
        ("主体", "类别", "事实", "证据等级", "变化状态", "审核状态", "缺失原因"),
        ("主体", "字段", "事件 ID", "操作", "审核人", "理由", "时间戳", "说明", "核验版本", "运行 ID",
         "所选证据 ID", "前序审核 ID", "补检任务 ID"),
    )
    pages = {}
    for title, header in zip(SHEETS, headers, strict=True):
        sheet = book.create_sheet(title)
        sheet.append(header)
        sheet.freeze_panes = "A2"
        for cell in sheet[1]:
            cell.fill = PatternFill("solid", fgColor="E7EBEC")
            cell.font = Font(bold=True, name="Helvetica Neue", size=10)
        pages[title] = sheet

    def add(sheet_name, values):
        sheet = pages[sheet_name]
        cleaned = [scalar(value) for value in values]
        sheet.append([ILLEGAL_CHARACTERS_RE.sub("", value) if isinstance(value, str) else value for value in cleaned])
        for cell in sheet[sheet.max_row]:
            if isinstance(cell.value, str):
                cell.data_type = "s"
            if cell.column <= len(headers[SHEETS.index(sheet_name)]) and sheet.cell(1, cell.column).value == "URL":
                if isinstance(cell.value, str) and cell.value.startswith("https://"):
                    cell.hyperlink = cell.value
            cell.font = Font(name="Helvetica Neue", size=10)
            cell.alignment = Alignment(vertical="center", wrap_text=True)

    entries = {entry.id: entry for entry in export.batch.entries}
    statements = {statement.id: statement for statement in domain.statements} if domain else {}
    latest = {}
    for run in export.runs:
        latest.setdefault(run.entry_id, run)
        entry = entries[run.entry_id]
        for field in run.fields:
            for item in field.evidence:
                add(SHEETS[1], (entry.name, field.label, item.id, item.evidence_kind, item.evidence_tier,
                                item.source_name, str(item.source_url), item.published_on, item.retrieved_at,
                                item.excerpt, run.number, run.id))
        for event in [*run.review_history, *run.candidate_history]:
            name = getattr(event, "outcome", None) or getattr(event, "action")
            add(SHEETS[4], (entry.name, event.field_key, event.id, name, event.reviewer, event.rationale,
                            getattr(event, "decided_at", None) or event.created_at, DISCLAIMER, run.number, run.id,
                            getattr(event, "evidence_id", None), getattr(event, "previous_id", None), getattr(event, "job_id", None)))
    for entry in entries.values():
        statement = statements.get(entry.code)
        run = latest.get(entry.id)
        if not run and statement:
            add(SHEETS[0], (statement.source_row_index, statement.source_sheet, entry.name, statement.category,
                            statement.original_statement, None, "insufficient", "C_unverified", "pending", None,
                            None, None, export.batch.dataset_scope, export.batch.is_mock_sample))
            add(SHEETS[3], (entry.name, statement.category, statement.original_statement, "C_unverified",
                            "insufficient", "pending", "not_verified"))
        if not run:
            continue
        for field in run.fields:
            flags = "、".join(field.risk_flags)
            add(SHEETS[0], (statement.source_row_index if statement else None, statement.source_sheet if statement else None,
                            entry.name, field.label, field.original_value, field.candidate_statement, field.verdict,
                            field.evidence_tier, field.review_status, flags,
                            field.candidate_grounding_check.passed if field.candidate_grounding_check else None,
                            run.number, export.batch.dataset_scope, export.batch.is_mock_sample))
            evidence = {item.id: item for item in field.evidence}
            variants = field.conflict_variants
            if not variants and field.verdict == "conflict":
                variants = [ConflictVariant(statement=item.excerpt, value=item.value, evidence_ids=[item.id])
                            for item in evidence.values()]
            for variant in variants:
                for ref in variant.evidence_ids:
                    item = evidence.get(ref)
                    add(SHEETS[2], (entry.name, field.label, variant.statement, variant.value, ref, item.source_name if item else None,
                                    str(item.source_url) if item else None, (item.published_on or item.retrieved_at) if item else None, flags))
            for atom in field.atomic_facts or [field]:
                status = getattr(atom, "change_status", None) or field.verdict
                if atom.evidence_tier == "C_unverified" or status == "insufficient" or field.review_status in {"deferred", "needs_recheck"}:
                    add(SHEETS[3], (entry.name, field.label, getattr(atom, "original", field.original_value),
                                    atom.evidence_tier, status, field.review_status,
                                    getattr(atom, "missing_reason", None) or field.review_note))
    if pages[SHEETS[4]].max_row == 1:
        add(SHEETS[4], (None, None, None, None, None, None, None, DISCLAIMER, None))
    for sheet in book.worksheets:
        sheet.auto_filter.ref = sheet.dimensions
        for cell in sheet[1]:
            sheet.column_dimensions[get_column_letter(cell.column)].width = 42 if cell.value in {
                "原陈述", "候选新陈述", "摘录", "版本陈述", "事实", "理由", "说明", "URL",
            } else 19
    stream = io.BytesIO()
    book.save(stream)
    book.close()
    return stream.getvalue()
