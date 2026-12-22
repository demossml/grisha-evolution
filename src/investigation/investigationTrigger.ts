import type { Event } from "../collector/eventModels.js";
import { EventType, Severity } from "../collector/eventModels.js";
import type { InvestigationRepository } from "./investigationRepository.js";
import type { AuditLog } from "../security/audit.js";
import { logger } from "../app/logger.js";

const ERROR_EVENT_TYPES: Record<string, true> = {
  [EventType.OPERATION_ERROR]: true,
  [EventType.EXCEPTION]: true,
  [EventType.API_ERROR]: true,
  [EventType.NETWORK_ERROR]: true,
  [EventType.FS_ERROR]: true,
  [EventType.DB_ERROR]: true,
  [EventType.AUTH_ERROR]: true,
  [EventType.INTEGRATION_ERROR]: true,
  [EventType.TOOL_ERROR]: true,
  [EventType.MODEL_ERROR]: true,
  [EventType.ERROR]: true,
  [EventType.TOOL_CALL_FAILED]: true,
  [EventType.TURN_EMPTY_RESPONSE]: true,
};

const EXPECTED_ERROR_PATTERN =
  /(validation|invalid_input|bad_request|schema_error|invalid_argument|missing_required|permission_denied|tool_not_allowed_by_plan|forbidden_tool)/i;

function isErrorLike(event: Event): boolean {
  if (ERROR_EVENT_TYPES[String(event.event_type)]) return true;
  if (event.severity === Severity.ERROR || event.severity === Severity.CRITICAL || event.severity === Severity.FATAL) return true;
  return Boolean(event.error_type || event.error_message);
}

function isExpectedValidationError(event: Event): boolean {
  const text = [event.event_type, event.error_type, event.error_message].filter(Boolean).join(" ");
  return EXPECTED_ERROR_PATTERN.test(text);
}

export interface InvestigationTriggerOptions {
  autoInvestigate?: boolean;
  cooldownMinutes?: number;
  maxConcurrent?: number;
  maxTokens?: number;
  timeoutSeconds?: number;
}

export class InvestigationTrigger {
  private readonly autoInvestigate: boolean;
  private readonly cooldownMinutes: number;
  private readonly maxConcurrent: number;
  private readonly maxTokens: number;
  private readonly timeoutSeconds: number;

  constructor(
    private readonly investigationRepo: InvestigationRepository,
    private readonly audit: AuditLog,
    opts: InvestigationTriggerOptions = {},
  ) {
    this.autoInvestigate = opts.autoInvestigate !== false;
    this.cooldownMinutes = opts.cooldownMinutes ?? 60;
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 1);
    this.maxTokens = opts.maxTokens ?? 8000;
    this.timeoutSeconds = opts.timeoutSeconds ?? 120;
  }

  handle(event: Event): void {
    if (!this.autoInvestigate) return;
    if (!isErrorLike(event)) return;
    if (isExpectedValidationError(event)) {
      logger.debug({ msg: "investigation_trigger.skipped_expected_error", event_id: event.event_id });
      return;
    }
    const fingerprint = event.fingerprint || `${event.event_type}:${event.module ?? "core"}:${event.error_type ?? "error"}`;
    if (!this.investigationRepo.canAutoInvestigate(fingerprint, this.cooldownMinutes)) {
      logger.debug({ msg: "investigation_trigger.cooldown", fingerprint });
      return;
    }
    if (this.investigationRepo.activeCount() >= this.maxConcurrent) {
      logger.warn({ msg: "investigation_trigger.max_concurrent", fingerprint, max: this.maxConcurrent });
      return;
    }
    const message = (event.error_message ?? event.error_type ?? event.event_type ?? "error").slice(0, 300);
    const created = this.investigationRepo.create({
      trigger: "error",
      question: `Автоматическое расследование ошибки ${fingerprint}: ${message}`,
      scope: { kind: "error", fingerprint },
      context: {
        event_id: event.event_id,
        turn_id: event.turn_id ?? null,
        conversation_id: event.conversation_id ?? null,
        trace_id: event.trace_id ?? null,
        module: event.module ?? null,
        error_type: event.error_type ?? null,
        main_commit: (event as unknown as Record<string, unknown>).main_commit ?? null,
      },
      budget: { max_tokens: this.maxTokens, timeout_seconds: this.timeoutSeconds },
      fingerprint,
    });
    this.investigationRepo.markAutoInvestigated(fingerprint);
    this.audit.record("investigation.auto_created", {
      details: { investigation_id: created.investigation_id, fingerprint, event_id: event.event_id },
    });
    logger.info({
      msg: "investigation_trigger.auto_created",
      investigation_id: created.investigation_id,
      fingerprint,
      event_id: event.event_id,
    });
  }
}
