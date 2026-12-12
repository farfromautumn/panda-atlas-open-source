"""Cloud mirror mode: token-protected, atomic snapshot import.

The cloud instance is a read-only mirror of the operator's local workbench.
``PANDA_MIRROR_READ_ONLY=true`` rejects every state-changing ``/api/v1`` request
in ``backend.main``; the only write path that remains is this module's
``POST /api/v1/mirror/import``, which merges an allowlisted set of research
tables from a SQLite snapshot and never touches cloud-owned tables such as
``ai_settings`` or ``revoked_tokens``.
"""

import gzip
import hmac
import sqlite3
import threading
import time
import zlib
from contextlib import suppress
from datetime import UTC, datetime
from logging import getLogger
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import UploadFile

from .backup_sqlite import backup
from .store import StoreError

LOG = getLogger(__name__)

# Merge order keeps referenced rows (runs) ahead of referencing rows (pages,
# facts, queue items); the cloud schema never enables foreign keys on this
# connection, so the order is for readability and stable output only.
MIRROR_TABLES = (
    "research_runs",
    "research_pages",
    "research_facts",
    "research_conflicts",
    "research_fact_fingerprints",
    "research_page_cache",
    "research_pandas",
    "research_panda_versions",
    "research_metadata",
    "publish_queue",
    "candidate_sites",
    "watched_sites",
    "crawl_watermarks",
)
BACKUP_SUFFIX = ".mirror-backup.sqlite3"
MAX_COMPRESSED_BYTES = 40 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024
RATE_LIMIT_REQUESTS = 10
RATE_LIMIT_WINDOW_SECONDS = 60.0
SQLITE_MAGIC = b"SQLite format 3\x00"
CHUNK_SIZE = 1024 * 1024
# Cloud-owned tables that a snapshot must never carry into the merged mirror.
SENSITIVE_TABLES = ("ai_settings", "ai_usage", "search_settings", "crawl_settings", "revoked_tokens")
# Non-sensitive Wave-1/Wave-2 tables. Snapshots built before they existed stay
# valid: optional tables present in both schemas are merged, absent ones skipped.
OPTIONAL_MIRROR_TABLES = (
    "research_run_events",
    "research_experiences",
    "research_experience_recalls",
)
assert not set(OPTIONAL_MIRROR_TABLES) & set(SENSITIVE_TABLES)

_IMPORT_LOCK = threading.Lock()
_RATE_HITS: dict[str, list[float]] = {}
_RATE_GUARD = threading.Lock()


def token_matches(supplied: str | None, expected: str | None) -> bool:
    """Constant-time comparison; an unconfigured token never matches."""
    if not supplied or not expected:
        return False
    return hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8"))


def check_rate_limit(client: str) -> None:
    now_ts = time.monotonic()
    with _RATE_GUARD:
        hits = [ts for ts in _RATE_HITS.get(client, []) if now_ts - ts < RATE_LIMIT_WINDOW_SECONDS]
        if len(hits) >= RATE_LIMIT_REQUESTS:
            _RATE_HITS[client] = hits
            raise StoreError(429, "mirror_import_rate_limited")
        hits.append(now_ts)
        _RATE_HITS[client] = hits


def _receive(upload: UploadFile, directory: Path) -> Path:
    raw = directory / "snapshot.upload"
    received = 0
    with raw.open("wb") as sink:
        while chunk := upload.file.read(CHUNK_SIZE):
            received += len(chunk)
            if received > MAX_COMPRESSED_BYTES:
                raise StoreError(413, "mirror_snapshot_too_large")
            sink.write(chunk)
    if received == 0:
        raise StoreError(422, "mirror_snapshot_invalid")
    with raw.open("rb") as source:
        gzipped = source.read(2) == b"\x1f\x8b"
    snapshot = directory / "snapshot.sqlite3"
    if gzipped:
        total = 0
        try:
            with gzip.open(raw, "rb") as source, snapshot.open("wb") as sink:
                while chunk := source.read(CHUNK_SIZE):
                    total += len(chunk)
                    if total > MAX_UNCOMPRESSED_BYTES:
                        raise StoreError(413, "mirror_snapshot_too_large")
                    sink.write(chunk)
        except (OSError, EOFError, zlib.error):
            raise StoreError(422, "mirror_snapshot_invalid") from None
    else:
        raw.replace(snapshot)
    return snapshot


