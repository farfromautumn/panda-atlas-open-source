"""Contract tests for the public-good plan: origin traceability + moderated co-build loop."""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.auth import Account
from backend.main import Settings, create_app
from backend.public_good import build_public_traceability, trace_wild_lineage
from backend.public_wiki_derive import PublicWikiCatalog, reset_cache

PASSWORD = "public-good-fixture"
ACCOUNTS = {
    "admin": Account(role="admin", password=PASSWORD),
    "reviewer": Account(role="reviewer", password=PASSWORD),
    "viewer": Account(role="viewer", password=PASSWORD),
}

BING_BING = "1949496111446220801"
YAO_MAN = "1944314860548513793"
GUO_GUO = "1848569502640390146"
JIA_JIA = "1857000540643295233"
XIN_XING = "1846466379700621314"
XUE_XUE = "1847930929809575938"
ZHANG_XIANG = "1847957275214467074"
LE_SHENG = "1849468513593348097"
QIAN_QIAN = "8881001"
DUPLICATE_BING_BING = "1950469278058799105"


def record(
    legacy,
    name,
    *,
    studbook="",
    gender="雌性",
    birth_date="",
    birth_place="",
    location="",
    summary="",
    base_summary="",
    father=None,
    mother=None,
    father_name=None,
    mother_name=None,
):
    data = {
        "id": f"id-{legacy}",
        "legacy_panda_id": legacy,
        "name": name,
        "aliases": [],
        "studbook_id": studbook,
        "gender": gender,
        "birth_date": birth_date,
        "birth_place": birth_place,
        "current_location": location,
        "summary": summary,
        "base_summary": base_summary,
        "grow_history": "",
        "die_time": "",
        "events": [],
        "location_history": [],
        "updated_at": "2026-01-01T00:00:00+00:00",
    }
    if father:
        data["father_legacy_id"] = father
        data["father_name"] = father_name
    if mother:
        data["mother_legacy_id"] = mother
        data["mother_name"] = mother_name
    return data


RECORDS = [
    record(
        BING_BING, "冰冰", studbook="976", birth_date="2008-07-24",
        location="成都大熊猫繁育研究基地",
        mother=YAO_MAN, mother_name="姚蔓",
        summary="母亲是姚蔓。2008年7月24日出生于成都大熊猫繁育研究基地。",
    ),
    record(
        YAO_MAN, "姚蔓", studbook="759", location="成都大熊猫繁育研究基地",
        mother=GUO_GUO, mother_name="帼帼",
    ),
    record(
        GUO_GUO, "帼帼", studbook="439", location="成都大熊猫繁育研究基地",
        mother=JIA_JIA, mother_name="佳佳", father=XIN_XING, father_name="新兴",
    ),
    record(
        JIA_JIA, "佳佳", studbook="230", location="卧龙",
        summary="1980年9月在四川广元青川唐家河野外被救助，随后送往卧龙。",
    ),
    record(XIN_XING, "新兴", studbook="329", location="卧龙", summary="野生宝兴来源。"),
    record(
        XUE_XUE, "雪雪", studbook="444", birth_date="1988-07-19",
        birth_place="四川宝兴野外", location="陕西秦岭大熊猫研究中心",
        base_summary="1988年出生于四川宝兴野外。",
        summary="经卧龙救护后，2002年迁往陕西秦岭大熊猫研究中心参与繁育。",
    ),
    record(
        "8444001", "珠珠", studbook="801", location="陕西秦岭大熊猫研究中心",
        mother=XUE_XUE, mother_name="雪雪",
    ),
    record(
        ZHANG_XIANG, "张想", studbook="826", birth_place="卧龙核桃坪野化培训基地",
        location="四川石棉栗子坪自然保护区",
        father="8505001", father_name="张卡", mother="8602301", mother_name="白杨",
        summary="张想由张卡与白杨繁育，在卧龙接受野化培训，2013年11月6日放归四川石棉栗子坪自然保护区。",
    ),
    record("8505001", "张卡", studbook="505"),
    record("8602301", "白杨", studbook="623"),
    record(
        LE_SHENG, "乐生", studbook="512", location="四川省雅安市宝兴县邓池沟村",
        summary="乐生记录于四川省·雅安市·宝兴县·邓池沟村，这里是大熊猫科学发现地。",
    ),
    record(
        QIAN_QIAN, "倩倩", studbook="881", birth_place="成都大熊猫繁育研究基地",
        summary="人工繁育个体，经野化培训后放归。",
    ),
    record(DUPLICATE_BING_BING, "冰冰", studbook="976"),
    record("8901001", "自环", studbook="900", mother="8901001", mother_name="自环"),
    record("8902001", "环甲", studbook="901", mother="8902002", mother_name="环乙"),
    record("8902002", "环乙", studbook="902", mother="8902001", mother_name="环甲"),
    record("8603001", "友好社区", studbook="903", location="北京市东城区友好社区"),
]

