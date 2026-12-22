"""Manual Analyzer — research on owner command (TZ §13)."""

from __future__ import annotations

from datetime import datetime, timezone, timedelta
from typing import Any

import structlog

from storage.database import Database
from storage.repositories import AnalysisRepository
from security.audit import AuditLog

logger = structlog.get_logger(__name__)


class ManualAnalyzer:
    SUPPORTED = {
        "errors",
        "capabilities",
        "performance",
        "tokens",
        "architecture",
        "comprehensive",
        "last",
    }

    def __init__(
        self,
        db: Database,
        analysis_repo: AnalysisRepository,
        audit: AuditLog,
    ) -> None:
        self.db = db
        self.analysis_repo = analysis_repo
        self.audit = audit

    async def request(
        self,
        kind: str,
        *,
        hours: int | None = None,
        days: int | None = None,
    ) -> str:
        if kind not in self.SUPPORTED and not kind.startswith("last"):
            raise ValueError(f"Unsupported analysis kind: {kind}. Supported: {sorted(self.SUPPORTED)}")

        period = ""
        if hours:
            period = f"last_{hours}h"
        elif days:
            period = f"last_{days}d"
        else:
            period = "last_24h"
            hours = 24

        analysis_id = await self.analysis_repo.create_job(
            trigger_type="manual",
            priority="P5",
            fingerprint=f"manual:{kind}:{period}",
        )
        await self.audit.record(
            "manual_analysis_requested",
            details={"analysis_id": analysis_id, "kind": kind, "period": period},
        )
        logger.info("manual_analyzer.queued", analysis_id=analysis_id, kind=kind, period=period)
        return analysis_id

    async def summary(self, hours: int = 24) -> dict[str, Any]:
        """Quick local summary without LLM."""
        since = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
        events = await self.db.fetchone(
            "SELECT COUNT(*) AS c FROM events WHERE timestamp >= ?", (since,)
        )
        errors = await self.db.fetchone(
            "SELECT COUNT(*) AS c FROM errors WHERE last_seen >= ?", (since,)
        )
        open_errors = await self.db.fetchone(
            "SELECT COUNT(*) AS c FROM errors WHERE status = 'open'"
        )
        failed_tasks = await self.db.fetchone(
            "SELECT COUNT(*) AS c FROM tasks WHERE status IN ('failed','partial','blocked') AND created_at >= ?",
            (since,),
        )
        queued = await self.db.fetchone(
            "SELECT COUNT(*) AS c FROM analysis_jobs WHERE status = 'queued'"
        )
        return {
            "period_hours": hours,
            "events": int(events["c"]) if events else 0,
            "error_groups": int(errors["c"]) if errors else 0,
            "open_errors": int(open_errors["c"]) if open_errors else 0,
            "unfulfilled_tasks": int(failed_tasks["c"]) if failed_tasks else 0,
            "analysis_queue": int(queued["c"]) if queued else 0,
        }
