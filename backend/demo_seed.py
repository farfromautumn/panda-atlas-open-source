"""Cold-start demo seed restore for a fresh cloud instance.

``PANDA_DEMO_SEED_URL`` points at a sanitized SQLite snapshot (optionally
gzip-compressed). During startup, before the app serves requests, an empty
database (no rows in ``research_pandas``) is seeded by downloading that
snapshot and merging it through the same allowlisted 13-table function used by
the read-only mirror import. Cloud-owned tables (``ai_settings``, ``ai_usage``,
``search_settings``, ``crawl_settings``, ``revoked_tokens``) are never touched.

Every failure is logged and swallowed so startup continues with empty tables.
A database is attempted at most once per process.
"""

import gzip
import hashlib
import sqlite3
import threading
import urllib.error
import urllib.parse
import urllib.request
import zlib
from logging import getLogger
from pathlib import Path
from tempfile import TemporaryDirectory

from .mirror import (
    CHUNK_SIZE, MAX_COMPRESSED_BYTES, MAX_UNCOMPRESSED_BYTES, SENSITIVE_TABLES,
    merge_snapshot, open_snapshot,
)

LOG = getLogger(__name__)

DOWNLOAD_TIMEOUT_SECONDS = 60

_ATTEMPT_LOCK = threading.Lock()
_ATTEMPTED: set[str] = set()


class SeedError(Exception):
    pass


def database_is_empty(db_path: Path) -> bool:
    try:
        with sqlite3.connect(db_path) as db:
            return db.execute("SELECT COUNT(*) FROM research_pandas").fetchone()[0] == 0
    except sqlite3.Error:
        return True


def download_seed(url: str, directory: Path) -> Path:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme.lower() != "https" or not parts.hostname:
        raise SeedError("seed URL must be an absolute https URL")
    request = urllib.request.Request(
        url, headers={"User-Agent": "PandaDemoSeed/1.0", "Accept-Encoding": "identity"},
    )
    try:
        with urllib.request.urlopen(request, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
            final = urllib.parse.urlsplit(response.geturl())
            if final.scheme.lower() != "https":
                raise SeedError("seed download did not stay on https")
            payload = bytearray()
            while chunk := response.read(CHUNK_SIZE):
                payload.extend(chunk)
                if len(payload) > MAX_COMPRESSED_BYTES:
                    raise SeedError("seed download exceeds the compressed size limit")
    except SeedError:
        raise
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise SeedError(f"seed download failed ({type(error).__name__})") from None
    if not payload:
        raise SeedError("seed download was empty")
    path = directory / "seed.download"
    path.write_bytes(payload)
    return path


def verify_sha256(path: Path, expected: str | None) -> None:
    if not expected:
        return
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != expected.lower():
        raise SeedError("seed sha256 does not match PANDA_DEMO_SEED_SHA256")


def unpack_seed(payload_path: Path, directory: Path) -> Path:
    with payload_path.open("rb") as source:
        gzipped = source.read(2) == b"\x1f\x8b"
    if not gzipped:
        return payload_path
    snapshot = directory / "seed.sqlite3"
    total = 0
    try:
        with gzip.open(payload_path, "rb") as source, snapshot.open("wb") as sink:
            while chunk := source.read(CHUNK_SIZE):
                total += len(chunk)
                if total > MAX_UNCOMPRESSED_BYTES:
                    raise SeedError("seed exceeds the uncompressed size limit")
                sink.write(chunk)
    except SeedError:
        raise
    except (OSError, EOFError, zlib.error):
        raise SeedError("seed gzip archive is invalid") from None
    return snapshot


def reject_sensitive_tables(snapshot: sqlite3.Connection) -> None:
    names = {row[0] for row in snapshot.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    leaked = names.intersection(SENSITIVE_TABLES)
    if leaked:
        raise SeedError("seed contains forbidden tables: " + ", ".join(sorted(leaked)))


def restore_demo_seed(db_path: Path, *, url: str | None, sha256_hex: str | None = None,
                      force: bool = False) -> dict[str, int] | None:
    if not url:
        return None
    database = str(Path(db_path).resolve())
    with _ATTEMPT_LOCK:
        if database in _ATTEMPTED:
            LOG.info("Demo seed restore already attempted for this database in this process")
            return None
        _ATTEMPTED.add(database)
    try:
        if not force and not database_is_empty(db_path):
            LOG.info("Demo seed restore skipped: database already contains research data")
            return None
        with TemporaryDirectory(prefix="demo-seed-") as directory:
            payload = download_seed(url, Path(directory))
            verify_sha256(payload, sha256_hex)
            snapshot_path = unpack_seed(payload, Path(directory))
            snapshot = open_snapshot(snapshot_path)
            try:
                reject_sensitive_tables(snapshot)
            finally:
                snapshot.close()
            counts = merge_snapshot(Path(db_path), snapshot_path)
        LOG.info("Demo seed restored: %s", counts)
        return counts
    except Exception as error:
        LOG.warning("Demo seed restore failed (%s): %s", type(error).__name__, error)
        return None
