"""Repositories for Evolution storage tables."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from collector.event_models import Event
from storage.database import Database


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _id(prefix: str) -> str:
    return f"{prefix}_{uuid4().hex[:12]}"


def _day_key() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


class EventRepository:
    def __init__(self, db: Database) -> None:
        self.db = db

    async def save(self, event: Event) -> None:
        payload = event.model_dump(mode="json")
        await self.db.execute_write(
            """
            INSERT OR REPLACE INTO events
            (event_id, event_type, timestamp, severity, source, module, operation,
             task_id, trace_id, fingerprint, payload)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                event.event_id,
                event.event_type.value if hasattr(event.event_type, "value") else event.event_type,
                event.timestamp.isoformat() if isinstance(event.timestamp, datetime) else str(event.timestamp),
                event.severity.value if hasattr(event.severity, "value") else event.severity,
                event.source,
                event.module,
                event.operation,
                event.task_id,
                event.trace_id,
                event.fingerprint,
                json.dumps(payload, ensure_ascii=False, default=str),
            ),
        )

    async def get(self, event_id: str) -> dict | None:
        row = await self.db.fetchone("SELECT payload FROM events WHERE event_id = ?", (event_id,))
        if not row:
            return None
        return json.loads(row["payload"])

    async def by_fingerprint(self, fingerprint: str, limit: int = 50) -> list[dict]:
        rows = await self.db.fetchall(
            "SELECT payload FROM events WHERE fingerprint = ? ORDER BY timestamp DESC LIMIT ?",
            (fingerprint, limit),
        )
        return [json.loads(r["payload"]) for r in rows]

    async def by_trace(self, trace_id: str) -> list[dict]:
        rows = await self.db.fetchall(
            "SELECT payload FROM events WHERE trace_id = ? ORDER BY timestamp ASC",
            (trace_id,),
        )
        return [json.loads(r["payload"]) for r in rows]

    async def count(self) -> int:
        row = await self.db.fetchone("SELECT COUNT(*) AS c FROM events")
        return int(row["c"]) if row else 0

    async def delete_older_than(self, days: int) -> int:
        cur = await self.db.execute_write(
            "DELETE FROM events WHERE timestamp < datetime('now', ?)",
            (f"-{days} days",),
        )
        return cur.rowcount


class ErrorRepository:
    def __init__(self, db: Database) -> None:
        self.db = db

    async def upsert_from_event(self, event: Event) -> dict[str, Any]:
        """Atomic create-or-update error group by fingerprint."""
        fp = event.fingerprint or f"unknown_{event.event_id}"
        now = _now_iso()
        severity = event.severity.value if hasattr(event.severity, "value") else event.severity

        async def _tx(conn: aiosqlite.Connection) -> dict[str, Any]:
            cur = await conn.execute("SELECT * FROM errors WHERE fingerprint = ?", (fp,))
            existing = await cur.fetchone()
            if existing:
                await conn.execute(
                    """
                    UPDATE errors SET
                        last_seen = ?,
                        occurrences = occurrences + 1,
                        severity = ?,
                        last_context = ?,
                        module = COALESCE(?, module),
                        error_type = COALESCE(?, error_type)
                    WHERE fingerprint = ?
                    """,
                    (now, severity, event.error_message, event.module, event.error_type, fp),
                )
                cur = await conn.execute("SELECT * FROM errors WHERE fingerprint = ?", (fp,))
                row = await cur.fetchone()
                result = dict(row) if row else {}
                result["is_new"] = False
                return result

            error_id = _id("err")
            await conn.execute(
                """
                INSERT INTO errors
                (error_id, fingerprint, first_seen, last_seen, occurrences, severity,
                 status, last_context, module, error_type)
                VALUES (?, ?, ?, ?, 1, ?, 'open', ?, ?, ?)
                """,
                (error_id, fp, now, now, severity, event.error_message, event.module, event.error_type),
            )
            return {
                "error_id": error_id,
                "fingerprint": fp,
                "first_seen": now,
                "last_seen": now,
                "occurrences": 1,
                "severity": severity,
                "status": "open",
                "last_analysis_id": None,
                "last_analysis_at": None,
                "is_new": True,
            }

        import aiosqlite  # local for type hint in nested

        return await self.db.run_in_transaction(_tx)

    async def get_by_fingerprint(self, fingerprint: str) -> dict | None:
        row = await self.db.fetchone("SELECT * FROM errors WHERE fingerprint = ?", (fingerprint,))
        return dict(row) if row else None

    async def list_open(self, limit: int = 100) -> list[dict]:
        rows = await self.db.fetchall(
            "SELECT * FROM errors WHERE status = 'open' ORDER BY last_seen DESC LIMIT ?",
            (limit,),
        )
        return [dict(r) for r in rows]

    async def set_last_analysis(self, fingerprint: str, analysis_id: str) -> None:
        now = _now_iso()
        await self.db.execute_write(
            "UPDATE errors SET last_analysis_id = ?, last_analysis_at = ? WHERE fingerprint = ?",
            (analysis_id, now, fingerprint),
        )


