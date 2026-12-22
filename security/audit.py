"""Audit log for all Evolution actions (TZ §20.5)."""

from __future__ import annotations

import json
from typing import Any

from storage.database import Database


class AuditLog:
    def __init__(self, db: Database) -> None:
        self.db = db

    async def record(
        self,
        action: str,
        *,
        actor: str = "evolution",
        details: dict[str, Any] | str | None = None,
        success: bool = True,
    ) -> None:
        detail_str = (
            json.dumps(details, ensure_ascii=False, default=str)
            if isinstance(details, dict)
            else details
        )
        await self.db.execute(
            "INSERT INTO audit_log (action, actor, details, success) VALUES (?, ?, ?, ?)",
            (action, actor, detail_str, 1 if success else 0),
        )
        await self.db.commit()
