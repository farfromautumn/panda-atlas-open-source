"""详情页互动持久化：游客评论、点赞、置顶与照片/视频投稿。

与 ``public_good.py`` 的“先审后公开”不同，本模块服务的是详情页的轻互动：

* 游客评论写入 SQLite 后立即公开（``status='published'``），机构审核员可以
  隐藏、恢复、置顶或删除；
* 影像投稿先落到磁盘（与数据库同级的 ``*.interaction-media`` 目录），数据库
  行以 ``status='pending'`` 等待机构审核，批准后才进入所有访客可见的列表；
* 删除自己的内容用 ``X-Owner-Token``：创建时返回一次明文令牌，库里只存
  SHA-256 摘要，避免泄露后可被直接冒用。

约束：零 LLM、零网络；文件类型同时校验扩展名与魔数，体积超限直接拒绝；
所有文件都写在固定目录内，公开文件的文件名由服务端生成（32 位十六进制 +
白名单扩展名），不存在路径穿越的可能。
"""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import uuid
from datetime import datetime, timezone
from logging import getLogger
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .public_text import LEGACY_ID, sanitize_text

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

LOG = getLogger(__name__)

CommentStatus = Literal["published", "hidden"]
MediaKind = Literal["photo", "video"]
MediaStatus = Literal["pending", "approved", "rejected"]

MAX_PHOTO_BYTES = 8 * 1024 * 1024
MAX_VIDEO_BYTES = 30 * 1024 * 1024

PHOTO_EXTENSIONS = {"jpg", "jpeg", "png", "webp"}
VIDEO_EXTENSIONS = {"mp4", "webm", "mov"}

CONTENT_TYPES = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
    "mp4": "video/mp4",
    "webm": "video/webm",
    "mov": "video/quicktime",
}

# 服务端生成的文件名：32 位小写十六进制 + 白名单扩展名。
MEDIA_FILENAME = re.compile(r"^[a-f0-9]{32}\.(jpg|jpeg|png|webp|mp4|webm|mov)$")

COMMENT_STATUS_LABELS = {"published": "社区留言", "hidden": "已隐藏"}
MEDIA_STATUS_LABELS = {
    "pending": "待机构审核",
    "approved": "游客共创已审核",
    "rejected": "已退回",
}


# ---------------------------------------------------------------------------
# 数据模型
# ---------------------------------------------------------------------------


class CommentCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    author: str = Field(default="", max_length=24)
    body: str = Field(min_length=1, max_length=300)
    tag: str = Field(default="", max_length=24)

    @field_validator("author", "body", "tag")
    @classmethod
    def _normalize(cls, value: str) -> str:
        return sanitize_text(value)

    @model_validator(mode="after")
    def _require_body(self):
        if not self.body:
            raise ValueError("body must not be blank")
        return self


class CommentModeration(BaseModel):
    model_config = ConfigDict(extra="forbid")

    decision: Literal["approve", "hide", "pin", "unpin"]


class MediaReview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    decision: Literal["approve", "reject"]
    review_note: str = Field(default="", max_length=300)

    @field_validator("review_note")
    @classmethod
    def _normalize(cls, value: str) -> str:
        return sanitize_text(value)


class LikeToggle(BaseModel):
    """``liked`` 为空时按“点赞 +1”处理，便于旧客户端直接调用。"""

    model_config = ConfigDict(extra="forbid")

    liked: bool | None = None


# ---------------------------------------------------------------------------
# 建表与通用工具
# ---------------------------------------------------------------------------

SCHEMA = """
CREATE TABLE IF NOT EXISTS public_comments (
    id TEXT PRIMARY KEY,
    panda_id TEXT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    tag TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    likes INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'published',
    owner_hash TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS public_comments_panda
    ON public_comments(panda_id, pinned DESC, created_at DESC);
CREATE TABLE IF NOT EXISTS public_media_uploads (
    id TEXT PRIMARY KEY,
    panda_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    filename TEXT NOT NULL,
    title TEXT NOT NULL,
    caption TEXT,
    author TEXT NOT NULL,
    shot_date TEXT,
    likes INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    reviewer TEXT,
    review_note TEXT,
    owner_hash TEXT,
    created_at TEXT NOT NULL,
    reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS public_media_uploads_panda
    ON public_media_uploads(panda_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS public_media_uploads_status
    ON public_media_uploads(status, created_at DESC);
"""

