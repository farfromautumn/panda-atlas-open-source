"""Home hero carousel: birthday slide computation and admin-managed banner storage.

The public encyclopedia homepage shows a fixed snow-panda signature cover first, then
living-panda birthday wishes computed from the public catalog, then admin-uploaded
banners persisted in SQLite next to the application database.
"""

from __future__ import annotations

import os
import re
import sqlite3
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from logging import getLogger
from pathlib import Path
from urllib.parse import quote
from uuid import uuid4

from .public_wiki_derive import _age_label, _normalize_date, catalog_for_store

LOG = getLogger(__name__)

BANNER_FILENAME = re.compile(r"^[a-f0-9]{32}\.(jpg|jpeg|png|webp)$")
MAX_BANNER_BYTES = 8 * 1024 * 1024
DEFAULT_SLIDE_IMAGE = "__default_snow__"
BIRTHDAY_LOOKAHEAD_DAYS = 31
BIRTHDAY_SLIDE_LIMIT = 6
BANNER_MEDIA_ENV = "PANDA_BANNER_MEDIA_DIR"
_MONTH_DAY = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})$")

DEFAULT_SLIDE = {
    "kind": "default",
    "id": "default-snow-cover",
    "badge": "雪地招牌 · 默认封面",
    "title": "雪地熊猫 · 招牌封面",
    "subtitle": "认识每一只大熊猫",
    "image_url": DEFAULT_SLIDE_IMAGE,
    "link_url": None,
    "deletable": False,
    "reorderable": False,
}


class BannerValidationError(ValueError):
    """Raised when an admin banner payload fails validation."""


def _shanghai_zone():
    try:
        from zoneinfo import ZoneInfo

        return ZoneInfo("Asia/Shanghai")
    except Exception:  # pragma: no cover - tzdata is present in deployment images
        return timezone(timedelta(hours=8), name="Asia/Shanghai")


SHANGHAI = _shanghai_zone()


def shanghai_today(now: datetime | None = None) -> date:
    """Current calendar date in Asia/Shanghai (boundary for birthday wishes)."""

    moment = now or datetime.now(SHANGHAI)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=SHANGHAI)
    return moment.astimezone(SHANGHAI).date()


def _banner_media_dir(store_path) -> Path:
    override = (os.environ.get(BANNER_MEDIA_ENV) or "").strip()
    if override:
        return Path(override).expanduser()
    return Path(store_path).resolve().parent / "banner-media"


def banner_media_path(store_path) -> Path:
    return _banner_media_dir(store_path)


def banner_public_url(filename: str) -> str:
    return f"/api/v1/public/banner-media/{filename}"


