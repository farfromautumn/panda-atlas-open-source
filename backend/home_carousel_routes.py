"""FastAPI routes for the public home hero carousel and admin banner management."""

from __future__ import annotations

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict

from . import home_carousel
from .home_carousel import (
    BANNER_FILENAME,
    BannerValidationError,
)

router = APIRouter(tags=["home-carousel"])


def _store(request: Request):
    return request.app.state.store


def _require_admin(request: Request) -> None:
    if request.state.actor.role != "admin":
        raise HTTPException(status_code=403, detail="admin_required")


def _bad_request(error: BannerValidationError) -> HTTPException:
    return HTTPException(status_code=400, detail=str(error))


class BannerPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str | None = None
    subtitle: str | None = None
    link_url: str | None = None
    sort_order: int | None = None
    enabled: bool | None = None


@router.get("/api/v1/public/home-hero")
def public_home_hero(request: Request):
    store = _store(request)
    return {"slides": home_carousel.build_hero_slides(store)}


@router.get("/api/v1/public/banner-media/{filename}")
def public_banner_media(request: Request, filename: str):
    if not BANNER_FILENAME.fullmatch(filename):
        raise HTTPException(status_code=404, detail="banner_media_not_found")
    directory = home_carousel.banner_media_path(_store(request).path).resolve()
    candidate = (directory / filename).resolve()
    if directory not in candidate.parents or not candidate.is_file():
        raise HTTPException(status_code=404, detail="banner_media_not_found")
    return FileResponse(
        candidate,
        media_type=home_carousel.banner_media_type(filename),
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.get("/api/v1/admin/home-banners")
def admin_list_banners(request: Request):
    _require_admin(request)
    return home_carousel.list_banners(_store(request))


@router.post("/api/v1/admin/home-banners", status_code=201)
async def admin_create_banner(
    request: Request,
    image: UploadFile = File(...),
    title: str = Form(...),
    subtitle: str = Form(default=""),
    link_url: str = Form(default=""),
    sort_order: int | None = Form(default=None),
    enabled: bool = Form(default=True),
):
    _require_admin(request)
    store = _store(request)
    try:
        clean_title = home_carousel.clean_title(title)
        clean_subtitle = home_carousel.clean_subtitle(subtitle)
        clean_link = home_carousel.clean_link_url(link_url)
        clean_order = (
            home_carousel.clean_sort_order(sort_order) if sort_order is not None else None
        )
        data = await image.read(home_carousel.MAX_BANNER_BYTES + 1)
        kind = home_carousel.validate_banner_upload(image.filename, data)
    except BannerValidationError as error:
        raise _bad_request(error) from None

    filename = home_carousel.store_banner_image(store.path, data, kind)
    try:
        banner = home_carousel.create_banner(
            store,
            title=clean_title,
            subtitle=clean_subtitle,
            link_url=clean_link,
            image_filename=filename,
            sort_order=clean_order,
            enabled=enabled,
        )
    except Exception:
        home_carousel.remove_banner_image(store.path, filename)
        raise
    return banner


@router.patch("/api/v1/admin/home-banners/{banner_id}")
def admin_update_banner(request: Request, banner_id: str, payload: BannerPatch):
    _require_admin(request)
    changes = payload.model_dump(exclude_unset=True)
    try:
        if "title" in changes:
            changes["title"] = home_carousel.clean_title(changes["title"])
        if "subtitle" in changes:
            changes["subtitle"] = home_carousel.clean_subtitle(changes["subtitle"])
        if "link_url" in changes:
            changes["link_url"] = home_carousel.clean_link_url(changes["link_url"])
        if "sort_order" in changes and changes["sort_order"] is not None:
            changes["sort_order"] = home_carousel.clean_sort_order(changes["sort_order"])
    except BannerValidationError as error:
        raise _bad_request(error) from None
    banner = home_carousel.update_banner(_store(request), banner_id, changes)
    if banner is None:
        raise HTTPException(status_code=404, detail="banner_not_found")
    return banner


@router.delete("/api/v1/admin/home-banners/{banner_id}", status_code=204)
def admin_delete_banner(request: Request, banner_id: str):
    _require_admin(request)
    removed = home_carousel.delete_banner(_store(request), banner_id)
    if removed is None:
        raise HTTPException(status_code=404, detail="banner_not_found")
    return None
