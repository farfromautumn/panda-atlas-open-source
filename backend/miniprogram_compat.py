"""Original uni-app encyclopedia and map routes, backed by local data."""

import json
import os
import re
from functools import lru_cache
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Path as RoutePath, Request
from fastapi.responses import JSONResponse

from .miniprogram_publications import PublicField, Publications, PublishInput, RollbackInput
from .miniprogram_workbench import apply_update, approved_updates, update_times
from .store import StoreError


router = APIRouter(tags=["legacy miniprogram"])
LIST_FIELDS = ("id", "pandaName", "pandaImg", "birthday", "gender", "areaName", "areaId", "areaType", "album")
DETAIL_FIELDS = (*LIST_FIELDS, "biography", "dieTime", "isWild", "birthplaceName", "cityName")
PLACEHOLDER = "/static/img/default.png"
THUMBNAIL = re.compile(r"/static/historical-thumbnails/[a-f0-9]{24}\.jpg")
LEGACY_ID = re.compile(r"[1-9]\d*")


def image(value):
    return value if isinstance(value, str) and THUMBNAIL.fullmatch(value) else PLACEHOLDER


@lru_cache(maxsize=2)
def load_history(directory: Path):
    snapshot = json.loads((directory / "snapshot.json").read_text("utf-8-sig"))
    national_map = json.loads((directory / "national-map.json").read_text("utf-8-sig"))
    entries = {}
    for raw in snapshot["entries"]:
        entry = {key: raw[key] for key in DETAIL_FIELDS if key in raw}
        legacy = entry["id"]
        if not isinstance(legacy, str) or not LEGACY_ID.fullmatch(legacy) or legacy in entries:
            raise ValueError("Invalid or duplicate historical ID")
        if not isinstance(entry.get("pandaName"), str) or not entry["pandaName"]:
            raise ValueError("Missing historical name")
        for key in entry.keys() - {"album"}:
            if entry[key] is not None and type(entry[key]) not in (str, int):
                raise ValueError("Historical data has an invalid field")
        entry["pandaImg"] = image(entry.get("pandaImg"))
        entry["album"] = [image(value) for value in entry.get("album", [])] or [PLACEHOLDER]
        entries[legacy] = entry
    regions = [{key: row[key] for key in ("cityId", "cityName", "num")} for row in snapshot["zooRegions"]]
    if not entries or national_map.get("type") != "FeatureCollection":
        raise ValueError("Missing historical data")
    return entries, regions, snapshot["zooUnresolved"], national_map


def history():
    location = os.environ.get("PANDA_MINIPROGRAM_SNAPSHOT_DIR")
    if not location:
        raise StoreError(503, "miniprogram_history_not_configured")
    try:
        return load_history(Path(location).resolve(strict=True))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise StoreError(503, "miniprogram_history_unavailable") from None


def response(data=None, *, code=200, message=None, **extra):
    body = {"code": code}
    if message is None:
        body["data"] = data
    else:
        body["message"] = message
    return JSONResponse(body | extra, status_code=code, headers={"Cache-Control": "no-store"})


def page_number(value, default):
    try:
        parsed = int(float(value))
    except (TypeError, ValueError, OverflowError):
        return default
    return max(1, parsed or default)


@router.post("/frontend/panda/pandaList")
@router.post("/frontend/panda/pandaList/nologion")
def panda_list(request: Request, params: dict | None = None):
    entries, *_ = history()
    params = params or {}
    keyword = str(params.get("keyword") or "").strip().lower()
    area_id = "" if params.get("areaId") is None else str(params["areaId"])
    area_type = "" if params.get("areaType") is None else str(params["areaType"])
    page_no = page_number(params.get("pageNum"), 1)
    page_size = min(100, page_number(params.get("pageSize"), 10))
    matches = [row for row in entries.values() if (not keyword or keyword in row["pandaName"].lower())
               and (not area_id or row.get("areaId") == area_id) and (not area_type or row.get("areaType") == area_type)]
    store = request.app.state.store
    publications = Publications(store)
    published = publications.public_values()
    events = publications.latest_state()
    approved = approved_updates(store)
    if not keyword:
        times = update_times(approved, events)
        matches = sorted([row for row in matches if row["id"] in times],
                         key=lambda row: times[row["id"]], reverse=True
                         ) + [row for row in matches if row["id"] not in times]
    start, total = (page_no - 1) * page_size, len(matches)
    items = []
    for row in matches[start:start + page_size]:
        visible = apply_update(row, approved.get(row["id"]), set(events.get(row["id"], {})))
        visible.update(published.get(row["id"], {}))
        items.append({field: visible.get(field) for field in LIST_FIELDS} | dict(
            age=None, family=None, pedigree=None, guard=0, guardNum=None, shareNum=None, circleNum=None,
        ))
    return response(dict(list=items, total=total, pageNum=page_no, pageSize=page_size,
                         pages=(total + page_size - 1) // page_size))


@router.get("/frontend/panda/pandaDetail")
@router.get("/frontend/panda/pandaDetail/no/token")
def panda_detail(request: Request, pandaId: str = ""):
    entries, *_ = history()
    entry = entries.get(pandaId)
    if entry is None:
        return response(code=404, message="历史快照中没有此条目")
    store = request.app.state.store
    publications = Publications(store)
    visible = apply_update(entry, approved_updates(store).get(pandaId), set(publications.latest_state().get(pandaId, {})))
    visible.update(publications.public_values().get(pandaId, {}))
    return response(visible | dict(
        age=None, guardStatus=False, guardNum=None, shareNum=None, circleNum=None, video="",
    ))


@router.get("/frontend/index/map")
def map_regions(type: str = ""):
    _, regions, unresolved, _ = history()
    return response(regions, unmapped=unresolved) if type == "2" else response([])


@router.get("/frontend/index/bound")
def map_boundary(name: str = ""):
    *_, map_data = history()
    return response(code=404, message="本地仅有全国底图") if name.strip() else response(map_data)


def publisher(request: Request):
    settings = getattr(request.app.state, "settings", None)
    demo_full_experience = bool(
        getattr(settings, "demo_full_experience", False)
        and getattr(settings, "allow_guest_demo", False)
    )
    if request.state.actor.role != "admin" or (not request.state.session and not demo_full_experience):
        raise StoreError(403, "miniprogram_publisher_required")
    return request.state.actor.username


@router.post("/api/v1/miniprogram/publications", status_code=201)
def publish(request: Request, body: PublishInput):
    actor = publisher(request)
    entries, *_ = history()
    return Publications(request.app.state.store).publish(body, entries, actor)


@router.post("/api/v1/miniprogram/publications/{legacy_id}/{field}/rollback", status_code=201)
def rollback(request: Request, legacy_id: Annotated[str, RoutePath(pattern=r"^[1-9]\d*$")], field: PublicField, body: RollbackInput):
    actor = publisher(request)
    return Publications(request.app.state.store).rollback(legacy_id, field, body, actor)
