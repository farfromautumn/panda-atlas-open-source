"""详情页互动 API：评论、点赞、置顶与影像投稿。

挂载后：

* ``GET    /api/v1/public/pandas/{panda_id}/interactions``   公开读取评论与已审影像
* ``POST   /api/v1/public/pandas/{panda_id}/comments``       游客发表评论（落库即公开）
* ``POST   /api/v1/public/comments/{id}/like``               点赞 / 取消点赞
* ``POST   /api/v1/public/comments/{id}/pin``                置顶（审核员或评论作者）
* ``DELETE /api/v1/public/comments/{id}``                    删除（审核员或作者令牌）
* ``POST   /api/v1/public/pandas/{panda_id}/media``          多部件上传照片 / 视频，落盘待审
* ``GET    /api/v1/public/uploads/{filename}``               公开读取服务端生成的影像文件
* ``POST   /api/v1/public/media/{id}/like``                  影像点赞
* ``DELETE /api/v1/public/media/{id}``                       撤回（审核员或作者令牌）
* ``GET    /api/v1/admin/interactions``                      审核队列（审核员 / 管理员）
* ``POST   /api/v1/admin/interactions/media/{id}/review``    批准 / 退回影像
* ``POST   /api/v1/admin/interactions/comments/{id}/moderate`` 评论审核与置顶

``/api/v1/public/`` 前缀在 ``backend/main.py`` 的鉴权中间件里豁免，因此公开
读与投稿无需登录；写操作在 ``PANDA_MIRROR_READ_ONLY=true`` 时由中间件与
本路由共同返回 ``403 mirror_read_only``。
"""

from __future__ import annotations

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse

from .auth import Actor, StoreError
from .public_interactions import (
    CommentCreate,
    CommentModeration,
    LikeToggle,
    MediaReview,
    MAX_PHOTO_BYTES,
    MAX_VIDEO_BYTES,
    comment_exists,
    comment_owned_by,
    create_comment,
    delete_comment,
    delete_media,
    ensure_interaction_tables,
    interaction_stats,
    list_admin_comments,
    list_admin_media,
    list_comments,
    list_media,
    media_content_type,
    media_exists,
    media_file_path,
    media_owned_by,
    moderate_comment,
    pin_comment,
    review_media,
    store_media,
    toggle_comment_like,
    toggle_media_like,
)

router = APIRouter(prefix="/api/v1", tags=["public-interactions"])

MODERATOR_ROLES = {"admin", "reviewer"}


def _read_only(request: Request) -> bool:
    settings = getattr(request.app.state, "settings", None)
    return bool(getattr(settings, "mirror_read_only", False)) and not bool(
        getattr(settings, "demo_full_experience", False)
    )


def _block_read_only(request: Request) -> None:
    if _read_only(request):
        raise HTTPException(status_code=403, detail="mirror_read_only")


def _moderator(request: Request):
    """公共前缀不走鉴权中间件，这里按需解析 Authorization 头。"""
    actor = getattr(request.state, "actor", None)
    if actor is not None:
        return actor if getattr(actor, "role", None) in MODERATOR_ROLES else None
    header = request.headers.get("Authorization")
    if not header:
        settings = getattr(request.app.state, "settings", None)
        if getattr(settings, "demo_full_experience", False) and getattr(
            settings, "allow_guest_demo", False
        ):
            return Actor(username="demo_judge", role="admin")
        return None
    try:
        actor, _session = request.app.state.auth.identify(header)
    except StoreError:
        return None
    return actor if getattr(actor, "role", None) in MODERATOR_ROLES else None


def _require_moderator(request: Request):
    actor = _moderator(request)
    if actor is None:
        raise HTTPException(status_code=403, detail="moderator_role_required")
    return actor


def _owner_token(request: Request) -> str | None:
    value = request.headers.get("X-Owner-Token")
    return value.strip() if value and value.strip() else None


def _raise_validation(error: ValueError) -> None:
    detail = str(error) or "invalid_interaction_payload"
    status = 413 if detail == "file_too_large" else 400
    raise HTTPException(status_code=status, detail=detail)


# ---------------------------------------------------------------------------
# 公开读取与投稿
# ---------------------------------------------------------------------------


@router.get("/public/pandas/{panda_id}/interactions")
def public_panda_interactions(
    request: Request,
    panda_id: str,
    include_ids: str = Query(default="", max_length=1800),
):
    store = request.app.state.store
    ids = [part.strip() for part in include_ids.split(",") if part.strip()][:50]
    try:
        comments = list_comments(store, panda_id)
        media = list_media(store, panda_id, ids)
    except ValueError as error:
        _raise_validation(error)
    return {
        "panda_id": panda_id,
        "comments": comments,
        "media": media,
        "counts": {"comments": len(comments), "media": len(media)},
    }


@router.post("/public/pandas/{panda_id}/comments", status_code=201)
def submit_public_comment(request: Request, panda_id: str, payload: CommentCreate):
    _block_read_only(request)
    try:
        return create_comment(request.app.state.store, panda_id, payload)
    except ValueError as error:
        _raise_validation(error)


