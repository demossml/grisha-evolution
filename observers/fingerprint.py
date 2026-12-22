"""Error Fingerprinting (TZ §6.3) — group identical problems without dynamic noise."""

from __future__ import annotations

import hashlib
import re

from collector.event_models import Event


# Patterns that should be stripped from messages before hashing
_DYNAMIC = [
    re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I),
    re.compile(r"\b\d{10,}\b"),  # large numbers / timestamps
    re.compile(r"\btask_[a-z0-9]+\b", re.I),
    re.compile(r"\btrace_[a-z0-9]+\b", re.I),
    re.compile(r"\bevt_[a-z0-9]+\b", re.I),
    re.compile(r"\buser_[a-z0-9]+\b", re.I),
    re.compile(r"/tmp/[^\s]+"),
    re.compile(r"line \d+", re.I),
]


def _normalize_message(msg: str | None) -> str:
    if not msg:
        return ""
    text = msg.strip()
    for pat in _DYNAMIC:
        text = pat.sub("<ID>", text)
    # collapse whitespace
    text = re.sub(r"\s+", " ", text)
    return text[:500]


class FingerprintGenerator:
    def generate(self, event: Event) -> str:
        parts = [
            event.error_type or "",
            event.module or "",
            event.operation or "",
            _normalize_message(event.error_message),
        ]
        # Optionally include a short normalized stack frame
        if event.stack_trace:
            first_frame = event.stack_trace.strip().splitlines()[0][:200]
            first_frame = _normalize_message(first_frame)
            parts.append(first_frame)

        raw = "|".join(p for p in parts if p)
        if not raw.strip("|"):
            raw = f"{event.event_type}|{event.module or 'unknown'}"

        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
        label = (event.error_type or event.event_type.value if hasattr(event.event_type, "value") else str(event.event_type))[:40]
        return f"{label}:{digest}"
