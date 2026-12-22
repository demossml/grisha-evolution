"""Local Event Bus — in-process fan-out (TZ §3)."""

from __future__ import annotations

import asyncio
from typing import Awaitable, Callable

import structlog

from collector.event_models import Event

logger = structlog.get_logger(__name__)

Handler = Callable[[Event], Awaitable[None]]


class EventBus:
    def __init__(self) -> None:
        self._handlers: list[Handler] = []
        self._lock = asyncio.Lock()

    def subscribe(self, handler: Handler) -> None:
        self._handlers.append(handler)

    def unsubscribe(self, handler: Handler) -> None:
        self._handlers = [h for h in self._handlers if h is not handler]

    async def publish(self, event: Event) -> None:
        handlers = list(self._handlers)
        if not handlers:
            return
        results = await asyncio.gather(
            *[self._safe_call(h, event) for h in handlers],
            return_exceptions=True,
        )
        for r in results:
            if isinstance(r, Exception):
                logger.exception("event_bus.handler_error", error=str(r))

    async def _safe_call(self, handler: Handler, event: Event) -> None:
        try:
            await handler(event)
        except Exception as exc:
            logger.exception(
                "event_bus.handler_failed",
                handler=getattr(handler, "__name__", str(handler)),
                error=str(exc),
                event_id=event.event_id,
            )
            raise