@router.post("/public/comments/{comment_id}/like")
def like_public_comment(
    request: Request, comment_id: str, payload: LikeToggle | None = None,
):
    _block_read_only(request)
    item = toggle_comment_like(
        request.app.state.store, comment_id, payload.liked if payload else None,
    )
    if item is None:
        raise HTTPException(status_code=404, detail="comment_not_found")
    return item


@router.post("/public/comments/{comment_id}/pin")
def pin_public_comment(request: Request, comment_id: str):
    _block_read_only(request)
    store = request.app.state.store
    if not comment_exists(store, comment_id):
        raise HTTPException(status_code=404, detail="comment_not_found")
    if _moderator(request) is None and not comment_owned_by(store, comment_id, _owner_token(request)):
        raise HTTPException(status_code=403, detail="comment_pin_forbidden")
    item = pin_comment(store, comment_id)
    if item is None:
        raise HTTPException(status_code=404, detail="comment_not_found")
    return item


@router.delete("/public/comments/{comment_id}")
def remove_public_comment(request: Request, comment_id: str):
    _block_read_only(request)
    store = request.app.state.store
    if not comment_exists(store, comment_id):
        raise HTTPException(status_code=404, detail="comment_not_found")
    if _moderator(request) is None and not comment_owned_by(store, comment_id, _owner_token(request)):
        raise HTTPException(status_code=403, detail="comment_delete_forbidden")
    if not delete_comment(store, comment_id):
        raise HTTPException(status_code=404, detail="comment_not_found")
    return {"deleted": True, "id": comment_id}


@router.post("/public/pandas/{panda_id}/media", status_code=201)
async def upload_public_media(
    request: Request,
    panda_id: str,
    kind: str = Form(default="photo"),
    title: str = Form(default=""),
    caption: str = Form(default=""),
    author: str = Form(default=""),
    shot_date: str = Form(default=""),
    file: UploadFile = File(...),
):
    _block_read_only(request)
    if kind not in ("photo", "video"):
        raise HTTPException(status_code=400, detail="invalid_media_kind")
    limit = MAX_PHOTO_BYTES if kind == "photo" else MAX_VIDEO_BYTES
    data = await file.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(status_code=413, detail="file_too_large")
    try:
        return store_media(
            request.app.state.store,
            panda_id,
            kind=kind,
            upload_name=file.filename or "",
            data=data,
            title=title,
            caption=caption,
            author=author,
            shot_date=shot_date,
        )
    except ValueError as error:
        _raise_validation(error)


@router.get("/public/uploads/{filename}")
def public_upload_file(request: Request, filename: str):
    candidate = media_file_path(request.app.state.store, filename)
    if candidate is None:
        raise HTTPException(status_code=404, detail="public_upload_not_found")
    return FileResponse(
        candidate,
        media_type=media_content_type(filename),
        headers={"Cache-Control": "public, max-age=600"},
    )


@router.post("/public/media/{media_id}/like")
def like_public_media(request: Request, media_id: str, payload: LikeToggle | None = None):
    _block_read_only(request)
    item = toggle_media_like(
        request.app.state.store, media_id, payload.liked if payload else None,
    )
    if item is None:
        raise HTTPException(status_code=404, detail="media_not_found")
    return item


@router.delete("/public/media/{media_id}")
def remove_public_media(request: Request, media_id: str):
    _block_read_only(request)
    store = request.app.state.store
    if not media_exists(store, media_id):
        raise HTTPException(status_code=404, detail="media_not_found")
    if _moderator(request) is None and not media_owned_by(store, media_id, _owner_token(request)):
        raise HTTPException(status_code=403, detail="media_delete_forbidden")
    if not delete_media(store, media_id):
        raise HTTPException(status_code=404, detail="media_not_found")
    return {"deleted": True, "id": media_id}


# ---------------------------------------------------------------------------
# 审核队列
# ---------------------------------------------------------------------------


@router.get("/admin/interactions")
def admin_interactions(
    request: Request,
    status: str = Query(default="all", pattern="^(all|pending|approved|rejected)$"),
):
    _require_moderator(request)
    store = request.app.state.store
    ensure_interaction_tables(store)
    return {
        "stats": interaction_stats(store),
        "status": status,
        "media": list_admin_media(store, None if status == "all" else status),
        "comments": list_admin_comments(store),
    }


@router.post("/admin/interactions/media/{media_id}/review")
def admin_review_media(request: Request, media_id: str, payload: MediaReview):
    actor = _require_moderator(request)
    _block_read_only(request)
    try:
        item = review_media(
            request.app.state.store,
            media_id,
            payload.decision,
            payload.review_note,
            getattr(actor, "username", "") or "",
        )
    except ValueError as error:
        _raise_validation(error)
    if item is None:
        raise HTTPException(status_code=404, detail="media_not_found")
    return item


@router.post("/admin/interactions/comments/{comment_id}/moderate")
def admin_moderate_comment(request: Request, comment_id: str, payload: CommentModeration):
    _require_moderator(request)
    _block_read_only(request)
    try:
        item = moderate_comment(request.app.state.store, comment_id, payload.decision)
    except ValueError as error:
        _raise_validation(error)
    if item is None:
        raise HTTPException(status_code=404, detail="comment_not_found")
    return item
