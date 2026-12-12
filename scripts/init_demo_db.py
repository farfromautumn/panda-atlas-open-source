"""Create or verify an empty, isolated demo SQLite database.

Usage:
    python scripts/init_demo_db.py --path data/demo/encyclopedia.sqlite3

The script only creates missing schema objects and never seeds demo batches,
named users, media, credentials or historical snapshots. It is idempotent:
re-running it on the same path leaves an empty database unchanged. The
workbench performs the same initialization on every application start through
``CREATE TABLE IF NOT EXISTS`` and refuses to seed unless the legacy demo
switches are explicitly enabled for tests or local development.

Exit code 0 means the database is initialized and empty. Exit code 2 means the
path already contains workbench batches; nothing was deleted.
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend.active_research import ActiveResearch  # noqa: E402
from backend.ai_service import AIService  # noqa: E402
from backend.auth import Auth  # noqa: E402
from backend.learning import LearningStore  # noqa: E402
from backend.research_web import ResearchWeb  # noqa: E402
from backend.store import Store  # noqa: E402
from backend.v6 import ReviewAssistant  # noqa: E402


def initialize(path: Path) -> dict:
    store = Store(path)
    store.setup()
    LearningStore(store).setup()
    ReviewAssistant(store).setup()
    Auth(store, None, {})
    ActiveResearch(store, AIService(store, None, allow_workload=False), ResearchWeb())
    with store.connect() as db:
        tables = db.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'").fetchone()[0]
        batches = db.execute("SELECT COUNT(*) FROM batches").fetchone()[0]
    return {"path": str(path), "tables": tables, "batches": batches}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Initialize an empty demo SQLite database.")
    parser.add_argument("--path", required=True, help="Dedicated demo database path, separate from institution data.")
    args = parser.parse_args(argv)
    path = Path(args.path)
    path.parent.mkdir(parents=True, exist_ok=True)
    summary = initialize(path)
    print(json.dumps(summary, ensure_ascii=False))
    return 0 if summary["batches"] == 0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
