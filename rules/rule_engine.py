"""Rule Engine — local decision making without LLM (TZ §11)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml
import structlog

from collector.event_models import Event, Severity

logger = structlog.get_logger(__name__)

DEFAULT_RULES = {
    "severity": {
        "DEBUG": 0, "INFO": 1, "NOTICE": 2, "WARNING": 3,
        "ERROR": 4, "CRITICAL": 5, "FATAL": 6,
    },
    "cooldown": {
        "default_minutes": 60,
        "critical_minutes": 15,
        "same_fingerprint_max_analyses_per_day": 3,
    },
    "limits": {
        "max_concurrent": 2,
        "max_context_chars": 12000,
        "max_retries": 3,
    },
}


class RuleEngine:
    def __init__(self, rules_path: Path | None = None) -> None:
        self.rules: dict[str, Any] = dict(DEFAULT_RULES)
        if rules_path and rules_path.exists():
            with rules_path.open(encoding="utf-8") as f:
                loaded = yaml.safe_load(f) or {}
            self.rules.update(loaded)

    def severity_level(self, severity: Severity | str) -> int:
        key = severity.value if isinstance(severity, Severity) else str(severity)
        return self.rules.get("severity", {}).get(key, 1)

    def is_substantial(self, event: Event) -> bool:
        return self.severity_level(event.severity) >= self.severity_level(Severity.ERROR)

    def priority_for(self, trigger_type: str, event: Event | None = None) -> str:
        mapping = {
            "critical_error": "P0",
            "observer_error": "P1",
            "capability_gap": "P3",
            "performance_anomaly": "P4",
            "manual": "P5",
        }
        if event and event.severity in (Severity.CRITICAL, Severity.FATAL):
            return "P0"
        return mapping.get(trigger_type, "P3")

    def within_token_budget(self, used_today: int, daily_limit: int) -> bool:
        return used_today < daily_limit

    def max_concurrent(self) -> int:
        return int(self.rules.get("limits", {}).get("max_concurrent", 2))
