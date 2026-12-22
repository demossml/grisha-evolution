"""Capability Monitor — detect unfulfilled tasks & missing capabilities (TZ §7)."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from uuid import uuid4

import structlog

from collector.event_models import Event, EventType, TaskStatus, ReasonCategory
from storage.repositories import EventRepository, TaskRepository, AnalysisRepository, CooldownRepository
from storage.database import Database
from security.secret_filter import SecretFilter

logger = structlog.get_logger(__name__)

UNFULFILLED_STATUSES = {TaskStatus.FAILED, TaskStatus.PARTIAL, TaskStatus.BLOCKED}
ANALYSIS_REASONS = {
    ReasonCategory.MISSING_CAPABILITY,
    ReasonCategory.MISSING_TOOL,
    ReasonCategory.MISSING_INTEGRATION,
    ReasonCategory.ARCHITECTURE_LIMITATION,
    ReasonCategory.MODEL_LIMITATION,
}
# Never treat these as "capability gaps to fix"
NON_ACTIONABLE = {
    ReasonCategory.POLICY_RESTRICTION,
    ReasonCategory.USER_CONFIRMATION_REQUIRED,
    ReasonCategory.MISSING_DATA,
    ReasonCategory.INSUFFICIENT_CONTEXT,
    ReasonCategory.MISSING_PERMISSION,
}


class CapabilityMonitor:
    def __init__(
        self,
        event_repo: EventRepository,
        task_repo: TaskRepository,
        analysis_repo: AnalysisRepository,
        cooldown_repo: CooldownRepository,
        db: Database,
        *,
        auto_analysis: bool = True,
        cooldown_minutes: int = 120,
    ) -> None:
        self.event_repo = event_repo
        self.task_repo = task_repo
        self.analysis_repo = analysis_repo
        self.cooldown_repo = cooldown_repo
        self.db = db
        self.auto_analysis = auto_analysis
        self.cooldown_minutes = cooldown_minutes
        self.secrets = SecretFilter()
        self._detected = 0

    @property
    def stats(self) -> dict:
        return {"capability_issues_detected": self._detected}

    async def handle(self, event: Event) -> None:
        if event.event_type not in (
            EventType.TASK_UNFULFILLED,
            EventType.TASK_FAILED,
            EventType.TASK_PARTIAL,
            EventType.TASK_BLOCKED,
        ):
            return

        status_raw = event.metadata.get("status")
        if not status_raw and event.event_type != EventType.TASK_UNFULFILLED:
            status_raw = event.event_type.value.replace("task_", "")
        try:
            status = TaskStatus(status_raw) if status_raw else TaskStatus.FAILED
        except ValueError:
            status = TaskStatus.FAILED

        reason_raw = event.metadata.get("reason_category", "unknown")
        try:
            reason = ReasonCategory(reason_raw)
        except ValueError:
            reason = ReasonCategory.UNKNOWN

        # Sanitize user-originated fields
        user_request = self.secrets.redact_text(event.metadata.get("user_request") or "")
        explanation = self.secrets.redact_text(event.metadata.get("grisha_explanation") or "")

        task_id = event.task_id or event.event_id
        meta = self.secrets.redact_dict(dict(event.metadata or {}))
        if user_request:
            meta["user_request"] = user_request
        if explanation:
            meta["grisha_explanation"] = explanation

        await self.task_repo.upsert(
            task_id,
            status=status.value,
            reason_category=reason.value,
            user_request_reference=user_request or None,
            main_commit=event.main_commit,
            duration_ms=event.duration_ms,
            metadata=json.dumps(meta, ensure_ascii=False, default=str),
        )

        cap_name = (
            event.metadata.get("missing_capability")
            or event.metadata.get("missing_tool")
            or (reason.value if reason in ANALYSIS_REASONS else None)
        )

        if cap_name:
            await self._upsert_capability(str(cap_name), reason.value)

        self._detected += 1

        if not self.auto_analysis:
            return

        # Do not analyse policy / missing-data / confirmation cases as product gaps
        if reason in NON_ACTIONABLE:
            logger.debug("capability_monitor.non_actionable", reason=reason.value)
            return

        if status not in UNFULFILLED_STATUSES or reason not in ANALYSIS_REASONS:
            return

        if not cap_name:
            return

        fp = f"cap:{cap_name}"
        should, reason_txt = await self.cooldown_repo.should_analyze(
            fp,
            is_new=False,
            is_critical=False,
            cooldown_minutes=self.cooldown_minutes,
        )
        # First time we ever see this capability — force analysis
        existing = await self.db.fetchone(
            "SELECT occurrences, last_analysis_id FROM capabilities WHERE name = ?",
            (cap_name,),
        )
        if existing and int(existing["occurrences"] or 0) <= 1 and not existing["last_analysis_id"]:
            should, reason_txt = True, "first_capability_detection"

        if not should:
            logger.debug("capability_monitor.skipped", capability=cap_name, reason=reason_txt)
            return

        analysis_id = await self.analysis_repo.create_job(
            trigger_type="capability_gap",
            priority="P3",
            event_id=event.event_id,
            fingerprint=fp,
        )
        if analysis_id is None:
            return

        await self.cooldown_repo.mark_analysed(fp)
        await self.db.execute_write(
            "UPDATE capabilities SET last_analysis_id = ?, last_analysis_at = ? WHERE name = ?",
            (analysis_id, datetime.now(timezone.utc).isoformat(), cap_name),
        )
        logger.info(
            "capability_monitor.analysis_queued",
            analysis_id=analysis_id,
            capability=cap_name,
            status=status.value,
            reason=reason.value,
        )

    async def _upsert_capability(self, name: str, category: str) -> None:
        now = datetime.now(timezone.utc).isoformat()

        async def _tx(conn) -> None:
            cur = await conn.execute(
                "SELECT capability_id FROM capabilities WHERE name = ?", (name,)
            )
            existing = await cur.fetchone()
            if existing:
                await conn.execute(
                    "UPDATE capabilities SET last_detected = ?, occurrences = occurrences + 1 WHERE name = ?",
                    (now, name),
                )
            else:
                cid = f"cap_{uuid4().hex[:12]}"
                await conn.execute(
                    """
                    INSERT INTO capabilities
                    (capability_id, name, category, status, first_detected, last_detected, occurrences)
                    VALUES (?, ?, ?, 'detected', ?, ?, 1)
                    """,
                    (cid, name, category, now, now),
                )

        await self.db.run_in_transaction(_tx)
