"""Observer — technical error monitoring without LLM (TZ §6)."""

from __future__ import annotations

import structlog

from collector.event_models import Event, Severity, EventType
from observers.fingerprint import FingerprintGenerator
from storage.repositories import EventRepository, ErrorRepository, AnalysisRepository, CooldownRepository
from security.secret_filter import SecretFilter

logger = structlog.get_logger(__name__)

ERROR_EVENT_TYPES = {
    EventType.OPERATION_ERROR,
    EventType.EXCEPTION,
    EventType.API_ERROR,
    EventType.NETWORK_ERROR,
    EventType.FS_ERROR,
    EventType.DB_ERROR,
    EventType.AUTH_ERROR,
    EventType.INTEGRATION_ERROR,
    EventType.TOOL_ERROR,
    EventType.MODEL_ERROR,
}

ERROR_SEVERITIES = {Severity.ERROR, Severity.CRITICAL, Severity.FATAL}


class Observer:
    def __init__(
        self,
        event_repo: EventRepository,
        error_repo: ErrorRepository,
        analysis_repo: AnalysisRepository,
        cooldown_repo: CooldownRepository,
        *,
        cooldown_minutes: int = 60,
        auto_analysis_enabled: bool = True,
        redact_secrets: bool = True,
    ) -> None:
        self.event_repo = event_repo
        self.error_repo = error_repo
        self.analysis_repo = analysis_repo
        self.cooldown_repo = cooldown_repo
        self.fp_gen = FingerprintGenerator()
        self.secrets = SecretFilter()
        self.cooldown_minutes = cooldown_minutes
        self.auto_analysis = auto_analysis_enabled
        self.redact_secrets = redact_secrets
        self._processed = 0
        self._queued_for_analysis = 0

    @property
    def stats(self) -> dict:
        return {
            "processed": self._processed,
            "queued_for_analysis": self._queued_for_analysis,
        }

    async def handle(self, event: Event) -> None:
        self._processed += 1

        # Redact secrets before persistence
        if self.redact_secrets:
            if event.error_message:
                event.error_message = self.secrets.redact_text(event.error_message)
            if event.stack_trace:
                event.stack_trace = self.secrets.redact_text(event.stack_trace)
            if event.metadata:
                event.metadata = self.secrets.redact_dict(event.metadata)

        if not event.fingerprint and self._is_error_like(event):
            event.fingerprint = self.fp_gen.generate(event)

        await self.event_repo.save(event)

        if not self._is_error_like(event):
            return

        group = await self.error_repo.upsert_from_event(event)
        is_new = bool(group.get("is_new", False))
        is_critical = event.severity in (Severity.CRITICAL, Severity.FATAL)
        fp = event.fingerprint or ""

        if not self.auto_analysis or not fp:
            return

        should, reason = await self.cooldown_repo.should_analyze(
            fp,
            is_new=is_new,
            is_critical=is_critical,
            cooldown_minutes=self.cooldown_minutes,
            occurrences=int(group.get("occurrences") or 0),
        )

        if not should:
            logger.debug("observer.skipped_analysis", fingerprint=fp, reason=reason)
            return

        priority = "P0" if is_critical else ("P1" if is_new else "P2")
        analysis_id = await self.analysis_repo.create_job(
            trigger_type="observer_error",
            priority=priority,
            event_id=event.event_id,
            fingerprint=fp,
        )
        if analysis_id is None:
            logger.debug("observer.job_deduplicated", fingerprint=fp)
            return

        await self.cooldown_repo.mark_analysed(fp)
        await self.error_repo.set_last_analysis(fp, analysis_id)
        self._queued_for_analysis += 1
        logger.info(
            "observer.analysis_queued",
            analysis_id=analysis_id,
            fingerprint=fp,
            reason=reason,
            priority=priority,
        )

    def _is_error_like(self, event: Event) -> bool:
        if event.event_type in ERROR_EVENT_TYPES:
            return True
        if event.severity in ERROR_SEVERITIES:
            return True
        if event.error_type or event.error_message:
            return True
        return False
