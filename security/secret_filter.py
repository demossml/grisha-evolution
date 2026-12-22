"""Redact secrets from logs and LLM context (TZ §20.2)."""

from __future__ import annotations

import re
from typing import Any


_PATTERNS = [
    (re.compile(r"(?i)(api[_-]?key|apikey|api[_-]?secret)\s*[:=]\s*['\"]?([^\s'\"]+)"), r"\1=<REDACTED>"),
    (re.compile(r"(?i)(access[_-]?token|refresh[_-]?token|auth[_-]?token)\s*[:=]\s*['\"]?([^\s'\"]+)"), r"\1=<REDACTED>"),
    (re.compile(r"(?i)(password|passwd|pwd)\s*[:=]\s*['\"]?([^\s'\"]+)"), r"\1=<REDACTED>"),
    (re.compile(r"(?i)(secret|private[_-]?key)\s*[:=]\s*['\"]?([^\s'\"]+)"), r"\1=<REDACTED>"),
    (re.compile(r"(?i)bearer\s+[a-z0-9\-._~+/]+=*"), "Bearer <REDACTED>"),
    (re.compile(r"sk-[a-zA-Z0-9]{20,}"), "sk-<REDACTED>"),
    (re.compile(r"ghp_[a-zA-Z0-9]{20,}"), "ghp_<REDACTED>"),
    (re.compile(r"github_pat_[a-zA-Z0-9_]{20,}"), "github_pat_<REDACTED>"),
]


class SecretFilter:
    def redact_text(self, text: str | None) -> str:
        if not text:
            return ""
        result = text
        for pat, repl in _PATTERNS:
            result = pat.sub(repl, result)
        return result

    def redact_dict(self, data: dict[str, Any]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        sensitive_keys = {
            "password", "secret", "token", "api_key", "apikey", "authorization",
            "access_token", "refresh_token", "private_key", "cookie",
        }
        for k, v in data.items():
            if k.lower() in sensitive_keys or any(s in k.lower() for s in ("secret", "token", "password", "key")):
                out[k] = "<REDACTED>"
            elif isinstance(v, str):
                out[k] = self.redact_text(v)
            elif isinstance(v, dict):
                out[k] = self.redact_dict(v)
            elif isinstance(v, list):
                out[k] = [self.redact_dict(i) if isinstance(i, dict) else (self.redact_text(i) if isinstance(i, str) else i) for i in v]
            else:
                out[k] = v
        return out