def init_home_banner_tables(db_path) -> None:
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=5)) as db, db:
        db.execute(
            """
            CREATE TABLE IF NOT EXISTS home_banners (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                subtitle TEXT NOT NULL DEFAULT '',
                link_url TEXT NOT NULL DEFAULT '',
                image_filename TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        db.execute(
            "CREATE INDEX IF NOT EXISTS home_banners_order ON home_banners(sort_order, created_at)"
        )


def _utc_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _row_to_banner(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "title": row["title"],
        "subtitle": row["subtitle"],
        "link_url": row["link_url"],
        "image_url": banner_public_url(row["image_filename"]),
        "sort_order": row["sort_order"],
        "enabled": bool(row["enabled"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def list_banners(store) -> list[dict]:
    with store.connect() as db:
        rows = db.execute(
            "SELECT * FROM home_banners ORDER BY sort_order ASC, created_at ASC, id ASC"
        ).fetchall()
    return [_row_to_banner(row) for row in rows]


def _banner_row(store, banner_id: str):
    with store.connect() as db:
        return db.execute("SELECT * FROM home_banners WHERE id = ?", (banner_id,)).fetchone()


def get_banner(store, banner_id: str) -> dict | None:
    row = _banner_row(store, banner_id)
    return _row_to_banner(row) if row else None


def clean_title(value: str | None) -> str:
    text = (value or "").strip()
    if not text:
        raise BannerValidationError("banner_title_required")
    if len(text) > 120:
        raise BannerValidationError("banner_title_too_long")
    return text


def clean_subtitle(value: str | None) -> str:
    text = (value or "").strip()
    if len(text) > 200:
        raise BannerValidationError("banner_subtitle_too_long")
    return text


def clean_link_url(value: str | None) -> str:
    """Allow empty, in-app ``#/`` anchors and http(s) links only."""

    text = (value or "").strip()
    if not text:
        return ""
    if len(text) > 500:
        raise BannerValidationError("banner_link_too_long")
    if any(char.isspace() for char in text):
        raise BannerValidationError("banner_link_invalid")
    if text.startswith("#/"):
        return text
    lowered = text.lower()
    if lowered.startswith(("javascript:", "data:", "vbscript:", "file:")):
        raise BannerValidationError("banner_link_unsupported_scheme")
    if re.match(r"^https?://[^\s]+$", text, re.IGNORECASE):
        return text
    raise BannerValidationError("banner_link_unsupported_scheme")


def clean_sort_order(value) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise BannerValidationError("banner_sort_order_invalid") from None
    if not -100000 <= number <= 100000:
        raise BannerValidationError("banner_sort_order_invalid")
    return number


def detect_image_kind(data: bytes) -> str | None:
    if len(data) >= 3 and data[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if len(data) >= 8 and data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


_EXTENSION_KIND = {
    ".jpg": "jpeg",
    ".jpeg": "jpeg",
    ".png": "png",
    ".webp": "webp",
}
_KIND_EXTENSION = {"jpeg": ".jpg", "png": ".png", "webp": ".webp"}
_KIND_MEDIA_TYPE = {"jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "webp": "image/webp"}


def validate_banner_upload(filename: str | None, data: bytes) -> str:
    suffix = Path(filename or "").suffix.lower()
    expected = _EXTENSION_KIND.get(suffix)
    if expected is None:
        raise BannerValidationError("banner_image_type_unsupported")
    if len(data) > MAX_BANNER_BYTES:
        raise BannerValidationError("banner_image_too_large")
    if not data:
        raise BannerValidationError("banner_image_empty")
    actual = detect_image_kind(data)
    if actual is None or actual != expected:
        raise BannerValidationError("banner_image_type_unsupported")
    return actual


def store_banner_image(store_path, data: bytes, kind: str) -> str:
    directory = _banner_media_dir(store_path)
    directory.mkdir(parents=True, exist_ok=True)
    filename = f"{uuid4().hex}{_KIND_EXTENSION[kind]}"
    target = directory / filename
    temporary = directory / f"{filename}.tmp"
    try:
        temporary.write_bytes(data)
        os.replace(temporary, target)
    finally:
        _unlink_banner_file(temporary)
    return filename


def remove_banner_image(store_path, filename: str) -> None:
    if not BANNER_FILENAME.fullmatch(filename or ""):
        return
    target = (_banner_media_dir(store_path) / filename).resolve()
    directory = _banner_media_dir(store_path).resolve()
    if directory not in target.parents:
        return
    _unlink_banner_file(target)


def _unlink_banner_file(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        LOG.warning("Could not remove a banner media file", exc_info=True)


def banner_media_type(filename: str) -> str:
    suffix = Path(filename).suffix.lower().lstrip(".")
    return _KIND_MEDIA_TYPE.get(suffix, "application/octet-stream")


def create_banner(
    store,
    *,
    title: str,
    subtitle: str,
    link_url: str,
    image_filename: str,
    sort_order: int | None = None,
    enabled: bool = True,
) -> dict:
    banner_id = uuid4().hex
    moment = _utc_iso()
    with store.connect(write=True) as db:
        if sort_order is None:
            row = db.execute("SELECT COALESCE(MAX(sort_order), 0) FROM home_banners").fetchone()
            sort_order = int(row[0]) + 10
        row = db.execute(
            "INSERT INTO home_banners"
            " (id, title, subtitle, link_url, image_filename, sort_order, enabled, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
            (
                banner_id,
                title,
                subtitle,
                link_url,
                image_filename,
                sort_order,
                1 if enabled else 0,
                moment,
                moment,
            ),
        ).fetchone()
    return _row_to_banner(row)


def update_banner(store, banner_id: str, changes: dict) -> dict | None:
    allowed = {"title", "subtitle", "link_url", "sort_order", "enabled"}
    updates = {key: value for key, value in changes.items() if key in allowed and value is not None}
    if not updates:
        return get_banner(store, banner_id)
    assignments = ", ".join(f"{key} = ?" for key in updates)
    values = []
    for key, value in updates.items():
        if key == "enabled":
            value = 1 if value else 0
        values.append(value)
    values.extend([_utc_iso(), banner_id])
    with store.connect(write=True) as db:
        row = db.execute(
            f"UPDATE home_banners SET {assignments}, updated_at = ? WHERE id = ? RETURNING *", values
        ).fetchone()
    return _row_to_banner(row) if row is not None else None


def delete_banner(store, banner_id: str) -> str | None:
    with store.connect(write=True) as db:
        row = db.execute(
            "DELETE FROM home_banners WHERE id = ? RETURNING image_filename", (banner_id,)
        ).fetchone()
    if row is None:
        return None
    filename = row["image_filename"]
    remove_banner_image(store.path, filename)
    return filename


def _month_day(birth_date: str | None) -> tuple[int, int] | None:
    match = _MONTH_DAY.match((birth_date or "").strip())
    if not match:
        return None
    month, day = int(match.group(2)), int(match.group(3))
    if not 1 <= month <= 12 or not 1 <= day <= 31:
        return None
    return month, day


def _anniversary(year: int, month: int, day: int) -> date:
    try:
        return date(year, month, day)
    except ValueError:
        return date(year, 2, 28)


def days_until_birthday(today: date, month: int, day: int) -> int:
    upcoming = _anniversary(today.year, month, day)
    if upcoming < today:
        upcoming = _anniversary(today.year + 1, month, day)
    return (upcoming - today).days


def birthday_badge(today: date, month: int, days: int) -> str:
    if days == 0:
        return "今日寿星 🎉"
    if month == today.month:
        return f"本月寿星 · {days} 天后"
    return f"即将过生日 · {days} 天后"


def compute_birthday_slides(
    catalog, today: date | None = None, limit: int = BIRTHDAY_SLIDE_LIMIT
) -> list[dict]:
    """Living pandas whose birthday is today or within the next 31 days.

    Deceased and unknown-status records never produce birthday wishes, even when a
    historical ``birth_date`` happens to match today's month and day.
    """

    reference = today or shanghai_today()
    candidates: list[tuple[int, str, dict]] = []
    seen: set[str] = set()
    for record in catalog.records:
        legacy = (record.get("legacy_panda_id") or "").strip()
        if not legacy or legacy in seen:
            continue
        month_day = _month_day(_normalize_date(record.get("birth_date")))
        if month_day is None:
            continue
        month, day = month_day
        days = days_until_birthday(reference, month, day)
        if days > BIRTHDAY_LOOKAHEAD_DAYS:
            continue
        card = catalog.card(record)
        if card["life_status"] != "living":
            continue
        seen.add(legacy)
        age_label = _age_label(card.get("birth_date"), card.get("death_date"), "living", today=reference)
        display_location = card.get("display_location")
        subtitle_parts = [part for part in (age_label, display_location) if part]
        slide = {
            "kind": "birthday",
            "id": f"birthday-{legacy}",
            "badge": birthday_badge(reference, month, days),
            "title": card.get("name") or "生日熊猫",
            "subtitle": " · ".join(subtitle_parts),
            "image_url": card.get("photo_url"),
            "photo_url": card.get("photo_url"),
            "link_url": f"#/panda/{quote(legacy, safe='')}",
            "legacy_panda_id": legacy,
            "name": card.get("name"),
            "studbook_id": card.get("studbook_id"),
            "birth_date": card.get("birth_date"),
            "age_label": age_label,
            "display_location": display_location,
            "days_until": days,
            "deletable": False,
            "reorderable": False,
        }
        candidates.append((days, card.get("name") or "", slide))
    candidates.sort(
        key=lambda item: (
            0 if item[0] == 0 else 1,
            0 if item[2].get("photo_url") else 1,
            item[0],
            item[1],
            item[2]["legacy_panda_id"],
        )
    )
    return [slide for _, _, slide in candidates[:limit]]


def custom_slides(store) -> list[dict]:
    slides = []
    for banner in list_banners(store):
        if not banner["enabled"]:
            continue
        slides.append(
            {
                "kind": "custom",
                "id": banner["id"],
                "banner_id": banner["id"],
                "badge": "精选推荐",
                "title": banner["title"],
                "subtitle": banner["subtitle"],
                "image_url": banner["image_url"],
                "link_url": banner["link_url"] or None,
                "sort_order": banner["sort_order"],
                "deletable": True,
                "reorderable": True,
            }
        )
    return slides


def default_slide() -> dict:
    return dict(DEFAULT_SLIDE)


def build_hero_slides(
    store, catalog=None, today: date | None = None, limit: int = BIRTHDAY_SLIDE_LIMIT
) -> list[dict]:
    resolved = catalog or catalog_for_store(store)
    return [
        default_slide(),
        *compute_birthday_slides(resolved, today=today, limit=limit),
        *custom_slides(store),
    ]