ENRICHMENT = {
    "schema_version": "public-good-test-v1",
    "items": {
        BING_BING: {"is_wild": False, "ancestral_place": "四川省 · 成都市", "area_type": "1"},
        YAO_MAN: {"is_wild": False},
        GUO_GUO: {"is_wild": False},
        JIA_JIA: {"is_wild": True},
        XIN_XING: {"is_wild": True},
        XUE_XUE: {"is_wild": True},
        ZHANG_XIANG: {"is_wild": False},
        LE_SHENG: {
            "is_wild": False,
            "ancestral_place": "四川省 · 雅安市 · 宝兴县",
            "region_hierarchy": {
                "province": "四川省", "city": "雅安市", "county": "宝兴县", "village": "邓池沟村",
            },
        },
        QIAN_QIAN: {"is_wild": True},
        "8603001": {"is_wild": False, "ancestral_place": "北京市东城区友好社区"},
    },
}


@pytest.fixture()
def good(tmp_path, monkeypatch):
    snapshot = tmp_path / "public-good-snapshot"
    snapshot.mkdir(parents=True)
    (snapshot / "public_enrichment.json").write_text(
        json.dumps(ENRICHMENT, ensure_ascii=False), "utf-8"
    )
    monkeypatch.setenv("PANDA_MINIPROGRAM_SNAPSHOT_DIR", str(snapshot))
    monkeypatch.delenv("PANDA_PUBLIC_MEDIA_DIR", raising=False)
    monkeypatch.delenv("PANDA_PUBLIC_VIDEO_DIR", raising=False)
    reset_cache()

    db_path = tmp_path / "public-good.sqlite3"
    app = create_app(Settings(
        path=db_path,
        accounts=ACCOUNTS,
        allow_guest_demo=False,
        seed_demo=False,
        demo_open_readonly=True,
    ))
    with TestClient(app, base_url="http://localhost") as client:
        with app.state.store.connect(write=True) as db:
            for item in RECORDS:
                db.execute(
                    "INSERT INTO research_pandas VALUES (?, ?, ?)",
                    (item["id"], item["studbook_id"], json.dumps(item, ensure_ascii=False)),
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


def case_by_key(payload, key):
    return next(item for item in payload["showcases"] if item["key"] == key)


def node_ids(case, index=0):
    return [node["legacy_panda_id"] for node in case["lineage_paths"][index]["nodes"]]


def test_traceability_metrics_are_derived_from_catalog(good):
    client, _app = good
    response = client.get("/api/v1/public/traceability")
    assert response.status_code == 200
    data = response.json()
    metrics = data["metrics"]

    assert metrics["total_pandas"] == len(RECORDS)
    # 佳佳 / 新兴 / 雪雪 / 倩倩 are flagged wild in enrichment.
    assert metrics["wild_flagged_count"] == 4
    # 倩倩 is flagged wild but born in a breeding base -> captive-born release.
    assert metrics["wild_flagged_captive_born_count"] == 1
    # 冰冰 -> 姚蔓 -> 帼帼 reach wild ancestors; 珠珠 inherits 雪雪.
    assert metrics["captive_with_wild_ancestor_count"] == 4
    assert metrics["true_panda_village_count"] == 1
    assert metrics["institution_neighborhood_count"] == 1
    assert metrics["verified_origin_count"] < metrics["total_pandas"]
    assert metrics["unverified_origin_count"] == metrics["total_pandas"] - metrics["verified_origin_count"]
    assert data["showcase_notes"] == []
    assert [category["key"] for category in data["place_categories"]] == [
        "ancestral_place", "birth_place", "wild_rescue_or_origin",
        "reintroduction_target", "ancestral_wild_root",
    ]
    assert "倩倩" in data["captive_born_wild_examples"]


def test_matriline_showcase_walks_parents_with_cycle_safety(good):
    client, _app = good
    data = client.get("/api/v1/public/traceability").json()
    case = case_by_key(data, "matriline")

    paths = {tuple(node_ids(case, index)) for index in range(len(case["lineage_paths"]))}
    assert (BING_BING, YAO_MAN, GUO_GUO, JIA_JIA) in paths
    assert (BING_BING, YAO_MAN, GUO_GUO, XIN_XING) in paths

    for path in case["lineage_paths"]:
        ids = [node["legacy_panda_id"] for node in path["nodes"]]
        assert len(ids) == len(set(ids)), "lineage path must not repeat a node"
        assert path["wild_root"]["is_wild"] is True

    root_field = next(field for field in case["place_fields"] if field["key"] == "ancestral_wild_root")
    assert "佳佳" in root_field["value"] and "新兴" in root_field["value"]
    assert any("唐家河" in item["excerpt"] for item in case["evidence"])
    assert "同名" in case["note"]
    assert case["subject"]["legacy_panda_id"] == BING_BING


def test_rescue_and_release_showcases_keep_place_semantics_apart(good):
    client, _app = good
    data = client.get("/api/v1/public/traceability").json()

    snow = case_by_key(data, "rescue_migration")
    assert snow["subject"]["name"] == "雪雪"
    assert any(child["name"] == "珠珠" for child in snow["children"])
    excerpts = " ".join(item["excerpt"] for item in snow["evidence"])
    assert "宝兴" in excerpts and "秦岭" in excerpts
    birth = next(field for field in snow["place_fields"] if field["key"] == "birth_place")
    release = next(field for field in snow["place_fields"] if field["key"] == "reintroduction_target")
    assert birth["value"] == "四川宝兴野外"
    assert release["value"] is None, "birth place must never be reused as a release target"

    release_case = case_by_key(data, "release_training")
    assert release_case["subject"]["name"] == "张想"
    assert {parent["name"] for parent in release_case["parents"]} >= {"张卡", "白杨"}
    target = next(field for field in release_case["place_fields"] if field["key"] == "reintroduction_target")
    assert "栗子坪" in target["value"]
    origin = next(field for field in release_case["place_fields"] if field["key"] == "wild_rescue_or_origin")
    assert origin["value"] is None, "captive-born release must not borrow a wild origin sentence"
    assert any("放归" in item["excerpt"] for item in release_case["evidence"])


def test_village_showcase_separates_village_from_institution_neighborhood(good):
    client, _app = good
    data = client.get("/api/v1/public/traceability").json()

    village = case_by_key(data, "village_archive")
    assert village["subject"]["name"] == "乐生"
    assert any("邓池沟" in item["excerpt"] for item in village["evidence"])
    ancestral = next(field for field in village["place_fields"] if field["key"] == "ancestral_place")
    assert "宝兴县" in ancestral["value"]
    village_field = next(field for field in village["place_fields"] if field["key"] == "village_or_habitat")
    assert "邓池沟" in village_field["value"]
    # 北京市东城区友好社区 is an institution neighbourhood, never a panda village.
    assert data["metrics"]["true_panda_village_count"] == 1
    assert data["metrics"]["institution_neighborhood_count"] == 1


def test_county_aggregation_uses_only_recorded_place_strings():
    catalog = PublicWikiCatalog([
        record("8801", "县籍", studbook="8801", location="四川省汶川县卧龙",
               birth_place="宝兴县"),
        record("8802", "市籍", studbook="8802", location="四川省 · 都江堰市"),
        record("8803", "自治州籍", studbook="8803", location="四川省阿坝藏族羌族自治州"),
        record("8804", "跨省", studbook="8804", location="广东省 · 广州市",
               birth_place="四川省成都市"),
    ], None)
    data = build_public_traceability(catalog)
    counties = {item["name"]: item for item in data["counties"]}
    assert "汶川县" in counties
    assert "宝兴县" in counties
    assert "都江堰市" in counties
    assert "阿坝州" in counties
    assert "广州市" in counties
    assert counties["广州市"]["province"] == "广东省"
    assert "卧龙" in counties
    assert counties["汶川县"]["province"] == "四川省"
    assert counties["汶川县"]["panda_count"] >= 1
    assert counties["汶川县"]["sample_pandas"][0]["name"] == "县籍"
    assert all(set(item) == {"name", "province", "panda_count", "wild_or_village_count",
                             "sample_pandas"} for item in data["counties"])
    assert all(set(sample) == {"legacy_panda_id", "name", "studbook_id", "photo_url"}
               for item in data["counties"] for sample in item["sample_pandas"])
    order = [(item["panda_count"], item["name"]) for item in data["counties"]]
    assert order == sorted(order, key=lambda row: (-row[0], row[1]))


def test_lineage_walk_ignores_self_edges_and_cycles():
    catalog = PublicWikiCatalog([dict(item) for item in RECORDS], None)
    # Simulate the rare self-edge found in the real 904-row database.
    catalog.parents_of["8901001"].append({
        "subject": "8901001", "other": "8901001", "relation": "parent",
        "role": "母亲", "source_type": "structured_record", "evidence_excerpt": "自环",
    })
    assert trace_wild_lineage(catalog, "8901001") == []
    # 环甲 -> 环乙 -> 环甲 must terminate instead of looping.
    assert trace_wild_lineage(catalog, "8902001") == []
    assert build_public_traceability(catalog)["metrics"]["total_pandas"] == len(RECORDS)


def test_public_contribution_submission_and_moderation_loop(good):
    client, _app = good

    initial = client.get("/api/v1/public/contributions").json()
    assert initial["stats"]["total"] == 0
    assert initial["items"] == []

    payload = {
        "kind": "supplement",
        "panda_id": BING_BING,
        "panda_name": "冰冰",
        "title": "  补充   2009 年迁移记录  ",
        "content": " 据机构 2009 年简报，冰冰迁至都江堰基地，附来源页码。 ",
        "source_clue": "机构 2009 年度简报第 12 页",
        "contributor_name": "志愿者甲",
        "region_tag": "四川 · 成都",
    }
    created = client.post("/api/v1/public/contributions", json=payload)
    assert created.status_code == 201, created.text
    item = created.json()
    assert item["status"] == "pending"
    assert item["kind_label"] == "资料补充"
    assert item["title"] == "补充 2009 年迁移记录"
    assert len(item["id"]) == 32

    queued = client.get("/api/v1/public/contributions").json()
    assert queued["stats"] == {"pending": 1, "approved": 0, "total": 1}
    assert queued["items"] == [], "pending submissions must stay private"

    # Anonymous visitors are demo viewers here, and viewers cannot moderate.
    assert client.get("/api/v1/admin/contributions").status_code == 403
    assert client.post(
        f"/api/v1/admin/contributions/{item['id']}/review", json={"decision": "approve"}
    ).status_code == 403
    assert client.get(
        "/api/v1/admin/contributions", headers=login(client, "viewer")
    ).status_code == 403

    admin_headers = login(client, "admin")
    listing = client.get("/api/v1/admin/contributions", headers=admin_headers)
    assert listing.status_code == 200
    assert listing.json()["stats"]["pending"] == 1
    assert listing.json()["items"][0]["id"] == item["id"]

    approved = client.post(
        f"/api/v1/admin/contributions/{item['id']}/review",
        headers=admin_headers,
        json={"decision": "approve", "review_note": "来源清晰，可以公开"},
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "approved"
    assert approved.json()["reviewer"] == "admin"
    assert approved.json()["reviewed_at"]
    assert approved.json()["review_note"] == "来源清晰，可以公开"

    public_wall = client.get("/api/v1/public/contributions").json()
    assert public_wall["stats"]["approved"] == 1
    assert [entry["id"] for entry in public_wall["items"]] == [item["id"]]

    # A second submission is rejected by a reviewer and never becomes public.
    second = client.post("/api/v1/public/contributions", json={
        "kind": "village_clue", "title": "疑似村落线索", "content": "无来源口述，待核。",
    })
    assert second.status_code == 201
    second_id = second.json()["id"]
    reviewer_headers = login(client, "reviewer")
    rejected = client.post(
        f"/api/v1/admin/contributions/{second_id}/review",
        headers=reviewer_headers,
        json={"decision": "reject", "review_note": "缺少可核验来源"},
    )
    assert rejected.status_code == 200
    assert rejected.json()["status"] == "rejected"
    assert rejected.json()["kind_label"] == "栖息地与村落线索"

    wall_after = client.get("/api/v1/public/contributions").json()
    assert [entry["id"] for entry in wall_after["items"]] == [item["id"]]
    assert wall_after["stats"] == {"pending": 0, "approved": 1, "total": 2}

    assert client.get(
        "/api/v1/admin/contributions", headers=admin_headers, params={"status": "rejected"}
    ).json()["items"][0]["id"] == second_id
    assert client.post(
        "/api/v1/admin/contributions/does-not-exist/review",
        headers=admin_headers, json={"decision": "approve"},
    ).status_code == 404


def test_public_contribution_validation(good):
    client, _app = good
    assert client.post("/api/v1/public/contributions", json={
        "kind": "supplement", "title": "", "content": "有内容",
    }).status_code == 422
    assert client.post("/api/v1/public/contributions", json={
        "kind": "supplement", "title": "标题", "content": "   ",
    }).status_code == 422
    assert client.post("/api/v1/public/contributions", json={
        "kind": "supplement", "title": "标题", "content": "x" * 2001,
    }).status_code == 422
    assert client.post("/api/v1/public/contributions", json={
        "kind": "unknown_kind", "title": "标题", "content": "内容",
    }).status_code == 422
    assert client.post("/api/v1/public/contributions", json={
        "kind": "supplement", "title": "标题", "content": "内容", "panda_id": "bad id",
    }).status_code == 422
    assert client.get("/api/v1/public/contributions").json()["stats"]["total"] == 0


def test_mirror_read_only_blocks_public_submission(tmp_path, monkeypatch):
    monkeypatch.setenv("PANDA_MINIPROGRAM_SNAPSHOT_DIR", str(tmp_path))
    reset_cache()
    app = create_app(Settings(
        path=tmp_path / "mirror-public-good.sqlite3",
        accounts=ACCOUNTS,
        allow_guest_demo=False,
        seed_demo=False,
        mirror_read_only=True,
    ))
    try:
        with TestClient(app, base_url="http://localhost") as client:
            response = client.post("/api/v1/public/contributions", json={
                "kind": "correction", "title": "标题", "content": "内容",
            })
            assert response.status_code == 403
            assert response.json()["detail"] == "mirror_read_only"
    finally:
        reset_cache()


def test_contribution_table_self_initializes_on_fresh_database(good):
    client, app = good
    path = Path(app.state.store.path)
    assert path.is_file()
    # Startup created the table without requiring a manual migration.
    with app.state.store.connect() as db:
        row = db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='public_contributions'"
        ).fetchone()
        assert row is not None
    assert client.get("/api/v1/public/traceability").status_code == 200
