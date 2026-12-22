import { EVENT_TYPE_VALUES, SEVERITY_VALUES, type Event, Severity } from "./eventModels.js";

export class EventValidator {
  readonly requiredFields = ["event_type", "source"] as const;

  validate(raw: unknown): { ok: true } | { ok: false; error: string } {
    if (!raw || typeof raw !== "object") {
      return { ok: false, error: "event must be an object" };
    }
    const obj = raw as Record<string, unknown>;
    for (const field of this.requiredFields) {
      if (!(field in obj) || obj[field] == null || obj[field] === "") {
        return { ok: false, error: `missing required field: ${field}` };
      }
    }
    if (!EVENT_TYPE_VALUES.has(String(obj.event_type))) {
      return { ok: false, error: `invalid event_type: ${obj.event_type}` };
    }
    if (obj.severity != null && !SEVERITY_VALUES.has(String(obj.severity))) {
      return { ok: false, error: `invalid severity: ${obj.severity}` };
    }
    return { ok: true };
  }

  isCritical(event: Event): boolean {
    return event.severity === Severity.CRITICAL || event.severity === Severity.FATAL;
  }
}
