"""Synthetic source and isolated workbench integration for v1.1 intake."""

from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
from typing import Literal

import httpx
from pydantic import Field

from .intake import Source, prepare, scan
from .models import Input
from .store import StoreError


ROOT = "https://panda-village-fixture.example"
SOURCE = Source(f"{ROOT}/news/", "/news/articles/", "fixture_primary")
ARTICLES = {
    "move": "大熊猫“合成甲”（谱系号900001）于2026年4月3日从测试场馆甲迁至测试场馆乙。",
    "same": "大熊猫“合成乙”（谱系号900002）于2026年4月4日从测试场馆甲迁至测试场馆乙。",
    "conflict-a": "大熊猫“合成丙”（谱系号900003）于2026年4月8日从测试场馆甲迁至测试场馆乙。",
    "conflict-b": "大熊猫“合成丙”（谱系号900003）于2026年4月8日从测试场馆甲迁至测试场馆丙。",
    "identity": "大熊猫“合成甲”（谱系号900002）于2026年4月8日从测试场馆乙迁至测试场馆丙。",
}


def fixture_response(request: httpx.Request) -> httpx.Response:
    headers = {"Content-Type": "text/html; charset=utf-8"}
    if str(request.url) == SOURCE.index:
        links = "".join(f'<a href="/news/articles/{slug}">{slug}</a>' for slug in ARTICLES)
        return httpx.Response(200, text=f"<main>{links}</main>", headers=headers)
    slug = request.url.path.removeprefix(SOURCE.article_prefix)
    if request.url.host != "panda-village-fixture.example" or slug not in ARTICLES:
        return httpx.Response(404)
    return httpx.Response(
        200, headers=headers,
        text=('<meta charset="utf-8"><meta property="article:published_time" content="2026-04-09">'
              f'<article><p>{ARTICLES[slug]}</p></article>'),
    )


class IntakeReview(Input):
    outcome: Literal["deferred", "rejected"]
    rationale: str = Field(min_length=1, max_length=500)


class IntakeDemo:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db, db:
            prepare(db)
            db.executemany("INSERT OR IGNORE INTO entities VALUES (?, ?, ?)", [
                ("demo-01", "合成甲", "900001"), ("demo-02", "合成乙", "900002"), ("demo-03", "合成丙", "900003"),
            ])
            db.executemany("INSERT OR IGNORE INTO versions VALUES (?, 1, ?, ?, NULL, NULL)", [
                ("demo-01", "测试场馆甲", "2026-01-01"), ("demo-02", "测试场馆乙", "2026-04-04"),
                ("demo-03", "测试场馆甲", "2026-01-01"),
            ])

    def connect(self):
        db = sqlite3.connect(self.path, timeout=8)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        return db

    def snapshot(self) -> dict:
        with closing(self.connect()) as db:
            recent = db.execute("SELECT * FROM intake_scans ORDER BY id DESC LIMIT 1").fetchone()
            rows = db.execute("""
                SELECT d.id, d.outcome, d.reason, d.evidence, d.actor, d.policy, p.url, p.published_on,
                       v.version, v.base_version, h.outcome AS human_outcome, h.actor AS human_actor,
                       h.rationale AS human_rationale, h.reviewed_at
                FROM decisions d JOIN documents p ON p.id = d.document_id
                LEFT JOIN versions v ON v.decision_id = d.id
                LEFT JOIN intake_reviews h ON h.decision_id = d.id
                ORDER BY d.id DESC
            """).fetchall()
        latest = dict(recent, **json.loads(recent["result"])) if recent else None
        if latest:
            latest.pop("result")
        return {
            "mode": "test_fixture", "source": SOURCE.index, "latest": latest,
            "decisions": [dict(row, evidence=json.loads(row["evidence"])) for row in rows],
        }

    def scan(self, actor: str) -> dict:
        with httpx.Client(transport=httpx.MockTransport(fixture_response), trust_env=False) as client:
            with closing(self.connect()) as db:
                scan(db, client, [SOURCE], page_limit=len(ARTICLES), actor=actor)
        return self.snapshot()

    def review(self, decision_id: int, data: IntakeReview, actor: str) -> dict:
        rationale = data.rationale.strip()
        if not rationale:
            raise StoreError(422, "intake_rationale_required")
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT outcome FROM decisions WHERE id = ?", (decision_id,)).fetchone()
            if not row or row["outcome"] != "review":
                raise StoreError(404, "intake_review_not_found")
            written = db.execute("""
                INSERT INTO intake_reviews VALUES (?, ?, ?, ?, ?) ON CONFLICT(decision_id) DO NOTHING
            """, (decision_id, actor, data.outcome, rationale, datetime.now(timezone.utc).isoformat()))
            if not written.rowcount:
                raise StoreError(409, "intake_review_has_changed")
        return self.snapshot()
