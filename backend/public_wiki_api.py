"""Read-only public API for the panda encyclopedia (no login, GET only)."""

from __future__ import annotations

import re
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse

from .public_wiki_derive import (
    ATLAS_MEDIA_FILENAME, MEDIA_FILENAME, VIDEO_FILENAME, PublicWikiCatalog, catalog_for_store,
    resolve_atlas_media_file, resolve_media_file_in_dirs, resolve_video_dir, resolve_video_file,
)

router = APIRouter(prefix="/api/v1/public", tags=["public-wiki"])

MediaName = re.compile(MEDIA_FILENAME.pattern)
VideoName = re.compile(VIDEO_FILENAME.pattern)
AtlasMediaName = re.compile(ATLAS_MEDIA_FILENAME.pattern)


def _catalog(request: Request):
    return catalog_for_store(request.app.state.store)


@router.get("/filters")
def public_filters(request: Request):
    return _catalog(request).filters()


@router.get("/pandas")
def public_pandas(
    request: Request,
    q: str = Query(default="", max_length=64),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=24, ge=1, le=48),
    life_status: Literal["all", "living", "deceased", "unknown"] = "all",
    institution: str = Query(default="", max_length=64),
    country: str = Query(default="", max_length=32),
    gender: str = Query(default="", max_length=8),
    sort: Literal["updated_desc", "studbook_asc", "kinship_first"] = "updated_desc",
):
    return _catalog(request).listing(
        q=q, life_status=life_status, institution=institution, country=country,
        gender=gender, sort=sort, page=page, page_size=page_size,
    )


@router.get("/family-graph")
def public_family_graph(request: Request):
    return _catalog(request).global_family_graph()


@router.get("/institutions")
def public_institutions(request: Request):
    return _catalog(request).institutions_directory()


@router.get("/homes")
def public_homes(request: Request):
    return _catalog(request).atlas_homes()


@router.get("/guardians")
def public_guardians(request: Request):
    return _catalog(request).atlas_guardians()


@router.get("/atlas-media/{filename}")
def public_atlas_media(filename: str):
    if not AtlasMediaName.fullmatch(filename):
        raise HTTPException(status_code=404, detail="public_atlas_media_not_found")
    candidate = resolve_atlas_media_file(PublicWikiCatalog.snapshot_dir(), filename)
    if candidate is None:
        raise HTTPException(status_code=404, detail="public_atlas_media_not_found")
    return FileResponse(candidate, media_type="image/jpeg",
                        headers={"Cache-Control": "public, max-age=3600"})


@router.get("/pandas/{panda_id}")
def public_panda_detail(request: Request, panda_id: str):
    detail = _catalog(request).detail(panda_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="public_panda_not_found")
    return detail


@router.get("/media/{filename}")
def public_media(filename: str):
    if not MediaName.fullmatch(filename):
        raise HTTPException(status_code=404, detail="public_media_not_found")
    candidate = resolve_media_file_in_dirs(PublicWikiCatalog.snapshot_dir(), filename)
    if candidate is None:
        raise HTTPException(status_code=404, detail="public_media_not_found")
    return FileResponse(candidate, media_type="image/jpeg",
                        headers={"Cache-Control": "no-store"})


@router.get("/video/{filename}")
def public_video(filename: str):
    if not VideoName.fullmatch(filename):
        raise HTTPException(status_code=404, detail="public_video_not_found")
    directory = resolve_video_dir(PublicWikiCatalog.snapshot_dir())
    candidate = resolve_video_file(directory, filename) if directory is not None else None
    if candidate is None:
        raise HTTPException(status_code=404, detail="public_video_not_found")
    return FileResponse(candidate, media_type="video/mp4",
                        headers={"Cache-Control": "public, max-age=3600"})
