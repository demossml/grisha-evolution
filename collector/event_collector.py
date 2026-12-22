"""Event Collector — entry point for events from Grisha Core (TZ §5).

Designed to be non-blocking and independent of Core execution path.
"""

from __future__ import annotations

import asyncio
from typing import Any, Callable, Awaitable

import structlog

from collector.event_models import Event
from collector.event_validator import EventValidator
from collector.event_normalizer import EventNormalizer

logger = structlog.get_logger(__name__)


class EventCollector:
    """
    Receives events from Core, validates, normalizes and pushes them
    onto the local Event Bus / storage pipeline.

    Critical requirement (TZ §5.4): must not block user-facing work in Core.
    """

    def __init__(
        self,
        on_event: Callable[[Event], Awaitable[None]] | None = None,
        max_queue_size: int = 10000,
    ) -> None:
        self._validator = EventValidator()
        self._normalizer = EventNormalizer()
        self._on_event = on_event
        self._queue: asyncio.Queue[Event] = asyncio.Queue(maxsize=max_queue_size)
        self._running = False
        self._worker_task: asyncio.Task | None = None
        self._received = 0
        self._dropped = 0
        self._invalid = 0
        self._handler_errors = 0

    @property
    def stats(self) -> dict[str, int]:
        return {
            "received": self._received,
            "dropped": self._dropped,
            "invalid": self._invalid,
            "queued": self._queue.qsize(),
            "handler_errors": self._handler_errors,
        }

    async def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._worker_task = asyncio.create_task(self._worker(), name="event-collector-worker")
        logger.info("event_collector.started")

    async def stop(self, drain_timeout: float = 5.0) -> None:
        """Stop accepting new work, drain remaining queue, then exit."""
        self._running = False
        if self._worker_task:
            try:
                await asyncio.wait_for(self._queue.join(), timeout=drain_timeout)
            except asyncio.TimeoutError:
                logger.warning(
                    "event_collector.drain_timeout",
                    remaining=self._queue.qsize(),
                )
            self._worker_task.cancel()
            try:
                await self._worker_task
            except asyncio.CancelledError:
                pass
            self._worker_task = None
        logger.info("event_collector.stopped", stats=self.stats)

    async def ingest(self, raw: dict[str, Any]) -> bool:
        """
        Non-blocking ingest. Returns True if accepted into the queue.
        Call this from Core (or from an adapter) — never await heavy work here.
        """
        if not self._running:
            self._dropped += 1
            return False

        ok, err = self._validator.validate(raw)
        if not ok:
            self._invalid += 1
            logger.warning(
                "event_collector.invalid",
                error=err,
                raw_keys=list(raw.keys()) if isinstance(raw, dict) else None,
            )
            return False

        try:
            event = self._normalizer.normalize(raw)
        except Exception as exc:
            self._invalid += 1
            logger.warning("event_collector.normalize_failed", error=str(exc))
            return False

        try:
            self._queue.put_nowait(event)
            self._received += 1
            return True
        except asyncio.QueueFull:
            self._dropped += 1
            logger.error("event_collector.queue_full", dropped=self._dropped)
            return False

    def ingest_sync(self, raw: dict[str, Any]) -> bool:
        """Synchronous helper for environments that cannot await.

        Safe to call from another thread when the event loop is running.
        When no loop is running, creates a temporary one for a single ingest.
        """
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return asyncio.run(self.ingest(raw))
        else:
            fut = asyncio.run_coroutine_threadsafe(self.ingest(raw), loop)
            try:
                return fut.result(timeout=2.0)
            except Exception as exc:
                logger.warning("event_collector.ingest_sync_failed", error=str(exc))
                return False

    async def _worker(self) -> None:
        while self._running or not self._queue.empty():
            try:
                event = await asyncio.wait_for(self._queue.get(), timeout=0.5)
            except asyncio.TimeoutError:
                if not self._running:
                    break
                continue
            except asyncio.CancelledError:
                break

            try:
                if self._on_event:
                    await self._on_event(event)
            except Exception as exc:
                self._handler_errors += 1
                logger.exception(
                    "event_collector.handler_error",
                    error=str(exc),
                    event_id=event.event_id,
                )
            finally:
                self._queue.task_done()
