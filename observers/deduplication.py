"""Deduplication & cooldown for error groups (TZ §6.4).

Persistent layer lives in CooldownRepository; this class is a thin
compatibility wrapper used by unit tests and optional in-memory fast path.
"""

from __future__ import annotations

from datetime import datetime, timezone, timedelta
from typing import Any


class Deduplicator:
    """In-memory helper. Prefer CooldownRepository for production path."""

    def __init__(self, cooldown_minutes: int = 60, critical_cooldown_minutes: int = 15) -> None:
        self.cooldown = timedelta(minutes=cooldown_minutes)
        self.critical_cooldown = timedelta(minutes=critical_cooldown_minutes)
        self._last_analysis: dict[str, datetime] = {}

    def should_analyze(
        self,
        fingerprint: str,
        *,
        is_new: bool,
        is_critical: bool,
        error_group: dict[str, Any] | None = None,
    ) -> tuple[bool, str]:
        if is_new:
            return True, "new_fingerprint"

        last = self._last_analysis.get(fingerprint)
        cd = self.critical_cooldown if is_critical else self.cooldown

        if last is None:
            if error_group and error_group.get("last_analysis_id"):
                return False, "already_analysed"
            return True, "known_but_never_analysed"

        if datetime.now(timezone.utc) - last > cd:
            occ = (error_group or {}).get("occurrences", 0) or 0
            if occ >= 50:
                return True, "high_occurrence_escalation"
            return True, "cooldown_expired"

        return False, "in_cooldown" if not is_critical else "critical_in_cooldown"

    def mark_analysed(self, fingerprint: str) -> None:
        self._last_analysis[fingerprint] = datetime.now(timezone.utc)
