"""SQLite storage with WAL mode and serialized writes (TZ §10)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, Iterable

import aiosqlite
import structlog

logger = structlog.get_logger(__name__)

SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    event_id        TEXT PRIMARY KEY,
    event_type      TEXT NOT NULL,
    timestamp       TEXT NOT NULL,
    severity        TEXT NOT NULL,
    source          TEXT NOT NULL,
    module          TEXT,
    operation       TEXT,
    task_id         TEXT,
    trace_id        TEXT,
    fingerprint     TEXT,
    payload         TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_fingerprint ON events(fingerprint);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
CREATE INDEX IF NOT EXISTS idx_events_trace ON events(trace_id);
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp);
CREATE INDEX IF NOT EXISTS idx_events_severity ON events(severity);

CREATE TABLE IF NOT EXISTS tasks (
    task_id                 TEXT PRIMARY KEY,
    user_request_reference  TEXT,
    status                  TEXT,
    reason_category         TEXT,
    started_at              TEXT,
    completed_at            TEXT,
    duration_ms             INTEGER,
    main_commit             TEXT,
    metadata                TEXT,
    created_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS errors (
    error_id            TEXT PRIMARY KEY,
    fingerprint         TEXT NOT NULL UNIQUE,
    first_seen          TEXT NOT NULL,
    last_seen           TEXT NOT NULL,
    occurrences         INTEGER NOT NULL DEFAULT 1,
    severity            TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'open',
    last_analysis_id    TEXT,
    last_analysis_at    TEXT,
    last_context        TEXT,
    module              TEXT,
    error_type          TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_errors_fingerprint ON errors(fingerprint);
CREATE INDEX IF NOT EXISTS idx_errors_status ON errors(status);

CREATE TABLE IF NOT EXISTS analysis_jobs (
    analysis_id     TEXT PRIMARY KEY,
    event_id        TEXT,
    fingerprint     TEXT,
    trigger_type    TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'queued',
    priority        TEXT NOT NULL DEFAULT 'P3',
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    started_at      TEXT,
    completed_at    TEXT,
    token_usage     INTEGER DEFAULT 0,
    error_message   TEXT,
    result_summary  TEXT
);

CREATE INDEX IF NOT EXISTS idx_analysis_status ON analysis_jobs(status);
CREATE INDEX IF NOT EXISTS idx_analysis_fingerprint ON analysis_jobs(fingerprint);

CREATE TABLE IF NOT EXISTS analysis_reports (
    report_id       TEXT PRIMARY KEY,
    analysis_id     TEXT NOT NULL,
    title           TEXT NOT NULL,
    summary         TEXT,
    root_cause      TEXT,
    recommendation  TEXT,
    prompt          TEXT,
    risk_level      TEXT,
    report_type     TEXT,
    github_branch   TEXT,
    commit_sha      TEXT,
    full_report     TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS capabilities (
    capability_id   TEXT PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    category        TEXT,
    status          TEXT NOT NULL DEFAULT 'detected',
    first_detected  TEXT NOT NULL,
    last_detected   TEXT NOT NULL,
    occurrences     INTEGER NOT NULL DEFAULT 1,
    last_analysis_id TEXT,
    last_analysis_at TEXT,
    metadata        TEXT
);

CREATE INDEX IF NOT EXISTS idx_capabilities_name ON capabilities(name);

CREATE TABLE IF NOT EXISTS performance_metrics (
    metric_id       TEXT PRIMARY KEY,
    task_id         TEXT,
    metric_name     TEXT NOT NULL,
    metric_value    REAL NOT NULL,
    unit            TEXT,
    timestamp       TEXT NOT NULL,
    metadata        TEXT
);

CREATE INDEX IF NOT EXISTS idx_perf_name ON performance_metrics(metric_name);
CREATE INDEX IF NOT EXISTS idx_perf_task ON performance_metrics(task_id);

CREATE TABLE IF NOT EXISTS performance_baselines (
    metric_name     TEXT PRIMARY KEY,
    sample_count    INTEGER NOT NULL DEFAULT 0,
    mean_value      REAL NOT NULL DEFAULT 0,
    m2              REAL NOT NULL DEFAULT 0,
    last_anomaly_at TEXT,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS github_publications (
    publication_id      TEXT PRIMARY KEY,
    report_id           TEXT NOT NULL,
    repository          TEXT,
    branch              TEXT,
    commit_sha          TEXT,
    publication_status  TEXT NOT NULL DEFAULT 'pending',
    pr_url              TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp   TEXT NOT NULL DEFAULT (datetime('now')),
    action      TEXT NOT NULL,
    actor       TEXT DEFAULT 'evolution',
    details     TEXT,
    success     INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS token_budget (
    day         TEXT PRIMARY KEY,
    used_tokens INTEGER NOT NULL DEFAULT 0,
    used_cost   REAL NOT NULL DEFAULT 0.0
);

CREATE TABLE IF NOT EXISTS analysis_cooldowns (
    fingerprint     TEXT PRIMARY KEY,
    last_analysis_at TEXT NOT NULL,
    analysis_count_day INTEGER NOT NULL DEFAULT 0,
    day_key         TEXT NOT NULL
);
"""


