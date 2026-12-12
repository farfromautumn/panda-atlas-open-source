"""Bounded v1.1 intake for the synthetic relocation workspace."""

from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timezone
from hashlib import sha256
import json
import re
import sqlite3
from urllib.parse import urljoin, urlsplit

import httpx
from bs4 import BeautifulSoup


RELOCATION = re.compile(
    r"大熊猫[“「]([^”」]{1,30})[”」](?:（谱系号[：:]?(\d{1,8})）)?"
    r"于(\d{4})年(\d{1,2})月(\d{1,2})日从([^，。；]{1,60}?)迁至([^，。；]{1,60}?)。?"
)


@dataclass(frozen=True)
class Source:
    index: str
    article_prefix: str
    evidence_level: str

    def article_url(self, href):
        url = urljoin(self.index, href)
        p = urlsplit(url)
        index = urlsplit(self.index)
        if (p.scheme, p.netloc) != (index.scheme, index.netloc) or p.scheme != "https":
            return None
        if p.query or p.username or p.password or not p.path.startswith(self.article_prefix):
            return None
        return p._replace(fragment="").geturl()


@dataclass(frozen=True)
class Fact:
    name: str
    studbook: str | None
    event_date: str
    old_place: str
    new_place: str
    excerpt: str


def fetch(client, url):
    data = bytearray()
    with client.stream("GET", url, follow_redirects=False, timeout=8) as response:
        response.raise_for_status()
        if "text/html" not in response.headers.get("content-type", ""):
            raise ValueError("expected HTML")
        for chunk in response.iter_bytes():
            data.extend(chunk)
            if len(data) > 512_000:
                raise ValueError("page exceeds 512 KB")
    return BeautifulSoup(bytes(data), "html.parser")


def discover(client, source, page_limit):
    page = fetch(client, source.index)
    links = (source.article_url(link["href"]) for link in page.select("main a[href], article a[href]"))
    return list(dict.fromkeys(url for url in links if url))[:page_limit]


def extract(page):
    meta = page.select_one('meta[property="article:published_time"], meta[name="parsely-pub-date"]')
    stamp = page.select_one("article time[datetime]")
    raw_date = (meta.get("content") if meta else stamp.get("datetime") if stamp else None)
    try:
        published = date.fromisoformat(raw_date[:10]).isoformat() if raw_date else None
    except ValueError:
        published = None
    paragraphs = [" ".join(p.stripped_strings) for p in page.select("article p")]
    body = "\n".join(paragraphs)
    facts = []
    for paragraph in paragraphs:
        match = RELOCATION.fullmatch(paragraph)
        if not match:
            continue
        name, studbook, year, month, day, old_place, new_place = match.groups()
        try:
            event_date = date(int(year), int(month), int(day)).isoformat()
        except ValueError:
            continue
        facts.append(Fact(name, studbook, event_date, old_place, new_place, match[0]))
    return published, body, facts


