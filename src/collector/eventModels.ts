import { z } from "zod";
import { randomBytes } from "node:crypto";

export const Severity = {
  DEBUG: "DEBUG",
  INFO: "INFO",
  NOTICE: "NOTICE",
  WARNING: "WARNING",
  ERROR: "ERROR",
  CRITICAL: "CRITICAL",
  FATAL: "FATAL",
} as const;
export type Severity = (typeof Severity)[keyof typeof Severity];

export const EventType = {
  OPERATION_ERROR: "operation_error",
  EXCEPTION: "exception",
  API_ERROR: "api_error",
  NETWORK_ERROR: "network_error",
  FS_ERROR: "fs_error",
  DB_ERROR: "db_error",
  AUTH_ERROR: "auth_error",
  INTEGRATION_ERROR: "integration_error",
  TOOL_ERROR: "tool_error",
  MODEL_ERROR: "model_error",
  TASK_STARTED: "task_started",
  TASK_COMPLETED: "task_completed",
  TASK_PARTIAL: "task_partial",
  TASK_FAILED: "task_failed",
  TASK_BLOCKED: "task_blocked",
  TASK_RETRY: "task_retry",
  TASK_CANCELLED: "task_cancelled",
  TASK_UNFULFILLED: "task_unfulfilled",
  PERFORMANCE_METRIC: "performance_metric",
  TOKEN_USAGE: "token_usage",
  MODULE_INTERACTION: "module_interaction",
  AGENT_CALL: "agent_call",
  TOOL_CALL: "tool_call",
  AUTOMATION_RUN: "automation_run",
  STATE_CHANGE: "state_change",
  CUSTOM: "custom",
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

export const TaskStatus = {
  SUCCESS: "success",
  PARTIAL: "partial",
  FAILED: "failed",
  BLOCKED: "blocked",
} as const;
export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus];

export const ReasonCategory = {
  MISSING_CAPABILITY: "missing_capability",
  MISSING_TOOL: "missing_tool",
  MISSING_INTEGRATION: "missing_integration",
  MISSING_PERMISSION: "missing_permission",
  MISSING_DATA: "missing_data",
  INSUFFICIENT_CONTEXT: "insufficient_context",
  MODEL_LIMITATION: "model_limitation",
  ARCHITECTURE_LIMITATION: "architecture_limitation",
  EXECUTION_FAILURE: "execution_failure",
  EXTERNAL_SERVICE_FAILURE: "external_service_failure",
  USER_CONFIRMATION_REQUIRED: "user_confirmation_required",
  POLICY_RESTRICTION: "policy_restriction",
  UNKNOWN: "unknown",
} as const;
export type ReasonCategory = (typeof ReasonCategory)[keyof typeof ReasonCategory];

export function newId(prefix = "evt"): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export const EventSchema = z
  .object({
    event_id: z.string().default(() => newId("evt")),
    event_type: z.string(),
    timestamp: z.string().default(() => nowIso()),
    severity: z.string().default(Severity.INFO),
    source: z.string().default("grisha_core"),
    module: z.string().nullable().optional(),
    operation: z.string().nullable().optional(),
    task_id: z.string().nullable().optional(),
    trace_id: z.string().nullable().optional(),
    main_commit: z.string().nullable().optional(),
    environment: z.string().default("development"),
    duration_ms: z.number().nullable().optional(),
    error_type: z.string().nullable().optional(),
    error_message: z.string().nullable().optional(),
    fingerprint: z.string().nullable().optional(),
    stack_trace: z.string().nullable().optional(),
    metadata: z.record(z.unknown()).default({}),
  })
  .passthrough();

export type Event = z.infer<typeof EventSchema> & {
  event_type: EventType | string;
  severity: Severity | string;
  metadata: Record<string, unknown>;
};

export const EVENT_TYPE_VALUES = new Set<string>(Object.values(EventType));
export const SEVERITY_VALUES = new Set<string>(Object.values(Severity));
