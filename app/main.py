"""Grisha Evolution entry point.

Independent process. If Evolution is down, Core continues to work.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import signal
from pathlib import Path

import structlog

from app.config import get_settings, ensure_dirs, CONFIG_DIR, ROOT
from app.lifecycle import EvolutionLifecycle, SystemState
from collector.event_collector import EventCollector
from bus.event_bus import EventBus
from storage.database import Database
from storage.repositories import (
    EventRepository,
    ErrorRepository,
    AnalysisRepository,
    TaskRepository,
    CooldownRepository,
)
from observers.observer import Observer
from monitors.capability_monitor import CapabilityMonitor
from monitors.performance_monitor import PerformanceMonitor
from rules.rule_engine import RuleEngine
from analysis.context_builder import ContextBuilder
from analysis.analyst import LLMAnalyst, StubLLMProvider
from analysis.manual_analyzer import ManualAnalyzer
from reports.report_generator import ReportGenerator
from reports.prompt_generator import PromptGenerator
from github.publisher import GitHubPublisher
from security.audit import AuditLog

structlog.configure(
    processors=[
        structlog.processors.TimeStamper(fmt="iso"),
        structlog.processors.add_log_level,
        structlog.processors.JSONRenderer(),
    ]
)
logger = structlog.get_logger("evolution")


class EvolutionApp:
    def __init__(self, config_path: Path | None = None) -> None:
        self.settings = get_settings(config_path)
        ensure_dirs()
        self.lifecycle = EvolutionLifecycle()
        self.db = Database(
            path=ROOT / self.settings.evolution.storage.path,
            wal=self.settings.evolution.storage.wal,
        )
        self.bus = EventBus()
        self._analysis_task: asyncio.Task | None = None
        self._retention_task: asyncio.Task | None = None
        self._stop_event = asyncio.Event()

    async def start(self) -> None:
        self.lifecycle.transition(SystemState.STARTING)
        await self.db.connect()

        # Recover jobs stuck in analyzing after previous crash
        recovered = await self.db.recover_stale_jobs()
        if recovered:
            logger.warning("evolution.recovered_stale_jobs", count=recovered)

        self.event_repo = EventRepository(self.db)
        self.error_repo = ErrorRepository(self.db)
        self.analysis_repo = AnalysisRepository(self.db)
        self.task_repo = TaskRepository(self.db)
        self.cooldown_repo = CooldownRepository(self.db)
        self.audit = AuditLog(self.db)
        self.rules = RuleEngine(CONFIG_DIR / "rules.yaml")

        evo = self.settings.evolution
        self.observer = Observer(
            self.event_repo,
            self.error_repo,
            self.analysis_repo,
            self.cooldown_repo,
            cooldown_minutes=evo.observer.cooldown_minutes,
            auto_analysis_enabled=evo.llm.automatic_analysis and evo.observer.enabled,
            redact_secrets=evo.security.redact_secrets,
        )
        self.capability = CapabilityMonitor(
            self.event_repo,
            self.task_repo,
            self.analysis_repo,
            self.cooldown_repo,
            self.db,
            auto_analysis=evo.capability_monitor.enabled and evo.llm.automatic_analysis,
        )
        self.performance = PerformanceMonitor(
            self.db,
            self.analysis_repo,
            self.cooldown_repo,
            anomaly_factor=evo.performance_monitor.anomaly_threshold_factor,
            auto_analysis=evo.performance_monitor.enabled and evo.llm.automatic_analysis,
        )

        self.context_builder = ContextBuilder(self.event_repo, self.error_repo)
        self.report_gen = ReportGenerator()
        self.prompt_gen = PromptGenerator()
        self.analyst = LLMAnalyst(
            self.event_repo,
            self.error_repo,
            self.analysis_repo,
            self.context_builder,
            self.report_gen,
            self.prompt_gen,
            self.audit,
            provider=StubLLMProvider(),
        )
        self.manual = ManualAnalyzer(self.db, self.analysis_repo, self.audit)
        self.publisher = GitHubPublisher(
            self.db,
            self.audit,
            enabled=evo.github.enabled,
            branch_prefix=evo.github.branch_prefix,
            repository=evo.github.repository,
            local_mirror=ROOT / "data" / "github_mirror",
        )

        self.bus.subscribe(self.observer.handle)
        self.bus.subscribe(self.capability.handle)
        self.bus.subscribe(self.performance.handle)

        self.collector = EventCollector(
            on_event=self.bus.publish,
            max_queue_size=evo.queue.max_size,
        )
        await self.collector.start()

        self._analysis_task = asyncio.create_task(self._analysis_loop(), name="analysis-worker")
        self._retention_task = asyncio.create_task(self._retention_loop(), name="retention-worker")

        self.lifecycle.transition(SystemState.RUNNING)
        self.lifecycle.transition(SystemState.OBSERVING)
        await self.audit.record("system_started", details={"mode": evo.mode})
        logger.info("evolution.started", version="1.0.0")

    async def stop(self) -> None:
        self.lifecycle.transition(SystemState.STOPPED)
        self._stop_event.set()
        await self.collector.stop()
        for task in (self._analysis_task, self._retention_task):
            if task:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        await self.audit.record("system_stopped")
        await self.db.close()
        logger.info("evolution.stopped")

    async def _analysis_loop(self) -> None:
        """Claim and process analysis jobs with budget and concurrency control."""
        while not self._stop_event.is_set():
            try:
                if self.lifecycle.state == SystemState.PAUSED:
                    await asyncio.sleep(2)
                    continue

                used = await self.analysis_repo.get_daily_token_usage()
                daily = self.settings.evolution.llm.token_budget.daily
                if not self.rules.within_token_budget(used, daily):
                    logger.warning("analysis.budget_exhausted", used=used, daily=daily)
                    await asyncio.sleep(30)
                    continue

                job = await self.analysis_repo.claim_next()
                if not job:
                    await asyncio.sleep(1.5)
                    continue

                self.lifecycle.transition(SystemState.ANALYZING)
                result = await self.analyst.run_job(job)

                if result and result.get("report_id"):
                    report = await self.analysis_repo.get_report(result["report_id"])
                    if report:
                        self.lifecycle.transition(SystemState.PUBLISHING)
                        await self.publisher.publish_report(
                            report_id=result["report_id"],
                            title=report.get("title") or result.get("title", "report"),
                            full_report=report.get("full_report") or "",
                            prompt=report.get("prompt") or "",
                            commit_sha=report.get("commit_sha"),
                            issue_slug=result["report_id"],
                        )

                self.lifecycle.transition(SystemState.OBSERVING)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.exception("analysis_loop.error", error=str(exc))
                self.lifecycle.transition(SystemState.DEGRADED)
                await asyncio.sleep(5)

    async def _retention_loop(self) -> None:
        """Periodic cleanup of ordinary events per retention policy (TZ §10.3)."""
        while not self._stop_event.is_set():
            try:
                await asyncio.sleep(3600)  # hourly
                days = self.settings.evolution.storage.ordinary_events_retention_days
                deleted = await self.event_repo.delete_older_than(days)
                if deleted:
                    logger.info("retention.purged_events", deleted=deleted, older_than_days=days)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.exception("retention.error", error=str(exc))
                await asyncio.sleep(60)

    async def status(self) -> dict:
        summary = await self.manual.summary(hours=24)
        used = await self.analysis_repo.get_daily_token_usage()
        return {
            "state": self.lifecycle.state.value,
            "collector": self.collector.stats,
            "observer": self.observer.stats,
            "capability": self.capability.stats,
            "performance": self.performance.stats,
            "github": self.publisher.stats,
            "last_24h": summary,
            "events_total": await self.event_repo.count(),
            "token_budget": {
                "used_today": used,
                "daily_limit": self.settings.evolution.llm.token_budget.daily,
            },
        }

    async def ingest(self, raw: dict) -> bool:
        if not self.lifecycle.is_active and self.lifecycle.state != SystemState.PAUSED:
            return False
        return await self.collector.ingest(raw)


async def _run_demo(app: EvolutionApp) -> None:
    samples = [
        {
            "event_type": "operation_error",
            "severity": "ERROR",
            "source": "grisha_core",
            "module": "report_generator",
            "operation": "create_report",
            "task_id": "task_demo_001",
            "trace_id": "trace_demo_001",
            "main_commit": "abc123def",
            "error_type": "FileGenerationError",
            "error_message": "Failed to generate report: PermissionDenied api_key=sk-secret123",
            "duration_ms": 2400,
        },
        {
            "event_type": "task_unfulfilled",
            "severity": "WARNING",
            "source": "grisha_core",
            "module": "task_executor",
            "task_id": "task_demo_002",
            "trace_id": "trace_demo_002",
            "main_commit": "abc123def",
            "metadata": {
                "status": "failed",
                "reason_category": "missing_capability",
                "user_request": "Сделай PDF-отчёт",
                "grisha_explanation": "Отсутствует функция генерации PDF",
                "missing_capability": "pdf_generation",
            },
        },
        {
            "event_type": "task_unfulfilled",
            "severity": "WARNING",
            "source": "grisha_core",
            "module": "task_executor",
            "task_id": "task_demo_002b",
            "metadata": {
                "status": "failed",
                "reason_category": "missing_capability",
                "missing_capability": "pdf_generation",
            },
        },
        {
            "event_type": "performance_metric",
            "severity": "INFO",
            "source": "grisha_core",
            "module": "model_router",
            "operation": "complete",
            "task_id": "task_demo_003",
            "metadata": {"metric_name": "model_router.complete.duration_ms", "metric_value": 1200},
        },
        {
            "event_type": "task_unfulfilled",
            "severity": "INFO",
            "source": "grisha_core",
            "module": "task_executor",
            "task_id": "task_demo_policy",
            "metadata": {
                "status": "blocked",
                "reason_category": "policy_restriction",
                "user_request": "do something restricted",
            },
        },
    ]
    for s in samples:
        ok = await app.ingest(s)
        logger.info("demo.ingested", ok=ok, type=s["event_type"])

    await asyncio.sleep(5)
    st = await app.status()
    print("\n=== Evolution status ===")
    print(json.dumps(st, indent=2, ensure_ascii=False, default=str))


async def async_main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Grisha Evolution v1.0")
    parser.add_argument("--demo", action="store_true", help="Run offline demo with sample events")
    parser.add_argument("--status", action="store_true", help="Print status and exit")
    args = parser.parse_args(argv)

    app = EvolutionApp()
    await app.start()

    if args.demo:
        await _run_demo(app)
        await app.stop()
        return 0

    if args.status:
        st = await app.status()
        print(json.dumps(st, indent=2, ensure_ascii=False, default=str))
        await app.stop()
        return 0

    loop = asyncio.get_running_loop()
    stop = asyncio.Event()

    def _signal_handler() -> None:
        stop.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _signal_handler)
        except NotImplementedError:
            pass

    logger.info("evolution.ready", msg="Waiting for events. Ctrl+C to stop.")
    await stop.wait()
    await app.stop()
    return 0


def main() -> None:
    try:
        raise SystemExit(asyncio.run(async_main()))
    except KeyboardInterrupt:
        raise SystemExit(0)


if __name__ == "__main__":
    main()
