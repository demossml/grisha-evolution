import type { EventRepository, ErrorRepository } from "../storage/repositories.js";
import { DataSanitizer } from "../security/dataSanitizer.js";

export class ContextBuilder {
  private readonly sanitizer = new DataSanitizer();

  constructor(
    private readonly eventRepo: EventRepository,
    private readonly errorRepo: ErrorRepository,
    private readonly maxChars = 12_000,
  ) {}

  buildForError(event: Record<string, unknown>, fingerprint?: string | null): string {
    const sections: Record<string, unknown> = {};
    sections.problem_summary = [
      `event_type=${event.event_type}`,
      `severity=${event.severity}`,
      `module=${event.module}`,
      `operation=${event.operation}`,
      `error_type=${event.error_type}`,
      `error_message=${event.error_message}`,
      `fingerprint=${fingerprint || event.fingerprint}`,
      `main_commit=${event.main_commit}`,
    ].join("\n");

    if (event.stack_trace) {
      sections.stack_trace = String(event.stack_trace).slice(0, 3000);
    }

    const fp = fingerprint || (event.fingerprint as string | undefined);
    if (fp) {
      const group = this.errorRepo.getByFingerprint(fp);
      if (group) {
        sections.error_group = [
          `first_seen=${group.first_seen}`,
          `last_seen=${group.last_seen}`,
          `occurrences=${group.occurrences}`,
          `status=${group.status}`,
        ].join("\n");
      }
      const related = this.eventRepo.byFingerprint(fp, 5);
      if (related.length) {
        sections.recent_occurrences = related
          .map(
            (e) =>
              `- ${e.timestamp} | ${e.module} | ${String(e.error_message ?? "").slice(0, 120)}`,
          )
          .join("\n");
      }
    }

    if (event.trace_id) {
      const traceEvents = this.eventRepo.byTrace(String(event.trace_id));
      if (traceEvents.length) {
        sections.trace_context = traceEvents
          .slice(0, 20)
          .map(
            (e) =>
              `${e.timestamp} [${e.event_type}] ${e.module}.${e.operation} sev=${e.severity} ${e.error_message ?? ""}`,
          )
          .join("\n");
      }
    }

    let text = this.sanitizer.prepareContext(sections);
    if (text.length > this.maxChars) text = text.slice(0, this.maxChars) + "\n...[truncated]";
    return text;
  }

  buildForCapability(event: Record<string, unknown>): string {
    const meta = (event.metadata as Record<string, unknown>) ?? {};
    const sections = {
      task: [
        `task_id=${event.task_id}`,
        `status=${meta.status}`,
        `reason=${meta.reason_category}`,
        `user_request=${meta.user_request}`,
        `explanation=${meta.grisha_explanation}`,
        `missing=${meta.missing_capability}`,
      ].join("\n"),
    };
    return this.sanitizer.prepareContext(sections);
  }
}