class TaskRepository:
    def __init__(self, db: Database) -> None:
        self.db = db

    async def upsert(self, task_id: str, **fields: Any) -> None:
        existing = await self.db.fetchone("SELECT task_id FROM tasks WHERE task_id = ?", (task_id,))
        if existing:
            sets = ", ".join(f"{k} = ?" for k in fields)
            await self.db.execute_write(
                f"UPDATE tasks SET {sets} WHERE task_id = ?",
                (*fields.values(), task_id),
            )
        else:
            cols = "task_id, " + ", ".join(fields.keys())
            placeholders = ", ".join("?" for _ in range(len(fields) + 1))
            await self.db.execute_write(
                f"INSERT INTO tasks ({cols}) VALUES ({placeholders})",
                (task_id, *fields.values()),
            )

    async def get(self, task_id: str) -> dict | None:
        row = await self.db.fetchone("SELECT * FROM tasks WHERE task_id = ?", (task_id,))
        return dict(row) if row else None

    async def list_by_status(self, status: str, limit: int = 100) -> list[dict]:
        rows = await self.db.fetchall(
            "SELECT * FROM tasks WHERE status = ? ORDER BY created_at DESC LIMIT ?",
            (status, limit),
        )
        return [dict(r) for r in rows]


class AnalysisRepository:
    def __init__(self, db: Database) -> None:
        self.db = db

    async def create_job(
        self,
        trigger_type: str,
        priority: str = "P3",
        event_id: str | None = None,
        fingerprint: str | None = None,
    ) -> str | None:
        """
        Create analysis job unless an identical fingerprint is already queued/analyzing.
        Returns analysis_id or None if deduplicated at queue level.
        """
        if fingerprint:
            existing = await self.db.fetchone(
                "SELECT analysis_id FROM analysis_jobs "
                "WHERE fingerprint = ? AND status IN ('queued', 'analyzing') LIMIT 1",
                (fingerprint,),
            )
            if existing:
                return None

        analysis_id = _id("anl")
        await self.db.execute_write(
            """
            INSERT INTO analysis_jobs
            (analysis_id, event_id, fingerprint, trigger_type, status, priority)
            VALUES (?, ?, ?, ?, 'queued', ?)
            """,
            (analysis_id, event_id, fingerprint, trigger_type, priority),
        )
        return analysis_id

    async def claim_next(self) -> dict | None:
        """Atomically claim the highest-priority queued job."""

        async def _tx(conn) -> dict | None:
            cur = await conn.execute(
                """
                SELECT * FROM analysis_jobs
                WHERE status = 'queued'
                ORDER BY
                    CASE priority
                        WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2
                        WHEN 'P3' THEN 3 WHEN 'P4' THEN 4 ELSE 5
                    END,
                    created_at ASC
                LIMIT 1
                """
            )
            row = await cur.fetchone()
            if not row:
                return None
            job = dict(row)
            now = _now_iso()
            await conn.execute(
                "UPDATE analysis_jobs SET status = 'analyzing', started_at = ? WHERE analysis_id = ? AND status = 'queued'",
                (now, job["analysis_id"]),
            )
            # Verify claim
            cur = await conn.execute(
                "SELECT status FROM analysis_jobs WHERE analysis_id = ?",
                (job["analysis_id"],),
            )
            check = await cur.fetchone()
            if not check or check["status"] != "analyzing":
                return None
            job["status"] = "analyzing"
            job["started_at"] = now
            return job

        return await self.db.run_in_transaction(_tx)

    async def update_status(
        self,
        analysis_id: str,
        status: str,
        *,
        token_usage: int | None = None,
        result_summary: str | None = None,
        error_message: str | None = None,
    ) -> None:
        now = _now_iso()
        if status == "analyzing":
            await self.db.execute_write(
                "UPDATE analysis_jobs SET status = ?, started_at = ? WHERE analysis_id = ?",
                (status, now, analysis_id),
            )
        elif status in ("completed", "failed", "deferred"):
            await self.db.execute_write(
                """
                UPDATE analysis_jobs SET
                    status = ?, completed_at = ?,
                    token_usage = COALESCE(?, token_usage),
                    result_summary = COALESCE(?, result_summary),
                    error_message = COALESCE(?, error_message)
                WHERE analysis_id = ?
                """,
                (status, now, token_usage, result_summary, error_message, analysis_id),
            )
        else:
            await self.db.execute_write(
                "UPDATE analysis_jobs SET status = ? WHERE analysis_id = ?",
                (status, analysis_id),
            )

    async def save_report(
        self,
        analysis_id: str,
        title: str,
        summary: str | None = None,
        root_cause: str | None = None,
        recommendation: str | None = None,
        prompt: str | None = None,
        risk_level: str | None = None,
        report_type: str | None = None,
        github_branch: str | None = None,
        commit_sha: str | None = None,
        full_report: str | None = None,
    ) -> str:
        report_id = _id("rpt")
        await self.db.execute_write(
            """
            INSERT INTO analysis_reports
            (report_id, analysis_id, title, summary, root_cause, recommendation,
             prompt, risk_level, report_type, github_branch, commit_sha, full_report)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                report_id, analysis_id, title, summary, root_cause, recommendation,
                prompt, risk_level, report_type, github_branch, commit_sha, full_report,
            ),
        )
        return report_id

    async def get_report(self, report_id: str) -> dict | None:
        row = await self.db.fetchone(
            "SELECT * FROM analysis_reports WHERE report_id = ?", (report_id,)
        )
        return dict(row) if row else None

    async def list_queued(self, limit: int = 20) -> list[dict]:
        rows = await self.db.fetchall(
            """
            SELECT * FROM analysis_jobs
            WHERE status = 'queued'
            ORDER BY
                CASE priority
                    WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2
                    WHEN 'P3' THEN 3 WHEN 'P4' THEN 4 ELSE 5
                END,
                created_at ASC
            LIMIT ?
            """,
            (limit,),
        )
        return [dict(r) for r in rows]

    async def get_daily_token_usage(self, day: str | None = None) -> int:
        day = day or _day_key()
        row = await self.db.fetchone(
            "SELECT used_tokens FROM token_budget WHERE day = ?", (day,)
        )
        return int(row["used_tokens"]) if row else 0

    async def add_token_usage(self, tokens: int, day: str | None = None) -> None:
        day = day or _day_key()
        await self.db.execute_write(
            """
            INSERT INTO token_budget (day, used_tokens) VALUES (?, ?)
            ON CONFLICT(day) DO UPDATE SET used_tokens = used_tokens + ?
            """,
            (day, tokens, tokens),
        )


class CooldownRepository:
    """Persistent cooldowns across restarts (TZ §6.4, §11)."""

    def __init__(self, db: Database) -> None:
        self.db = db

    async def should_analyze(
        self,
        fingerprint: str,
        *,
        is_new: bool,
        is_critical: bool,
        cooldown_minutes: int = 60,
        critical_cooldown_minutes: int = 15,
        max_per_day: int = 3,
        occurrence_escalation: int = 50,
        occurrences: int = 0,
    ) -> tuple[bool, str]:
        if is_new:
            return True, "new_fingerprint"

        day = _day_key()
        row = await self.db.fetchone(
            "SELECT * FROM analysis_cooldowns WHERE fingerprint = ?", (fingerprint,)
        )

        now = datetime.now(timezone.utc)
        if row is None:
            # Fall back to errors.last_analysis_at if present
            err = await self.db.fetchone(
                "SELECT last_analysis_at, last_analysis_id FROM errors WHERE fingerprint = ?",
                (fingerprint,),
            )
            if err and err["last_analysis_id"] and err["last_analysis_at"]:
                last = datetime.fromisoformat(err["last_analysis_at"])
                cd = critical_cooldown_minutes if is_critical else cooldown_minutes
                if (now - last).total_seconds() < cd * 60:
                    return False, "in_cooldown_from_errors_table"
            return True, "no_cooldown_record"

        # Reset daily counter if day changed
        count_today = int(row["analysis_count_day"] or 0)
        if row["day_key"] != day:
            count_today = 0

        if count_today >= max_per_day and not is_critical:
            return False, "daily_limit_reached"

        last = datetime.fromisoformat(row["last_analysis_at"])
        cd_min = critical_cooldown_minutes if is_critical else cooldown_minutes
        elapsed = (now - last).total_seconds()

        if elapsed < cd_min * 60:
            if is_critical:
                return False, "critical_in_cooldown"
            if occurrences >= occurrence_escalation and elapsed >= (cd_min * 60) / 2:
                return True, "high_occurrence_escalation"
            return False, "in_cooldown"

        return True, "cooldown_expired"

    async def mark_analysed(self, fingerprint: str) -> None:
        now = _now_iso()
        day = _day_key()
        await self.db.execute_write(
            """
            INSERT INTO analysis_cooldowns (fingerprint, last_analysis_at, analysis_count_day, day_key)
            VALUES (?, ?, 1, ?)
            ON CONFLICT(fingerprint) DO UPDATE SET
                last_analysis_at = excluded.last_analysis_at,
                analysis_count_day = CASE
                    WHEN analysis_cooldowns.day_key = excluded.day_key
                    THEN analysis_cooldowns.analysis_count_day + 1
                    ELSE 1
                END,
                day_key = excluded.day_key
            """,
            (fingerprint, now, day),
        )
