"""公益计划 API：公开溯源、公众投稿、机构审核。

挂载后：

* ``GET  /api/v1/public/traceability``                 公开，无需登录
* ``GET  /api/v1/public/contributions``                公开，仅返回已批准条目
* ``POST /api/v1/public/contributions``                公众投稿，落入待审队列
* ``GET  /api/v1/admin/contributions``                 审核员/管理员
* ``POST /api/v1/admin/contributions/{id}/review``     审核员/管理员

``/api/v1/public/`` 前缀在 ``backend/main.py`` 的鉴权中间件中已豁免，
因此匿名访客可以直接投稿；``mirror_read_only`` 部署会由中间件与本路由
双重拒绝并返回 ``403 mirror_read_only``。
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request

from .public_good import (
    KIND_LABELS,
    ContributionCreate,
    ContributionReview,
    build_public_traceability,
    contribution_stats,
    create_contribution,
    list_contributions,
    review_contribution,
)
from .public_wiki_derive import catalog_for_store

router = APIRouter(prefix="/api/v1", tags=["public-good"])

MODERATOR_ROLES = {"admin", "reviewer"}


def _require_moderator(request: Request):
    actor = getattr(request.state, "actor", None)
    role = getattr(actor, "role", None)
    if role not in MODERATOR_ROLES:
        raise HTTPException(status_code=403, detail="moderator_role_required")
    return actor


def _with_label(item: dict) -> dict:
    return item | {"kind_label": KIND_LABELS.get(str(item.get("kind")), str(item.get("kind")))}


@router.get("/public/traceability")
def public_traceability(request: Request):
    store = request.app.state.store
    payload = build_public_traceability(catalog_for_store(store))
    stats = contribution_stats(store)
    payload["moderation"] = {
        "pending": stats["pending"],
        "approved": stats["approved"],
        "note": "公开页只展示已批准条目；投稿默认进入待审队列。",
    }
    return payload


@router.get("/public/contributions")
def public_contributions(request: Request):
    store = request.app.state.store
    stats = contribution_stats(store)
    items = [_with_label(item) for item in list_contributions(store, "approved")][:100]
    return {
        "stats": {
            "pending": stats["pending"],
            "approved": stats["approved"],
            "total": stats["total"],
        },
        "items": items,
    }


def _mirror_read_only(request: Request) -> bool:
    settings = getattr(request.app.state, "settings", None)
    return bool(getattr(settings, "mirror_read_only", False)) and not bool(
        getattr(settings, "demo_full_experience", False)
    )


@router.post("/public/contributions", status_code=201)
def submit_contribution(request: Request, payload: ContributionCreate):
    if _mirror_read_only(request):
        raise HTTPException(status_code=403, detail="mirror_read_only")
    item = create_contribution(request.app.state.store, payload)
    return _with_label(item)


@router.get("/admin/contributions")
def admin_contributions(
    request: Request,
    status: Literal["all", "pending", "approved", "rejected"] = Query(default="all"),
):
    _require_moderator(request)
    store = request.app.state.store
    filter_value = None if status == "all" else status
    return {
        "stats": contribution_stats(store),
        "status": status,
        "items": [_with_label(item) for item in list_contributions(store, filter_value)],
    }


@router.post("/admin/contributions/{contribution_id}/review")
def admin_review_contribution(
    request: Request, contribution_id: str, payload: ContributionReview,
):
    actor = _require_moderator(request)
    item = review_contribution(
        request.app.state.store,
        contribution_id,
        payload.decision,
        payload.review_note,
        getattr(actor, "username", "") or "",
    )
    if item is None:
        raise HTTPException(status_code=404, detail="contribution_not_found")
    return _with_label(item)
