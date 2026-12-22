"""Normalize raw events into the canonical Event model."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from collector.event_models import Event, EventType, Severity, _new_id


class EventNormalizer:
    def normalize(self, raw: dict[str, Any]) -> Event:
        data = dict(raw)

        if "event_id" not in data or not data["event_id"]:
            data["event_id"] = _new_id("evt")

        if "timestamp" not in data or not data["timestamp"]:
            data["timestamp"] = datetime.now(timezone.utc)
        elif isinstance(data["timestamp"], str):
            try:
                data["timestamp"] = datetime.fromisoformat(
                    data["timestamp"].replace("Z", "+00:00")
                )
            except ValueError:
                data["timestamp"] = datetime.now(timezone.utc)

        if "event_type" in data and isinstance(data["event_type"], str):
            try:
                data["event_type"] = EventType(data["event_type"])
            except ValueError:
                data["event_type"] = EventType.CUSTOM

        if "severity" in data and isinstance(data["severity"], str):
            try:
                data["severity"] = Severity(data["severity"])
            except ValueError:
                data["severity"] = Severity.INFO

        # Move unknown top-level keys into metadata
        known = set(Event.model_fields.keys())
        extra = {k: v for k, v in data.items() if k not in known}
        if extra:
            meta = data.get("metadata") or {}
            if not isinstance(meta, dict):
                meta = {}
            meta.update(extra)
            data["metadata"] = meta
            for k in extra:
                data.pop(k, None)

        return Event(**data)
