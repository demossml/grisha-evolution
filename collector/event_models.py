"""Standardized event models for Grisha Evolution (TZ §5.3, §7)."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Any
from uuid import uuid4

from pydantic import BaseModel, Field


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _new_id(prefix: str = "evt") -> str:
    return f"{prefix}_{uuid4().hex[:12]}"


class Severity(str, Enum):
    DEBUG = "DEBUG"
    INFO = "INFO"
    NOTICE = "NOTICE"
    WARNING = "WARNING"
    ERROR = "ERROR"
    CRITICAL = "CRITICAL"
    FATAL = "FATAL"


class EventType(str, Enum):
    # Technical
    OPERATION_ERROR = "operation_error"
    EXCEPTION = "exception"
    API_ERROR = "api_error"
    NETWORK_ERROR = "network_error"
    FS_ERROR = "fs_error"
    DB_ERROR = "db_error"
    AUTH_ERROR = "auth_error"
    INTEGRATION_ERROR = "integration_error"
    TOOL_ERROR = "tool_error"
    MODEL_ERROR = "model_error"
    # Task lifecycle
    TASK_STARTED = "task_started"
    TASK_COMPLETED = "task_completed"
    TASK_PARTIAL = "task_partial"
    TASK_FAILED = "task_failed"
    TASK_BLOCKED = "task_blocked"
    TASK_RETRY = "task_retry"
    TASK_CANCELLED = "task_cancelled"
    TASK_UNFULFILLED = "task_unfulfilled"
    # Resources
    PERFORMANCE_METRIC = "performance_metric"
    TOKEN_USAGE = "token_usage"
    # Architecture / other
    MODULE_INTERACTION = "module_interaction"
    AGENT_CALL = "agent_call"
    TOOL_CALL = "tool_call"
    AUTOMATION_RUN = "automation_run"
    STATE_CHANGE = "state_change"
    CUSTOM = "custom"


class TaskStatus(str, Enum):
    SUCCESS = "success"
    PARTIAL = "partial"
    FAILED = "failed"
    BLOCKED = "blocked"


class ReasonCategory(str, Enum):
    MISSING_CAPABILITY = "missing_capability"
    MISSING_TOOL = "missing_tool"
    MISSING_INTEGRATION = "missing_integration"
    MISSING_PERMISSION = "missing_permission"
    MISSING_DATA = "missing_data"
    INSUFFICIENT_CONTEXT = "insufficient_context"
    MODEL_LIMITATION = "model_limitation"
    ARCHITECTURE_LIMITATION = "architecture_limitation"
    EXECUTION_FAILURE = "execution_failure"
    EXTERNAL_SERVICE_FAILURE = "external_service_failure"
    USER_CONFIRMATION_REQUIRED = "user_confirmation_required"
    POLICY_RESTRICTION = "policy_restriction"
    UNKNOWN = "unknown"


class Event(BaseModel):
    """Canonical event contract (TZ §5.3). Extensible via metadata."""

    event_id: str = Field(default_factory=lambda: _new_id("evt"))
    event_type: EventType
    timestamp: datetime = Field(default_factory=_now)
    severity: Severity = Severity.INFO
    source: str = "grisha_core"
    module: str | None = None
    operation: str | None = None
    task_id: str | None = None
    trace_id: str | None = None
    main_commit: str | None = None
    environment: str = "development"
    duration_ms: int | None = None
    error_type: str | None = None
    error_message: str | None = None
    fingerprint: str | None = None
    stack_trace: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)

    model_config = {"extra": "allow"}


class TaskUnfulfilledEvent(BaseModel):
    """Contract for capability / task failure events (TZ §7.4)."""

    event_type: EventType = EventType.TASK_UNFULFILLED
    event_id: str = Field(default_factory=lambda: _new_id("evt"))
    task_id: str
    user_request: str | None = None
    status: TaskStatus
    reason_category: ReasonCategory = ReasonCategory.UNKNOWN
    grisha_explanation: str | None = None
    attempted_actions: list[str] = Field(default_factory=list)
    missing_capability: str | None = None
    missing_tool: str | None = None
    trace_id: str | None = None
    main_commit: str | None = None
    timestamp: datetime = Field(default_factory=_now)
    metadata: dict[str, Any] = Field(default_factory=dict)


class PerformanceMetric(BaseModel):
    metric_id: str = Field(default_factory=lambda: _new_id("met"))
    task_id: str | None = None
    metric_name: str
    metric_value: float
    unit: str | None = None
    timestamp: datetime = Field(default_factory=_now)
    metadata: dict[str, Any] = Field(default_factory=dict)
