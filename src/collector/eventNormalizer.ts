import {
  EventSchema,
  EventType,
  Severity,
  newId,
  nowIso,
  type Event,
} from "./eventModels.js";

const KNOWN = new Set([
  "event_id",
  "event_type",
  "timestamp",
  "severity",
  "source",
  "schema_version",
  "service",
  "channel",
  "module",
  "operation",
  "task_id",
  "trace_id",
  "conversation_id",
  "turn_id",
  "message_id",
  "agent_mode",
  "provider",
  "model",
  "tool_name",
  "tokens_in",
  "tokens_out",
  "redacted",
  "truncated",
  "message_role",
  "message_text",
  "main_commit",
  "environment",
  "duration_ms",
  "error_type",
  "error_message",
  "fingerprint",
  "stack_trace",
  "metadata",
]);

export class EventNormalizer {
  normalize(raw: Record<string, unknown>): Event {
    const data: Record<string, unknown> = { ...raw };

    if (!data.event_id) data.event_id = newId("evt");
    if (!data.timestamp) data.timestamp = nowIso();
    if (typeof data.timestamp === "string" && data.timestamp.endsWith("Z") === false) {
      try {
        data.timestamp = new Date(data.timestamp as string).toISOString();
      } catch {
        data.timestamp = nowIso();
      }
    }

    if (typeof data.event_type === "string" && !(data.event_type in EventType) && !Object.values(EventType).includes(data.event_type as EventType)) {
      // keep as-is if already a valid value string; only force CUSTOM when unknown enum key
      const vals = Object.values(EventType) as string[];
      if (!vals.includes(data.event_type)) data.event_type = EventType.CUSTOM;
    }

    if (typeof data.severity === "string") {
      const sevVals = Object.values(Severity) as string[];
      if (!sevVals.includes(data.severity)) data.severity = Severity.INFO;
    } else if (data.severity == null) {
      data.severity = Severity.INFO;
    }

    if (!data.source) data.source = "grisha_core";

    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (!KNOWN.has(k)) extra[k] = v;
    }
    for (const k of Object.keys(extra)) delete data[k];

    const meta =
      data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
        ? { ...(data.metadata as Record<string, unknown>) }
        : {};
    Object.assign(meta, extra);
    data.metadata = meta;

    const parsed = EventSchema.parse(data);
    return parsed as Event;
  }
}
