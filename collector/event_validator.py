"""Validate incoming events before storage."""

from __future__ import annotations

from collector.event_models import Event, EventType, Severity


class EventValidator:
    # timestamp is optional — EventNormalizer fills it with UTC now when missing
    REQUIRED_FIELDS = ("event_type", "source")

    def validate(self, raw: dict) -> tuple[bool, str | None]:
        if not isinstance(raw, dict):
            return False, "event must be a dict"

        for field in self.REQUIRED_FIELDS:
            if field not in raw:
                return False, f"missing required field: {field}"

        try:
            EventType(raw["event_type"])
        except (ValueError, KeyError):
            return False, f"invalid event_type: {raw.get('event_type')}"

        if "severity" in raw:
            try:
                Severity(raw["severity"])
            except ValueError:
                return False, f"invalid severity: {raw.get('severity')}"

        return True, None

    def is_critical(self, event: Event) -> bool:
        return event.severity in (Severity.CRITICAL, Severity.FATAL)