class Database:
    """Async SQLite with a process-wide write lock to avoid concurrent write storms."""

    def __init__(self, path: str | Path = "data/evolution.db", wal: bool = True) -> None:
        self.path = Path(path)
        self.wal = wal
        self._conn: aiosqlite.Connection | None = None
        self._write_lock = asyncio.Lock()

    async def connect(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = await aiosqlite.connect(str(self.path))
        self._conn.row_factory = aiosqlite.Row
        if self.wal:
            await self._conn.execute("PRAGMA journal_mode=WAL")
            await self._conn.execute("PRAGMA synchronous=NORMAL")
        await self._conn.execute("PRAGMA foreign_keys=ON")
        await self._conn.execute("PRAGMA busy_timeout=5000")
        await self._conn.executescript(SCHEMA)
        await self._migrate()
        await self._conn.commit()
        logger.info("database.connected", path=str(self.path), wal=self.wal)

    async def _migrate(self) -> None:
        """Idempotent additive migrations for existing DBs."""
        cols = await self.fetchall("PRAGMA table_info(errors)")
        names = {r["name"] for r in cols}
        if "last_analysis_at" not in names:
            await self._conn.execute("ALTER TABLE errors ADD COLUMN last_analysis_at TEXT")
        cols = await self.fetchall("PRAGMA table_info(capabilities)")
        names = {r["name"] for r in cols}
        if "last_analysis_at" not in names:
            await self._conn.execute("ALTER TABLE capabilities ADD COLUMN last_analysis_at TEXT")
        if "last_analysis_id" not in names:
            await self._conn.execute("ALTER TABLE capabilities ADD COLUMN last_analysis_id TEXT")

    async def close(self) -> None:
        if self._conn:
            await self._conn.close()
            self._conn = None
            logger.info("database.closed")

    @property
    def conn(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("Database not connected. Call connect() first.")
        return self._conn

    async def execute(self, sql: str, params: tuple | list = ()) -> aiosqlite.Cursor:
        return await self.conn.execute(sql, params)

    async def executemany(self, sql: str, params_seq: Iterable[Any]) -> aiosqlite.Cursor:
        return await self.conn.executemany(sql, params_seq)

    async def fetchone(self, sql: str, params: tuple | list = ()) -> aiosqlite.Row | None:
        cur = await self.conn.execute(sql, params)
        return await cur.fetchone()

    async def fetchall(self, sql: str, params: tuple | list = ()) -> list[aiosqlite.Row]:
        cur = await self.conn.execute(sql, params)
        return await cur.fetchall()

    async def commit(self) -> None:
        await self.conn.commit()

    async def execute_write(self, sql: str, params: tuple | list = ()) -> aiosqlite.Cursor:
        async with self._write_lock:
            cur = await self.conn.execute(sql, params)
            await self.conn.commit()
            return cur

    async def run_in_transaction(self, coros_factory) -> Any:
        """Run a sequence of writes under one lock + transaction."""
        async with self._write_lock:
            try:
                result = await coros_factory(self.conn)
                await self.conn.commit()
                return result
            except Exception:
                await self.conn.rollback()
                raise

    async def integrity_check(self) -> str:
        row = await self.fetchone("PRAGMA integrity_check")
        return row[0] if row else "unknown"

    async def recover_stale_jobs(self) -> int:
        """Re-queue jobs stuck in analyzing after crash."""
        cur = await self.execute_write(
            "UPDATE analysis_jobs SET status = 'queued', started_at = NULL "
            "WHERE status = 'analyzing'"
        )
        return cur.rowcount