def open_snapshot(path: Path) -> sqlite3.Connection:
    with path.open("rb") as source:
        if source.read(16) != SQLITE_MAGIC:
            raise StoreError(422, "mirror_snapshot_invalid")
    connection = None
    try:
        connection = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)
        if connection.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise StoreError(422, "mirror_snapshot_invalid")
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        if not set(MIRROR_TABLES) <= tables:
            raise StoreError(422, "mirror_snapshot_missing_tables")
    except sqlite3.Error:
        if connection is not None:
            connection.close()
        raise StoreError(422, "mirror_snapshot_invalid") from None
    except BaseException:
        if connection is not None:
            connection.close()
        raise
    return connection


def _columns(connection: sqlite3.Connection, schema: str, table: str) -> list[str]:
    return [row[1] for row in connection.execute(f'PRAGMA {schema}.table_info("{table}")')]


def _backup_online(db_path: Path) -> Path:
    destination = db_path.with_name(db_path.name + BACKUP_SUFFIX)
    with suppress(FileNotFoundError):
        destination.unlink()
    try:
        backup(db_path, destination)
    except (OSError, RuntimeError) as error:
        raise StoreError(500, "mirror_backup_failed") from error
    return destination


def merge_snapshot(db_path: Path, snapshot_path: Path) -> dict[str, int]:
    """Merge the allowlisted research tables; shared with the demo seed restore."""
    online = sqlite3.connect(db_path, timeout=30)
    try:
        online.execute("PRAGMA busy_timeout = 30000")
        online.execute("ATTACH DATABASE ? AS snapshot", (str(snapshot_path),))
        for table in MIRROR_TABLES:
            if _columns(online, "main", table) != _columns(online, "snapshot", table):
                raise StoreError(422, "mirror_snapshot_schema_mismatch")
        main_tables = {row[0] for row in online.execute(
            "SELECT name FROM main.sqlite_master WHERE type = 'table'")}
        snapshot_tables = {row[0] for row in online.execute(
            "SELECT name FROM snapshot.sqlite_master WHERE type = 'table'")}
        optional_tables = [
            table for table in OPTIONAL_MIRROR_TABLES
            if table in main_tables and table in snapshot_tables
        ]
        for table in optional_tables:
            if _columns(online, "main", table) != _columns(online, "snapshot", table):
                raise StoreError(422, "mirror_snapshot_schema_mismatch")
        counts: dict[str, int] = {}
        try:
            online.execute("BEGIN IMMEDIATE")
            for table in (*MIRROR_TABLES, *optional_tables):
                online.execute(f'DELETE FROM main."{table}"')
                online.execute(f'INSERT INTO main."{table}" SELECT * FROM snapshot."{table}"')
                counts[table] = online.execute(f'SELECT COUNT(*) FROM main."{table}"').fetchone()[0]
            online.execute("COMMIT")
        except BaseException:
            with suppress(sqlite3.Error):
                online.execute("ROLLBACK")
            raise
        return counts
    finally:
        online.close()


def authorize(*, supplied_token: str | None, expected_token: str | None, client: str) -> None:
    check_rate_limit(client)
    if not token_matches(supplied_token, expected_token):
        LOG.warning("Rejected mirror import from %s", client or "unknown")
        raise StoreError(403, "mirror_import_forbidden")


def import_snapshot(db_path: Path, upload: UploadFile) -> dict:
    with _IMPORT_LOCK, TemporaryDirectory(prefix="mirror-import-") as directory:
        snapshot_path = _receive(upload, Path(directory))
        snapshot = open_snapshot(snapshot_path)
        try:
            _backup_online(db_path)
            try:
                counts = merge_snapshot(db_path, snapshot_path)
            except sqlite3.Error as error:
                LOG.warning("Mirror merge failed (%s)", type(error).__name__)
                raise StoreError(500, "mirror_import_failed") from error
        finally:
            snapshot.close()
    LOG.info("Mirror snapshot imported: %s", counts)
    return {
        "status": "ok",
        "imported_at": datetime.now(UTC).isoformat(),
        "tables": counts,
    }
