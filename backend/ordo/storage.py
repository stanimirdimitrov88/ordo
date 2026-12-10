"""Local data and versioned, transactional SQLite migrations."""
import os
import sqlite3
import uuid
from contextlib import contextmanager
from pathlib import Path

import sqlite_vec


def uid() -> str:
    return uuid.uuid4().hex


def data_dir() -> Path:
    return Path(os.environ.get("ORDO_DATA_DIR", "~/Ordo")).expanduser().resolve()


@contextmanager
def db():
    root = data_dir()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    conn = sqlite3.connect(root / "ordo.db", timeout=15)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.enable_load_extension(True)
        try:
            sqlite_vec.load(conn)
        finally:
            conn.enable_load_extension(False)
        with conn:
            yield conn
    finally:
        conn.close()


def migrate() -> None:
    with db() as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE IF NOT EXISTS migrations(name TEXT PRIMARY KEY)")
        for path in sorted(Path(__file__).with_name("migrations").glob("*.sql")):
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute("SELECT 1 FROM migrations WHERE name=?", (path.name,)).fetchone():
                statement = ""
                for line in path.read_text().splitlines(keepends=True):
                    statement += line
                    if sqlite3.complete_statement(statement):
                        conn.execute(statement)
                        statement = ""
                if statement.strip():
                    raise RuntimeError(f"Incomplete migration: {path.name}")
                conn.execute("INSERT INTO migrations VALUES (?)", (path.name,))
            conn.commit()
