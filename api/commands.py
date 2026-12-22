"""Command interface for owner (TZ §26).

These can be wired into Grisha's command router or called via CLI.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from app.main import EvolutionApp


async def handle_command(app: "EvolutionApp", command: str, args: list[str] | None = None) -> dict[str, Any]:
    args = args or []
    cmd = command.lower().strip()

    if cmd in ("status", "/evolution status"):
        return await app.status()

    if cmd in ("pause", "/evolution pause"):
        app.lifecycle.pause()
        return {"state": app.lifecycle.state.value}

    if cmd in ("resume", "/evolution resume"):
        app.lifecycle.resume()
        return {"state": app.lifecycle.state.value}

    if cmd.startswith("analyze") or cmd.startswith("/evolution analyze"):
        parts = cmd.replace("/evolution analyze", "analyze").split()
        kind = parts[1] if len(parts) > 1 else "comprehensive"
        hours = 24
        if "24h" in args or "last" in parts:
            hours = 24
        if "7d" in args or (len(parts) > 2 and "7d" in parts[2]):
            hours = 24 * 7
        analysis_id = await app.manual.request(kind, hours=hours)
        return {"analysis_id": analysis_id, "kind": kind}

    if cmd in ("budget", "/evolution budget"):
        used = await app.analysis_repo.get_daily_token_usage()
        daily = app.settings.evolution.llm.token_budget.daily
        return {"used_today": used, "daily_limit": daily, "remaining": max(0, daily - used)}

    if cmd in ("queue", "/evolution queue"):
        jobs = await app.analysis_repo.list_queued(limit=20)
        return {"queued": jobs}

    return {"error": f"unknown command: {command}"}