def prepare(db):
    db.execute("PRAGMA foreign_keys = ON")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS entities (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, studbook TEXT
        );
        CREATE TABLE IF NOT EXISTS aliases (
            entity_id TEXT NOT NULL REFERENCES entities(id), alias TEXT NOT NULL,
            PRIMARY KEY (entity_id, alias)
        );
        CREATE TABLE IF NOT EXISTS versions (
            entity_id TEXT NOT NULL REFERENCES entities(id), version INTEGER NOT NULL,
            current_place TEXT NOT NULL, effective_date TEXT NOT NULL, base_version INTEGER,
            decision_id INTEGER, PRIMARY KEY (entity_id, version)
        );
        CREATE TABLE IF NOT EXISTS documents (
            id TEXT PRIMARY KEY, url TEXT NOT NULL, published_on TEXT, retrieved_at TEXT NOT NULL,
            fingerprint TEXT NOT NULL, evidence_level TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS decisions (
            id INTEGER PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id),
            entity_id TEXT REFERENCES entities(id), outcome TEXT NOT NULL, reason TEXT NOT NULL,
            evidence TEXT NOT NULL, actor TEXT NOT NULL DEFAULT 'system',
            policy TEXT NOT NULL DEFAULT 'fixture-relocation-v1'
        );
        CREATE TABLE IF NOT EXISTS intake_scans (
            id INTEGER PRIMARY KEY, completed_at TEXT NOT NULL, actor TEXT NOT NULL,
            result TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS intake_reviews (
            decision_id INTEGER PRIMARY KEY REFERENCES decisions(id),
            actor TEXT NOT NULL, outcome TEXT NOT NULL, rationale TEXT NOT NULL, reviewed_at TEXT NOT NULL
        );
    """)


def matches(db, fact):
    return db.execute("""
        SELECT DISTINCT e.id FROM entities e LEFT JOIN aliases a ON a.entity_id = e.id
        WHERE e.name = ? OR a.alias = ? OR (? IS NOT NULL AND e.studbook = ?)
        ORDER BY e.id
    """, (fact.name, fact.name, fact.studbook, fact.studbook)).fetchall()


def latest(db, entity):
    return db.execute("""
        SELECT version, current_place, effective_date FROM versions
        WHERE entity_id = ? ORDER BY version DESC LIMIT 1
    """, (entity,)).fetchone()


def record(db, event_id, entity, outcome, reason, evidence):
    return db.execute("""
        INSERT INTO decisions(document_id, entity_id, outcome, reason, evidence)
        VALUES (?, ?, ?, ?, ?)
    """, (event_id, entity, outcome, reason, json.dumps(evidence, ensure_ascii=False))).lastrowid


def decide(db, entity, fact, published, level, competing, scan_complete):
    version = latest(db, entity)
    if version is None:
        return "review", "baseline_missing", version
    if len(competing) > 1:
        return "review", "competing_same_date", version
    _, place, effective = version
    if fact.event_date == effective and fact.new_place == place:
        return "unchanged", "same_fact", version
    if fact.event_date <= effective or fact.old_place != place or fact.new_place == place:
        return "review", "date_or_location_conflict", version
    if not scan_complete:
        return "review", "scan_incomplete", version
    if level != "fixture_primary" or published is None or fact.event_date > published:
        return "review", "evidence_or_date_insufficient", version
    return "auto_applied", "verified_forward_relocation", version


def scan(db, client, sources, *, page_limit=3, actor="system"):
    if not 1 <= len(sources) <= 3 or not 1 <= page_limit <= 5:
        raise ValueError("pilot allows 1–3 sources and 1–5 articles per source")
    incoming = []
    errors = []
    for source in sources:
        try:
            urls = discover(client, source, page_limit)
        except (ValueError, httpx.HTTPError) as exc:
            errors.append((source.index, str(exc)))
            continue
        for url in urls:
            try:
                published, body, facts = extract(fetch(client, url))
            except (ValueError, httpx.HTTPError) as exc:
                errors.append((url, str(exc)))
                continue
            fingerprint = sha256(json.dumps([published, body], ensure_ascii=False).encode()).hexdigest()
            event = sha256(f"{url}\n{fingerprint}".encode()).hexdigest()
            incoming.append((source, url, published, fingerprint, event, facts))
    results = []
    with db:
        db.execute("BEGIN IMMEDIATE")
        prepared = []
        competing = defaultdict(set)
        for source, url, published, fingerprint, event, facts in incoming:
            written = db.execute("""
                INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
            """, (event, url, published, datetime.now(timezone.utc).isoformat(), fingerprint, source.evidence_level))
            if not written.rowcount:
                results.append((url, "duplicate_document"))
                continue
            if not facts:
                record(db, event, None, "review", "supported_fact_not_extracted", {})
                results.append((url, "review"))
                continue
            for fact in dict.fromkeys(facts):
                identities = matches(db, fact)
                entity = identities[0][0] if len(identities) == 1 else None
                if entity is not None:
                    consistent = db.execute("""
                        SELECT 1 FROM entities e WHERE e.id = ? AND e.studbook = ? AND
                        (e.name = ? OR EXISTS (
                            SELECT 1 FROM aliases WHERE entity_id = e.id AND alias = ?
                        ))
                    """, (entity, fact.studbook, fact.name, fact.name)).fetchone()
                    if not consistent:
                        entity = None
                if entity is not None:
                    competing[(entity, fact.event_date)].add((fact.old_place, fact.new_place))
                prepared.append((source, url, published, event, fact, entity, identities))
        for source, url, published, event, fact, entity, identities in sorted(prepared, key=lambda row: row[4].event_date):
            baseline = latest(db, entity) if entity else None
            evidence = dict(baseline=baseline[1] if baseline else None, name=fact.name, studbook=fact.studbook, event_date=fact.event_date,
                            old_place=fact.old_place, new_place=fact.new_place, excerpt=fact.excerpt,
                            source_url=url, published_on=published, identities=[row[0] for row in identities])
            if entity is None:
                reason = "ambiguous_identity" if identities else "unknown_entity"
                outcome, version = "review", None
            else:
                outcome, reason, version = decide(db, entity, fact, published, source.evidence_level,
                                                 competing[(entity, fact.event_date)], not errors)
            decision_id = record(db, event, entity, outcome, reason, evidence)
            if outcome == "auto_applied":
                old = version[0]
                db.execute("INSERT INTO versions VALUES (?, ?, ?, ?, ?, ?)",
                           (entity, old + 1, fact.new_place, fact.event_date, old, decision_id))
            results.append((url, outcome))
        db.execute("INSERT INTO intake_scans(completed_at, actor, result) VALUES (?, ?, ?)",
                   (datetime.now(timezone.utc).isoformat(), actor, json.dumps({"results": results, "errors": errors})))
    return results, errors
