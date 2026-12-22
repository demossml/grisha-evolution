"""Integration tests for the full Evolution pipeline (offline)."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
import pytest_asyncio

from app.main import EvolutionApp


@pytest_asyncio.fixture
async def app(tmp_path: Path):
    cfg = tmp_path / "evolution.yaml"
    db_path = tmp_path / "test.db"
    cfg.write_text(
        f"""
evolution:
  enabled: true
  mode: observer
  llm:
    enabled: true
    automatic_analysis: true
    token_budget:
      daily: 100000
  storage:
    path: "{db_path.as_posix()}"
    wal: true
  github:
    enabled: false
  security:
    redact_secrets: true
  observer:
    cooldown_minutes: 60
""",
        encoding="utf-8",
    )
    application = EvolutionApp(config_path=cfg)
    application.db.path = db_path
    await application.start()
    yield application
    await application.stop()


@pytest.mark.asyncio
async def test_error_triggers_analysis_and_redacts_secrets(app: EvolutionApp):
    ok = await app.ingest({
        "event_type": "operation_error",
        "severity": "ERROR",
        "source": "grisha_core",
        "module": "report_generator",
        "operation": "create_report",
        "error_type": "FileGenerationError",
        "error_message": "boom api_key=sk-supersecretvalue123456",
        "task_id": "t1",
        "trace_id": "tr1",
        "main_commit": "deadbeef",
    })
    assert ok
    await asyncio.sleep(3)

    count = await app.event_repo.count()
    assert count >= 1
    rows = await app.db.fetchall("SELECT payload FROM events ORDER BY created_at DESC LIMIT 1")
    payload = rows[0]["payload"]
    assert "sk-supersecretvalue123456" not in payload
    assert "REDACTED" in payload or "sk-<REDACTED>" in payload

    jobs = await app.db.fetchall("SELECT * FROM analysis_jobs")
    assert len(jobs) >= 1


@pytest.mark.asyncio
async def test_capability_gap_dedup(app: EvolutionApp):
    for i in range(5):
        await app.ingest({
            "event_type": "task_unfulfilled",
            "severity": "WARNING",
            "source": "grisha_core",
            "module": "executor",
            "task_id": f"t_cap_{i}",
            "metadata": {
                "status": "failed",
                "reason_category": "missing_capability",
                "missing_capability": "xlsx_export",
            },
        })
    await asyncio.sleep(3)

    jobs = await app.db.fetchall(
        "SELECT * FROM analysis_jobs WHERE fingerprint = ?",
        ("cap:xlsx_export",),
    )
    assert len(jobs) == 1

    caps = await app.db.fetchall(
        "SELECT occurrences FROM capabilities WHERE name = ?",
        ("xlsx_export",),
    )
    assert caps and int(caps[0]["occurrences"]) == 5


@pytest.mark.asyncio
async def test_policy_restriction_not_analysed(app: EvolutionApp):
    await app.ingest({
        "event_type": "task_unfulfilled",
        "severity": "INFO",
        "source": "grisha_core",
        "module": "executor",
        "task_id": "t_policy",
        "metadata": {
            "status": "blocked",
            "reason_category": "policy_restriction",
        },
    })
    await asyncio.sleep(2)
    jobs = await app.db.fetchall(
        "SELECT * FROM analysis_jobs WHERE trigger_type = 'capability_gap'"
    )
    assert len(jobs) == 0


@pytest.mark.asyncio
async def test_duplicate_error_respects_cooldown(app: EvolutionApp):
    payload = {
        "event_type": "operation_error",
        "severity": "ERROR",
        "source": "grisha_core",
        "module": "api",
        "operation": "call",
        "error_type": "Timeout",
        "error_message": "upstream timeout",
        "task_id": "t_dup",
    }
    await app.ingest(payload)
    await asyncio.sleep(2)
    await app.ingest({**payload, "task_id": "t_dup2"})
    await asyncio.sleep(2)

    jobs = await app.db.fetchall(
        "SELECT * FROM analysis_jobs WHERE trigger_type = 'observer_error'"
    )
    assert len(jobs) == 1


@pytest.mark.asyncio
async def test_status_endpoint(app: EvolutionApp):
    st = await app.status()
    assert st["state"] in ("OBSERVING", "ANALYZING", "PUBLISHING", "RUNNING")
    assert "collector" in st
    assert "token_budget" in st
