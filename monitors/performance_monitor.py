"""Performance Monitor — track latency, tokens, tool calls (TZ §8).

Uses Welford online mean/variance in SQLite baselines so anomalies survive restarts
and do not rely solely on in-memory history.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from uuid import uuid4

import structlog

from collector.event_models import Event, EventType
from storage.database import Database
from storage.repositories import AnalysisRepository, CooldownRepository

logger = structlog.get_logger(__name__)


class PerformanceMonitor:
    def __init__(
        self,
        db: Database,
        analysis_repo: AnalysisRepository,
        cooldown_repo: CooldownRepository,
        *,
        anomaly_factor: float = 2.5,
        min_samples: int = 5,
        auto_analysis: bool = True,
        cooldown_minutes: int = 60,
    ) -> None:
        self.db = db
        self.analysis_repo = analysis_repo
        self.cooldown_repo = cooldown_repo
        self.anomaly_factor = anomaly_factor
        self.min_samples = min_samples
        self.auto_analysis = auto_analysis
        self.cooldown_minutes = cooldown_minutes
        self._anomalies = 0

    @property
    def stats(self) -> dict:
        return {"anomalies_detected": self._anomalies}

    async def handle(self, event: Event) -> None:
        if event.event_type == EventType.PERFORMANCE_METRIC:
            name = event.metadata.get("metric_name") or event.operation or "unknown"
            value = event.metadata.get("metric_value")
            if value is None and event.duration_ms is not None:
                value = float(event.duration_ms)
                name = name if name != "unknown" else "duration_ms"
            if value is not None:
                await self._record(str(name), float(value), event)
            return

        # Capture duration only from successful / neutral operational events
        # to avoid biasing baselines with error-path latency.
        if (
            event.duration_ms is not None
            and event.operation
            and event.event_type
            not in (
                EventType.OPERATION_ERROR,
                EventType.EXCEPTION,
                EventType.API_ERROR,
                EventType.TOOL_ERROR,
                EventType.MODEL_ERROR,
            )
        ):
            key = f"{event.module or 'core'}.{event.operation}.duration_ms"
            await self._record(key, float(event.duration_ms), event)

        if event.event_type == EventType.TOKEN_USAGE:
            tokens = event.metadata.get("total_tokens") or event.metadata.get("tokens")
            if tokens is not None:
                await self._record("tokens.total", float(tokens), event)

    async def _record(self, name: str, value: float, event: Event) -> None:
        mid = f"met_{uuid4().hex[:12]}"
        ts = event.timestamp.isoformat() if hasattr(event.timestamp, "isoformat") else str(event.timestamp)
        await self.db.execute_write(
            """
            INSERT INTO performance_metrics
            (metric_id, task_id, metric_name, metric_value, timestamp, metadata)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                mid,
                event.task_id,
                name,
                value,
                ts,
                json.dumps(event.metadata or {}, ensure_ascii=False, default=str),
            ),
        )

        # Welford online update
        mean, count = await self._update_baseline(name, value)
        if not self.auto_analysis or count < self.min_samples or mean <= 0:
            return

        if value <= mean * self.anomaly_factor:
            return

        fp = f"perf:{name}"
        should, reason = await self.cooldown_repo.should_analyze(
            fp,
            is_new=False,
            is_critical=False,
            cooldown_minutes=self.cooldown_minutes,
        )
        if not should:
            logger.debug("performance_monitor.skipped", metric=name, reason=reason)
            return

        analysis_id = await self.analysis_repo.create_job(
            trigger_type="performance_anomaly",
            priority="P4",
            event_id=event.event_id,
            fingerprint=fp,
        )
        if analysis_id is None:
            return

        await self.cooldown_repo.mark_analysed(fp)
        self._anomalies += 1
        logger.warning(
            "performance_monitor.anomaly",
            metric=name,
            value=value,
            mean=round(mean, 2),
            factor=round(value / mean, 2),
            samples=count,
            analysis_id=analysis_id,
        )

    async def _update_baseline(self, name: str, value: float) -> tuple[float, int]:
        """Welford algorithm: returns (mean, count) after update."""

        async def _tx(conn) -> tuple[float, int]:
            cur = await conn.execute(
                "SELECT sample_count, mean_value, m2 FROM performance_baselines WHERE metric_name = ?",
                (name,),
            )
            row = await cur.fetchone()
            now = datetime.now(timezone.utc).isoformat()
            if row is None:
                await conn.execute(
                    """
                    INSERT INTO performance_baselines (metric_name, sample_count, mean_value, m2, updated_at)
                    VALUES (?, 1, ?, 0, ?)
                    """,
                    (name, value, now),
                )
                return value, 1

            n = int(row["sample_count"]) + 1
            mean = float(row["mean_value"])
            m2 = float(row["m2"])
            delta = value - mean
            mean += delta / n
            delta2 = value - mean
            m2 += delta * delta2
            await conn.execute(
                """
                UPDATE performance_baselines
                SET sample_count = ?, mean_value = ?, m2 = ?, updated_at = ?
                WHERE metric_name = ?
                """,
                (n, mean, m2, now, name),
            )
            return mean, n

        return await self.db.run_in_transaction(_tx)
