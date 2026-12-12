"""详情页互动持久化契约测试：评论、点赞、置顶、影像上传与审核。"""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.auth import Account
from backend.main import Settings, create_app
from backend.public_wiki_derive import reset_cache

PASSWORD = "interaction-fixture"
ACCOUNTS = {
    "admin": Account(role="admin", password=PASSWORD),
    "reviewer": Account(role="reviewer", password=PASSWORD),
    "viewer": Account(role="viewer", password=PASSWORD),
}
PANDA = "9001"

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + b"\x00" * 32
JPEG_BYTES = b"\xff\xd8\xff\xe0" + b"\x00" * 32 + b"\xff\xd9"
MP4_BYTES = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 32
WEBM_BYTES = b"\x1a\x45\xdf\xa3" + b"\x00" * 32


def panda_record(legacy=PANDA, name="和花"):
    return {
        "id": f"id-{legacy}",
        "legacy_panda_id": legacy,
        "name": name,
        "aliases": [],
        "studbook_id": "1234",
        "gender": "雌性",
        "birth_date": "2020-07-04",
        "birth_place": "成都大熊猫繁育研究基地",
        "current_location": "成都大熊猫繁育研究基地",
        "summary": "2020年7月4日出生于成都。",
        "base_summary": "",
        "grow_history": "",
        "die_time": "",
        "events": [],
        "location_history": [],
        "updated_at": "2026-01-01T00:00:00+00:00",
    }


@pytest.fixture()
def interactions(tmp_path, monkeypatch):
    monkeypatch.setenv("PANDA_MINIPROGRAM_SNAPSHOT_DIR", str(tmp_path / "snapshot"))
    monkeypatch.delenv("PANDA_PUBLIC_MEDIA_DIR", raising=False)
    reset_cache()
    app = create_app(Settings(
        path=tmp_path / "interactions.sqlite3",
        accounts=ACCOUNTS,
        allow_guest_demo=False,
        seed_demo=False,
        demo_open_readonly=True,
    ))
    with TestClient(app, base_url="http://localhost") as client:
        record = panda_record()
        with app.state.store.connect(write=True) as db:
            db.execute(
                "INSERT INTO research_pandas VALUES (?, ?, ?)",
                (record["id"], record["studbook_id"], json.dumps(record, ensure_ascii=False)),
            )
        reset_cache()
        yield client, app
    reset_cache()


def login(client, role):
    response = client.post("/api/v1/auth/login", json={
        "role": role, "username": role, "password": PASSWORD,
    })
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def post_comment(client, *, body="第一次见到和花，太可爱了。", author="游客甲", tag="#现场打卡"):
    response = client.post(
        f"/api/v1/public/pandas/{PANDA}/comments",
        json={"author": author, "body": body, "tag": tag},
    )
    assert response.status_code == 201, response.text
    return response.json()


