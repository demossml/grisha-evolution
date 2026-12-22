"""Build minimal necessary context for LLM Analyst (TZ §9.4)."""

from __future__ import annotations

from typing import Any

from security.data_sanitizer import DataSanitizer
from storage.repositories import EventRepository, ErrorRepository


class ContextBuilder:
    def __init__(
        self,
        event_repo: EventRepository,
        error_repo: ErrorRepository,
        max_chars: int = 12000,
    ) -> None:
        self.event_repo = event_repo
        self.error_repo = error_repo
        self.max_chars = max_chars
        self.sanitizer = DataSanitizer()

    async def build_for_error(
        self,
        event: dict[str, Any],
        fingerprint: str | None = None,
    ) -> str:
        sections: dict[str, Any] = {}

        sections["problem_summary"] = (
            f"event_type={event.get('event_type')}\n"
            f"severity={event.get('severity')}\n"
            f"module={event.get('module')}\n"
            f"operation={event.get('operation')}\n"
            f"error_type={event.get('error_type')}\n"
            f"error_message={event.get('error_message')}\n"
            f"fingerprint={fingerprint or event.get('fingerprint')}\n"
            f"main_commit={event.get('main_commit')}\n"
        )

        if event.get("stack_trace"):
            sections["stack_trace"] = event["stack_trace"][:3000]

        if fingerprint:
            group = await self.error_repo.get_by_fingerprint(fingerprint)
            if group:
                sections["error_group"] = (
                    f"first_seen={group.get('first_seen')}\n"
                    f"last_seen={group.get('last_seen')}\n"
                    f"occurrences={group.get('occurrences')}\n"
                    f"status={group.get('status')}\n"
                )
            related = await self.event_repo.by_fingerprint(fingerprint, limit=5)
            if related:
                lines = []
                for e in related:
                    lines.append(
                        f"- {e.get('timestamp')} | {e.get('module')} | {e.get('error_message', '')[:120]}"
                    )
                sections["recent_occurrences"] = "\n".join(lines)

        if event.get("trace_id"):
            trace_events = await self.event_repo.by_trace(event["trace_id"])
            if trace_events:
                lines = []
                for e in trace_events[:20]:
                    lines.append(
                        f"{e.get('timestamp')} [{e.get('event_type')}] "
                        f"{e.get('module')}.{e.get('operation')} "
                        f"sev={e.get('severity')} {e.get('error_message') or ''}"
                    )
                sections["trace_context"] = "\n".join(lines)

        text = self.sanitizer.prepare_context(sections)
        if len(text) > self.max_chars:
            text = text[: self.max_chars] + "\n...[truncated]"
        return text

    async def build_for_capability(self, event: dict[str, Any]) -> str:
        sections = {
            "task": (
                f"task_id={event.get('task_id')}\n"
                f"status={event.get('metadata', {}).get('status')}\n"
                f"reason={event.get('metadata', {}).get('reason_category')}\n"
                f"user_request={event.get('metadata', {}).get('user_request')}\n"
                f"explanation={event.get('metadata', {}).get('grisha_explanation')}\n"
                f"missing={event.get('metadata', {}).get('missing_capability')}\n"
            )
        }
        return self.sanitizer.prepare_context(sections)