_COMMENT_COLUMNS = (
    "id", "panda_id", "author", "body", "tag", "pinned", "likes", "status",
    "created_at",
)
_MEDIA_COLUMNS = (
    "id", "panda_id", "kind", "filename", "title", "caption", "author",
    "shot_date", "likes", "status", "reviewer", "review_note", "created_at",
    "reviewed_at",
)


def _now_iso() -> str:
    """微秒精度，保证同一秒内连续写入仍能按时间稳定排序。"""
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def ensure_interaction_tables(store) -> None:
    """幂等建表，兼容 ``tmp_path``、内存库与既有数据库。"""
    with store.connect() as db:
        exists = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='public_comments'"
        ).fetchone()
    if exists:
        return
    with store.connect(write=True) as db:
        db.executescript(SCHEMA)


def _interaction_media_dir(db_path: str | Path) -> Path:
    """上传文件目录：与数据库同级，避免写入机构快照与前端静态目录。"""
    path = Path(db_path)
    return path.with_name(path.name + ".interaction-media")


def _owner_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _owner_matches(stored_hash: str | None, token: str | None) -> bool:
    if not stored_hash or not token:
        return False
    return hmac.compare_digest(stored_hash, _owner_hash(token))


def _require_panda_id(panda_id: str) -> str:
    value = sanitize_text(panda_id)
    if not LEGACY_ID.fullmatch(value):
        raise ValueError("invalid_panda_id")
    return value


# ---------------------------------------------------------------------------
# 评论
# ---------------------------------------------------------------------------


def _comment_dict(row) -> dict[str, Any]:
    item = {column: row[column] for column in _COMMENT_COLUMNS}
    item["pinned"] = bool(row["pinned"])
    item["likes"] = int(row["likes"] or 0)
    item["status"] = str(row["status"])
    item["status_label"] = COMMENT_STATUS_LABELS.get(item["status"], "社区留言")
    return item


def create_comment(store, panda_id: str, payload: CommentCreate) -> dict[str, Any]:
    """落库并返回创建结果；``owner_token`` 只在此处返回一次。"""
    ensure_interaction_tables(store)
    panda = _require_panda_id(panda_id)
    owner_token = secrets.token_urlsafe(24)
    item = {
        "id": uuid.uuid4().hex,
        "panda_id": panda,
        "author": payload.author or "熊猫之友",
        "body": payload.body,
        "tag": payload.tag or None,
        "pinned": 0,
        "likes": 0,
        "status": "published",
        "owner_hash": _owner_hash(owner_token),
        "created_at": _now_iso(),
    }
    with store.connect(write=True) as db:
        db.execute(
            "INSERT INTO public_comments ("
            + ", ".join((*_COMMENT_COLUMNS, "owner_hash"))
            + ") VALUES ("
            + ", ".join("?" for _ in range(len(_COMMENT_COLUMNS) + 1))
            + ")",
            tuple(item[column] for column in (*_COMMENT_COLUMNS, "owner_hash")),
        )
        row = db.execute("SELECT * FROM public_comments WHERE id = ?", (item["id"],)).fetchone()
    return {**_comment_dict(row), "owner_token": owner_token}


def list_comments(store, panda_id: str) -> list[dict[str, Any]]:
    ensure_interaction_tables(store)
    panda = _require_panda_id(panda_id)
    with store.connect() as db:
        rows = db.execute(
            "SELECT * FROM public_comments WHERE panda_id = ? AND status = 'published'"
            " ORDER BY pinned DESC, created_at DESC, id DESC",
            (panda,),
        ).fetchall()
    return [_comment_dict(row) for row in rows]


