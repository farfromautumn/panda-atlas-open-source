import argparse
import sqlite3
from contextlib import closing
from pathlib import Path


def backup(source: Path, destination: Path):
    source = source.resolve(strict=True)
    destination = destination.resolve()
    if source == destination:
        raise ValueError("Backup destination must differ from source")
    with destination.open("xb"):
        pass
    try:
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=10)) as read_db:
            with closing(sqlite3.connect(destination, timeout=10)) as write_db:
                read_db.backup(write_db)
                if write_db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                    raise RuntimeError("SQLite backup integrity check failed")
    except BaseException:
        destination.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description="Back up the SQLite database, including committed WAL transactions.")
    cli.add_argument("source", type=Path)
    cli.add_argument("destination", type=Path)
    args = cli.parse_args()
    backup(args.source, args.destination)
