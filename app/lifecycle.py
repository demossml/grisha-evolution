"""Evolution lifecycle & system states (TZ §25)."""

from __future__ import annotations

from enum import Enum

import structlog

logger = structlog.get_logger(__name__)


class SystemState(str, Enum):
    STARTING = "STARTING"
    RUNNING = "RUNNING"
    OBSERVING = "OBSERVING"
    ANALYZING = "ANALYZING"
    PUBLISHING = "PUBLISHING"
    DEGRADED = "DEGRADED"
    PAUSED = "PAUSED"
    STOPPED = "STOPPED"
    ERROR = "ERROR"


class EvolutionLifecycle:
    def __init__(self) -> None:
        self.state = SystemState.STOPPED
        self._previous = SystemState.STOPPED

    def transition(self, new_state: SystemState) -> None:
        self._previous = self.state
        self.state = new_state
        logger.info("lifecycle.transition", from_state=self._previous.value, to_state=new_state.value)

    def pause(self) -> None:
        if self.state not in (SystemState.STOPPED, SystemState.ERROR):
            self.transition(SystemState.PAUSED)

    def resume(self) -> None:
        if self.state == SystemState.PAUSED:
            self.transition(SystemState.RUNNING)

    @property
    def is_active(self) -> bool:
        return self.state in (
            SystemState.RUNNING,
            SystemState.OBSERVING,
            SystemState.ANALYZING,
            SystemState.PUBLISHING,
        )