def _comment_owner_hash(store, comment_id: str) -> str | None:
    with store.connect() as db:
        row = db.execute(
            "SELECT owner_hash FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone()
    return str(row["owner_hash"]) if row and row["owner_hash"] else None


def comment_owned_by(store, comment_id: str, owner_token: str | None) -> bool:
    return _owner_matches(_comment_owner_hash(store, comment_id), owner_token)


def comment_exists(store, comment_id: str) -> bool:
    ensure_interaction_tables(store)
    with store.connect() as db:
        return db.execute(
            "SELECT 1 FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone() is not None


def toggle_comment_like(
    store, comment_id: str, liked: bool | None = None,
) -> dict[str, Any] | None:
    """原子增减点赞数；``liked=False`` 用于前端取消点赞。"""
    ensure_interaction_tables(store)
    delta = -1 if liked is False else 1
    with store.connect(write=True) as db:
        row = db.execute(
            "SELECT id FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone()
        if row is None:
            return None
        db.execute(
            "UPDATE public_comments SET likes = MAX(0, likes + ?) WHERE id = ?",
            (delta, comment_id),
        )
        updated = db.execute(
            "SELECT * FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone()
    return _comment_dict(updated)


def pin_comment(store, comment_id: str) -> dict[str, Any] | None:
    """在置顶 / 取消置顶之间切换。"""
    ensure_interaction_tables(store)
    with store.connect(write=True) as db:
        row = db.execute(
            "SELECT * FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone()
        if row is None:
            return None
        pinned = 0 if row["pinned"] else 1
        db.execute(
            "UPDATE public_comments SET pinned = ? WHERE id = ?", (pinned, comment_id)
        )
        updated = db.execute(
            "SELECT * FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone()
    return _comment_dict(updated)


def moderate_comment(store, comment_id: str, decision: str) -> dict[str, Any] | None:
    """审核员操作：approve / hide / pin / unpin。"""
    ensure_interaction_tables(store)
    with store.connect(write=True) as db:
        row = db.execute(
            "SELECT * FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone()
        if row is None:
            return None
        if decision == "approve":
            db.execute(
                "UPDATE public_comments SET status = 'published' WHERE id = ?",
                (comment_id,),
            )
        elif decision == "hide":
            db.execute(
                "UPDATE public_comments SET status = 'hidden', pinned = 0 WHERE id = ?",
                (comment_id,),
            )
        elif decision == "pin":
            db.execute(
                "UPDATE public_comments SET pinned = 1 WHERE id = ?", (comment_id,)
            )
        elif decision == "unpin":
            db.execute(
                "UPDATE public_comments SET pinned = 0 WHERE id = ?", (comment_id,)
            )
        else:
            raise ValueError("invalid_decision")
        updated = db.execute(
            "SELECT * FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone()
    return _comment_dict(updated)


def delete_comment(store, comment_id: str) -> bool:
    ensure_interaction_tables(store)
    with store.connect(write=True) as db:
        row = db.execute(
            "SELECT id FROM public_comments WHERE id = ?", (comment_id,)
        ).fetchone()
        if row is None:
            return False
        db.execute("DELETE FROM public_comments WHERE id = ?", (comment_id,))
    return True


# ---------------------------------------------------------------------------
# 影像投稿：文件校验、落盘与数据库行
# ---------------------------------------------------------------------------

_ALLOWED_EXTENSIONS_BY_SNIFF = {
    "jpg": {"jpg", "jpeg"},
    "png": {"png"},
    "webp": {"webp"},
    "mp4": {"mp4", "mov"},
    "webm": {"webm"},
}


def _sniff_media_type(head: bytes) -> str | None:
    """按魔数识别真实文件类型，扩展名只作辅助校验。"""
    if head.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        return "mp4"
    if head.startswith(b"\x1a\x45\xdf\xa3"):
        return "webm"
    return None


def _media_dict(row, *, include_ids: set[str] | None = None) -> dict[str, Any]:
    item = {column: row[column] for column in _MEDIA_COLUMNS}
    item["likes"] = int(row["likes"] or 0)
    item["status"] = str(row["status"])
    item["status_label"] = MEDIA_STATUS_LABELS.get(item["status"], str(item["status"]))
    item["url"] = f"/api/v1/public/uploads/{item['filename']}"
    item["content_type"] = CONTENT_TYPES.get(str(item["filename"]).rsplit(".", 1)[-1], "")
    item["mine"] = bool(include_ids and item["id"] in include_ids)
    return item


def store_media(
    store,
    panda_id: str,
    *,
    kind: str,
    upload_name: str,
    data: bytes,
    title: str,
    caption: str,
    author: str,
    shot_date: str,
) -> dict[str, Any]:
    """校验类型与体积后落盘并插入待审记录。

    校验失败抛 ``ValueError``（``unsupported_media_type`` / ``file_too_large``
    等），由路由层转换成 400。
    """
    ensure_interaction_tables(store)
    panda = _require_panda_id(panda_id)
    if kind not in ("photo", "video"):
        raise ValueError("invalid_media_kind")

    extension = Path(upload_name or "").suffix.lower().lstrip(".")
    allowed = PHOTO_EXTENSIONS if kind == "photo" else VIDEO_EXTENSIONS
    if extension not in allowed:
        raise ValueError("unsupported_media_type")

    limit = MAX_PHOTO_BYTES if kind == "photo" else MAX_VIDEO_BYTES
    if not data:
        raise ValueError("empty_file")
    if len(data) > limit:
        raise ValueError("file_too_large")

    sniffed = _sniff_media_type(data[:32])
    if sniffed is None or extension not in _ALLOWED_EXTENSIONS_BY_SNIFF.get(sniffed, set()):
        raise ValueError("unsupported_media_type")

    directory = _interaction_media_dir(store.path)
    directory.mkdir(parents=True, exist_ok=True)
    filename = f"{uuid.uuid4().hex}.{extension}"
    target = directory / filename
    if target.parent != directory or not MEDIA_FILENAME.fullmatch(filename):
        raise ValueError("unsupported_media_type")

    owner_token = secrets.token_urlsafe(24)
    item = {
        "id": uuid.uuid4().hex,
        "panda_id": panda,
        "kind": kind,
        "filename": filename,
        "title": sanitize_text(title)[:80] or "游客影像分享",
        "caption": sanitize_text(caption)[:180] or None,
        "author": sanitize_text(author)[:40] or "热心游客",
        "shot_date": sanitize_text(shot_date)[:32] or None,
        "likes": 0,
        "status": "pending",
        "reviewer": None,
        "review_note": None,
        "owner_hash": _owner_hash(owner_token),
        "created_at": _now_iso(),
        "reviewed_at": None,
    }
    try:
        target.write_bytes(data)
        with store.connect(write=True) as db:
            db.execute(
                "INSERT INTO public_media_uploads ("
                + ", ".join((*_MEDIA_COLUMNS, "owner_hash"))
                + ") VALUES ("
                + ", ".join("?" for _ in range(len(_MEDIA_COLUMNS) + 1))
                + ")",
                tuple(item[column] for column in (*_MEDIA_COLUMNS, "owner_hash")),
            )
            row = db.execute(
                "SELECT * FROM public_media_uploads WHERE id = ?", (item["id"],)
            ).fetchone()
    except BaseException:
        _remove_media_file(target)
        raise
    return {**_media_dict(row, include_ids={item["id"]}), "owner_token": owner_token}


def list_media(
    store, panda_id: str, include_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    """公开列表：已批准条目；``include_ids`` 额外带出上传者自己的待审/退回条目。"""
    ensure_interaction_tables(store)
    panda = _require_panda_id(panda_id)
    ids = [str(value) for value in (include_ids or []) if value][:50]
    sql = "SELECT * FROM public_media_uploads WHERE panda_id = ? AND (status = 'approved'"
    params: list[Any] = [panda]
    if ids:
        sql += " OR id IN (" + ", ".join("?" for _ in ids) + ")"
        params.extend(ids)
    sql += ") ORDER BY created_at DESC, id DESC"
    with store.connect() as db:
        rows = db.execute(sql, tuple(params)).fetchall()
    include = set(ids)
    return [_media_dict(row, include_ids=include) for row in rows]


def list_admin_media(store, status: str | None = None) -> list[dict[str, Any]]:
    ensure_interaction_tables(store)
    sql = "SELECT * FROM public_media_uploads"
    params: tuple = ()
    if status:
        sql += " WHERE status = ?"
        params = (status,)
    sql += " ORDER BY created_at DESC, id DESC"
    with store.connect() as db:
        rows = db.execute(sql, params).fetchall()
    return [_media_dict(row) for row in rows]


def list_admin_comments(store) -> list[dict[str, Any]]:
    ensure_interaction_tables(store)
    with store.connect() as db:
        rows = db.execute(
            "SELECT * FROM public_comments ORDER BY created_at DESC, id DESC LIMIT 300"
        ).fetchall()
    return [_comment_dict(row) for row in rows]


def interaction_stats(store) -> dict[str, int]:
    ensure_interaction_tables(store)
    stats = {
        "pending_media": 0, "approved_media": 0, "rejected_media": 0,
        "total_media": 0, "comments": 0, "pinned_comments": 0,
    }
    with store.connect() as db:
        for row in db.execute(
            "SELECT status, COUNT(*) AS n FROM public_media_uploads GROUP BY status"
        ):
            key = f"{row['status']}_media"
            stats[key] = int(row["n"])
            stats["total_media"] += int(row["n"])
        comment_row = db.execute(
            "SELECT COUNT(*) AS n, SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END) AS pinned"
            " FROM public_comments"
        ).fetchone()
    stats["comments"] = int(comment_row["n"] or 0)
    stats["pinned_comments"] = int(comment_row["pinned"] or 0)
    return stats


def _media_row(store, media_id: str):
    ensure_interaction_tables(store)
    with store.connect() as db:
        return db.execute(
            "SELECT * FROM public_media_uploads WHERE id = ?", (media_id,)
        ).fetchone()


def media_owned_by(store, media_id: str, owner_token: str | None) -> bool:
    row = _media_row(store, media_id)
    return bool(row) and _owner_matches(row["owner_hash"], owner_token)


def media_exists(store, media_id: str) -> bool:
    return _media_row(store, media_id) is not None


def review_media(
    store, media_id: str, decision: str, review_note: str = "", reviewer: str = "",
) -> dict[str, Any] | None:
    ensure_interaction_tables(store)
    if decision not in ("approve", "reject"):
        raise ValueError("invalid_decision")
    status = "approved" if decision == "approve" else "rejected"
    with store.connect(write=True) as db:
        row = db.execute(
            "SELECT id FROM public_media_uploads WHERE id = ?", (media_id,)
        ).fetchone()
        if row is None:
            return None
        db.execute(
            "UPDATE public_media_uploads SET status = ?, reviewer = ?, review_note = ?,"
            " reviewed_at = ? WHERE id = ?",
            (status, reviewer or "", review_note, _now_iso(), media_id),
        )
        updated = db.execute(
            "SELECT * FROM public_media_uploads WHERE id = ?", (media_id,)
        ).fetchone()
    return _media_dict(updated)


def toggle_media_like(store, media_id: str, liked: bool | None = None) -> dict[str, Any] | None:
    ensure_interaction_tables(store)
    delta = -1 if liked is False else 1
    with store.connect(write=True) as db:
        row = db.execute(
            "SELECT id FROM public_media_uploads WHERE id = ?", (media_id,)
        ).fetchone()
        if row is None:
            return None
        db.execute(
            "UPDATE public_media_uploads SET likes = MAX(0, likes + ?) WHERE id = ?",
            (delta, media_id),
        )
        updated = db.execute(
            "SELECT * FROM public_media_uploads WHERE id = ?", (media_id,)
        ).fetchone()
    return _media_dict(updated)


def _remove_media_file(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        LOG.warning("Could not remove an interaction media file", exc_info=True)


def delete_media(store, media_id: str) -> bool:
    """删除数据库行并清理磁盘文件；文件缺失不影响删除结果。"""
    ensure_interaction_tables(store)
    with store.connect(write=True) as db:
        row = db.execute(
            "DELETE FROM public_media_uploads WHERE id = ? RETURNING filename", (media_id,)
        ).fetchone()
    if row is None:
        return False
    filename = str(row["filename"])
    if MEDIA_FILENAME.fullmatch(filename):
        _remove_media_file(_interaction_media_dir(store.path) / filename)
    return True


def media_file_path(store, filename: str) -> Path | None:
    """严格校验文件名后返回磁盘路径；非法或越界一律 None（路由回 404）。"""
    if not MEDIA_FILENAME.fullmatch(filename):
        return None
    directory = _interaction_media_dir(store.path)
    candidate = (directory / filename).resolve()
    if candidate.parent != directory.resolve():
        return None
    if not candidate.is_file():
        return None
    ensure_interaction_tables(store)
    with store.connect() as db:
        exists = db.execute(
            "SELECT 1 FROM public_media_uploads WHERE filename = ?", (filename,)
        ).fetchone()
    return candidate if exists else None


def media_content_type(filename: str) -> str:
    return CONTENT_TYPES.get(filename.rsplit(".", 1)[-1].lower(), "application/octet-stream")