def feed(client, include_ids=None):
    params = {"include_ids": include_ids} if include_ids else None
    response = client.get(f"/api/v1/public/pandas/{PANDA}/interactions", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def upload(client, *, kind="photo", name="cute.png", data=PNG_BYTES, title="和花吃竹子"):
    response = client.post(
        f"/api/v1/public/pandas/{PANDA}/media",
        data={"kind": kind, "title": title, "caption": "拍摄于成都基地", "author": "游客乙",
              "shot_date": "2026-12"},
        files={"file": (name, data, "application/octet-stream")},
    )
    return response


def test_comment_create_list_like_and_owner_delete(interactions):
    client, _app = interactions
    assert feed(client)["comments"] == []

    created = post_comment(client)
    assert len(created["id"]) == 32
    assert created["status"] == "published"
    assert created["status_label"] == "社区留言"
    assert created["pinned"] is False
    assert created["likes"] == 0
    assert created["owner_token"], "creation must return a one-time owner token"

    listed = feed(client)["comments"]
    assert [item["id"] for item in listed] == [created["id"]]
    assert "owner_token" not in listed[0], "owner token must never be exposed on reads"

    liked = client.post(f"/api/v1/public/comments/{created['id']}/like")
    assert liked.status_code == 200
    assert liked.json()["likes"] == 1
    unliked = client.post(
        f"/api/v1/public/comments/{created['id']}/like", json={"liked": False},
    )
    assert unliked.status_code == 200
    assert unliked.json()["likes"] == 0
    assert client.post("/api/v1/public/comments/does-not-exist/like").status_code == 404

    # 没有令牌或令牌错误时不能删除别人的留言。
    assert client.delete(f"/api/v1/public/comments/{created['id']}").status_code == 403
    assert client.delete(
        f"/api/v1/public/comments/{created['id']}", headers={"X-Owner-Token": "forged"},
    ).status_code == 403

    removed = client.delete(
        f"/api/v1/public/comments/{created['id']}",
        headers={"X-Owner-Token": created["owner_token"]},
    )
    assert removed.status_code == 200
    assert feed(client)["comments"] == []
    assert client.delete(
        f"/api/v1/public/comments/{created['id']}",
        headers={"X-Owner-Token": created["owner_token"]},
    ).status_code == 404


def test_comment_validation_and_ordering(interactions):
    client, _app = interactions
    assert client.post(
        f"/api/v1/public/pandas/{PANDA}/comments", json={"body": "   "},
    ).status_code == 422
    assert client.post(
        f"/api/v1/public/pandas/{PANDA}/comments", json={"body": "x" * 301},
    ).status_code == 422
    assert client.post(
        "/api/v1/public/pandas/bad%20id/comments", json={"body": "正常内容"},
    ).status_code == 400
    assert client.post(
        f"/api/v1/public/pandas/{PANDA}/comments",
        json={"body": "内容", "unexpected": 1},
    ).status_code == 422

    first = post_comment(client, body="第一条留言")
    second = post_comment(client, body="第二条留言")
    ordering = [item["id"] for item in feed(client)["comments"]]
    assert ordering == [second["id"], first["id"]], "newest comment first by default"

    token = second["owner_token"]
    pinned = client.post(
        f"/api/v1/public/comments/{second['id']}/pin",
        headers={"X-Owner-Token": token},
    )
    assert pinned.status_code == 200
    assert pinned.json()["pinned"] is True
    ordering = [item["id"] for item in feed(client)["comments"]]
    assert ordering == [second["id"], first["id"]]


def test_anonymous_cannot_pin_or_moderate_and_admin_can(interactions):
    client, _app = interactions
    created = post_comment(client)

    anonymous_pin = client.post(f"/api/v1/public/comments/{created['id']}/pin")
    assert anonymous_pin.status_code == 403
    assert anonymous_pin.json()["detail"] == "comment_pin_forbidden"

    assert client.get("/api/v1/admin/interactions").status_code == 403
    assert client.post(
        f"/api/v1/admin/interactions/comments/{created['id']}/moderate",
        json={"decision": "hide"},
    ).status_code == 403
    assert client.get(
        "/api/v1/admin/interactions", headers=login(client, "viewer"),
    ).status_code == 403

    admin_headers = login(client, "admin")
    queue = client.get("/api/v1/admin/interactions", headers=admin_headers)
    assert queue.status_code == 200, queue.text
    payload = queue.json()
    assert payload["stats"]["comments"] == 1
    assert payload["comments"][0]["id"] == created["id"]
    assert payload["media"] == []

    pinned = client.post(
        f"/api/v1/admin/interactions/comments/{created['id']}/moderate",
        headers=admin_headers, json={"decision": "pin"},
    )
    assert pinned.status_code == 200
    assert pinned.json()["pinned"] is True

    hidden = client.post(
        f"/api/v1/admin/interactions/comments/{created['id']}/moderate",
        headers=admin_headers, json={"decision": "hide"},
    )
    assert hidden.status_code == 200
    assert hidden.json()["status"] == "hidden"
    assert feed(client)["comments"] == []

    restored = client.post(
        f"/api/v1/admin/interactions/comments/{created['id']}/moderate",
        headers=admin_headers, json={"decision": "approve"},
    )
    assert restored.json()["status"] == "published"
    assert len(feed(client)["comments"]) == 1

    assert client.post(
        "/api/v1/admin/interactions/comments/does-not-exist/moderate",
        headers=admin_headers, json={"decision": "hide"},
    ).status_code == 404
    assert client.post(
        f"/api/v1/admin/interactions/comments/{created['id']}/moderate",
        headers=admin_headers, json={"decision": "explode"},
    ).status_code == 422

    # 管理员可以删除任何留言。
    assert client.delete(
        f"/api/v1/public/comments/{created['id']}", headers=admin_headers,
    ).status_code == 200


def test_photo_upload_persists_file_and_serves_publicly(interactions):
    client, app = interactions
    response = upload(client)
    assert response.status_code == 201, response.text
    media = response.json()
    assert media["kind"] == "photo"
    assert media["status"] == "pending"
    assert media["status_label"] == "待机构审核"
    assert media["mine"] is True
    assert media["owner_token"]
    assert media["url"].startswith("/api/v1/public/uploads/")
    assert media["url"].endswith(".png")

    filename = media["url"].rsplit("/", 1)[-1]
    assert len(filename.split(".")[0]) == 32
    disk = Path(app.state.store.path).with_name(
        Path(app.state.store.path).name + ".interaction-media"
    ) / filename
    assert disk.is_file() and disk.read_bytes() == PNG_BYTES

    served = client.get(media["url"])
    assert served.status_code == 200
    assert served.headers["content-type"] == "image/png"
    assert served.content == PNG_BYTES

    # 未审核的投稿默认不出现在其他访客的列表里。
    assert feed(client)["media"] == []
    # 上传者带上自己的 id 时可以看到待审状态。
    mine = feed(client, include_ids=media["id"])
    assert [item["id"] for item in mine["media"]] == [media["id"]]
    assert mine["media"][0]["status"] == "pending"

    liked = client.post(f"/api/v1/public/media/{media['id']}/like")
    assert liked.status_code == 200
    assert liked.json()["likes"] == 1
    assert client.post("/api/v1/public/media/missing/like").status_code == 404


def test_admin_media_review_controls_public_visibility(interactions):
    client, _app = interactions
    admin_headers = login(client, "admin")
    reviewer_headers = login(client, "reviewer")

    approved_item = upload(client, title="将会通过").json()
    rejected_item = upload(client, title="将会退回", data=JPEG_BYTES, name="other.jpg").json()

    assert client.post(
        f"/api/v1/admin/interactions/media/{approved_item['id']}/review",
        json={"decision": "approve"},
    ).status_code == 403

    approved = client.post(
        f"/api/v1/admin/interactions/media/{approved_item['id']}/review",
        headers=admin_headers, json={"decision": "approve", "review_note": "来源清晰"},
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "approved"
    assert approved.json()["status_label"] == "游客共创已审核"
    assert approved.json()["reviewer"] == "admin"
    assert approved.json()["review_note"] == "来源清晰"
    assert approved.json()["reviewed_at"]

    rejected = client.post(
        f"/api/v1/admin/interactions/media/{rejected_item['id']}/review",
        headers=reviewer_headers, json={"decision": "reject", "review_note": "非本个体影像"},
    )
    assert rejected.status_code == 200
    assert rejected.json()["status"] == "rejected"

    public_media = feed(client)["media"]
    assert [item["id"] for item in public_media] == [approved_item["id"]]
    assert public_media[0]["status"] == "approved"

    # 上传者能带出自己的退回记录与审核备注。
    mine = {item["id"]: item for item in feed(client, include_ids=rejected_item["id"])["media"]}
    assert mine[rejected_item["id"]]["status"] == "rejected"
    assert mine[rejected_item["id"]]["review_note"] == "非本个体影像"

    queue = client.get("/api/v1/admin/interactions", headers=admin_headers).json()
    assert queue["stats"]["approved_media"] == 1
    assert queue["stats"]["rejected_media"] == 1
    pending_queue = client.get(
        "/api/v1/admin/interactions", headers=admin_headers, params={"status": "pending"},
    ).json()
    assert pending_queue["media"] == []
    assert client.post(
        "/api/v1/admin/interactions/media/missing/review",
        headers=admin_headers, json={"decision": "approve"},
    ).status_code == 404


def test_media_owner_withdraw_and_admin_delete(interactions):
    client, app = interactions
    admin_headers = login(client, "admin")
    mine = upload(client).json()
    filename = mine["url"].rsplit("/", 1)[-1]
    directory = Path(app.state.store.path).with_name(
        Path(app.state.store.path).name + ".interaction-media"
    )

    assert client.delete(f"/api/v1/public/media/{mine['id']}").status_code == 403
    assert client.delete(
        f"/api/v1/public/media/{mine['id']}", headers={"X-Owner-Token": "forged"},
    ).status_code == 403

    removed = client.delete(
        f"/api/v1/public/media/{mine['id']}",
        headers={"X-Owner-Token": mine["owner_token"]},
    )
    assert removed.status_code == 200
    assert not (directory / filename).exists()
    assert client.get(mine["url"]).status_code == 404
    assert feed(client, include_ids=mine["id"])["media"] == []

    second = upload(client, title="管理员可删").json()
    assert client.delete(
        f"/api/v1/public/media/{second['id']}", headers=admin_headers,
    ).status_code == 200
    assert client.delete(
        f"/api/v1/public/media/{second['id']}", headers=admin_headers,
    ).status_code == 404


def test_video_upload_and_magic_byte_rejection(interactions):
    client, _app = interactions
    video = upload(client, kind="video", name="clip.mp4", data=MP4_BYTES, title="和花爬树")
    assert video.status_code == 201, video.text
    item = video.json()
    assert item["kind"] == "video"
    assert item["status"] == "pending"
    assert item["url"].endswith(".mp4")
    served = client.get(item["url"])
    assert served.status_code == 200
    assert served.headers["content-type"] == "video/mp4"

    webm = upload(client, kind="video", name="clip.webm", data=WEBM_BYTES)
    assert webm.status_code == 201, webm.text

    # 扩展名合法但内容不是图片：魔数校验拒绝。
    fake = upload(client, kind="photo", name="fake.png", data=b"<html>not an image</html>")
    assert fake.status_code == 400
    assert fake.json()["detail"] == "unsupported_media_type"

    # 扩展名不在白名单。
    assert upload(client, kind="photo", name="evil.gif", data=PNG_BYTES).status_code == 400
    assert upload(client, kind="video", name="evil.avi", data=MP4_BYTES).status_code == 400
    # 类型与扩展名错配（png 魔数却声明 mp4）。
    assert upload(client, kind="video", name="mismatch.mp4", data=PNG_BYTES).status_code == 400
    assert upload(client, kind="photo", name="mismatch.png", data=MP4_BYTES).status_code == 400
    # 非法 kind。
    assert upload(client, kind="audio", name="a.mp4", data=MP4_BYTES).status_code == 400
    # 空文件。
    assert upload(client, kind="photo", name="empty.png", data=b"").status_code == 400

    # 超限：照片上限 8MB，视频上限 30MB。
    oversize_photo = PNG_BYTES + b"\x00" * (8 * 1024 * 1024)
    assert upload(client, kind="photo", name="big.png", data=oversize_photo).status_code == 413
    oversize_video = MP4_BYTES + b"\x00" * (30 * 1024 * 1024)
    assert upload(
        client, kind="video", name="big.mp4", data=oversize_video,
    ).status_code == 413


def test_public_upload_route_rejects_traversal_and_unknown_names(interactions):
    client, _app = interactions
    assert client.get("/api/v1/public/uploads/..%2Finteractions.sqlite3").status_code == 404
    assert client.get("/api/v1/public/uploads/not-a-hash.png").status_code == 404
    assert client.get("/api/v1/public/uploads/" + "a" * 32 + ".gif").status_code == 404
    assert client.get("/api/v1/public/uploads/" + "A" * 32 + ".png").status_code == 404
    assert client.get("/api/v1/public/uploads/" + "a" * 32 + ".png").status_code == 404


def test_interaction_tables_self_initialize(interactions):
    client, app = interactions
    with app.state.store.connect() as db:
        names = {
            row["name"] for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
    assert {"public_comments", "public_media_uploads"} <= names
    assert client.get(f"/api/v1/public/pandas/{PANDA}/interactions").status_code == 200


def test_mirror_read_only_blocks_public_writes(tmp_path, monkeypatch):
    monkeypatch.setenv("PANDA_MINIPROGRAM_SNAPSHOT_DIR", str(tmp_path / "snapshot"))
    reset_cache()
    app = create_app(Settings(
        path=tmp_path / "mirror-interactions.sqlite3",
        accounts=ACCOUNTS,
        allow_guest_demo=False,
        seed_demo=False,
        mirror_read_only=True,
    ))
    try:
        with TestClient(app, base_url="http://localhost") as client:
            comment = client.post(
                f"/api/v1/public/pandas/{PANDA}/comments", json={"body": "镜像站只读"},
            )
            assert comment.status_code == 403
            assert comment.json()["detail"] == "mirror_read_only"

            media = upload(client)
            assert media.status_code == 403
            assert media.json()["detail"] == "mirror_read_only"

            assert client.delete("/api/v1/public/comments/anything").status_code == 403
            assert client.post("/api/v1/public/media/anything/like").status_code == 403
    finally:
        reset_cache()
