from __future__ import annotations

import json
import sqlite3
import time
from contextlib import contextmanager

from .config import settings


@contextmanager
def _connect():
    conn = sqlite3.connect(str(settings.db_path))
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


def init_db() -> None:
    with _connect() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts REAL NOT NULL,
                level TEXT NOT NULL,
                event TEXT NOT NULL,
                detail TEXT
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts)")
        cutoff = time.time() - settings.log_retention_days * 86400
        conn.execute("DELETE FROM audit_log WHERE ts < ?", (cutoff,))
        conn.commit()


def log_event(level: str, event: str, detail: dict | None = None) -> None:
    try:
        with _connect() as conn:
            conn.execute(
                "INSERT INTO audit_log(ts, level, event, detail) VALUES(?, ?, ?, ?)",
                (time.time(), level, event, json.dumps(detail) if detail is not None else None),
            )
            conn.commit()
    except Exception:
        # Logging must never break a request.
        pass


def recent_events(limit: int = 50) -> list[dict]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT id, ts, level, event, detail FROM audit_log ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [dict(r) for r in rows]
