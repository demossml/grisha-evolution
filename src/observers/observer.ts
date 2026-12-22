import type { Event } from "../collector/eventModels.js";
import { EventType, Severity } from "../collector/eventModels.js";
import { FingerprintGenerator } from "./fingerprint.js";
import type {
  EventRepository,
  ErrorRepository,
  AnalysisRepository,
  CooldownRepository,
} from "../storage/repositories.js";
import { SecretFilter } from "../security/secretFilter.js";
import { logger } from "../app/logger.js";

const ERROR_EVENT_TYPES = new Set<string>([
  EventType.OPERATION_ERROR,
  EventType.EXCEPTION,
  EventType.API_ERROR,
  EventType.NETWORK_ERROR,
  EventType.FS_ERROR,
  EventType.DB_ERROR,
  EventType.AUTH_ERROR,
  EventType.INTEGRATION_ERROR,
  EventType.TOOL_ERROR,
  EventType.MODEL_ERROR,
]);

const ERROR_SEVERITIES = new Set<string>([Severity.ERROR, Severity.CRITICAL, Severity.FATAL]);

export class Observer {
  private readonly fpGen = new FingerprintGenerator();
  private readonly secrets = new SecretFilter();
  processed = 0;
  queuedForAnalysis = 0;

  constructor(
    private readonly eventRepo: EventRepository,
    private readonly errorRepo: ErrorRepository,
    private readonly analysisRepo: AnalysisRepository,
    private readonly cooldownRepo: CooldownRepository,
    private readonly opts: {
      cooldownMinutes?: number;
      autoAnalysisEnabled?: boolean;
      redactSecrets?: boolean;
    } = {},
  ) {}

  get stats() {
    return {
      processed: this.processed,
      queued_for_analysis: this.queuedForAnalysis,
    };
  }

  async handle(event: Event): Promise<void> {
    this.processed += 1;

    if (this.opts.redactSecrets !== false) {
      if (event.error_message) event.error_message = this.secrets.redactText(event.error_message);
      if (event.stack_trace) event.stack_trace = this.secrets.redactText(event.stack_trace);
      if (event.message_text) event.message_text = this.secrets.redactText(event.message_text);
      if (event.metadata) event.metadata = this.secrets.redactDict(event.metadata);
    }

    if (!event.fingerprint && this.isErrorLike(event)) {
      event.fingerprint = this.fpGen.generate(event);
    }

    this.eventRepo.save(event);

    if (!this.isErrorLike(event)) return;

    const group = this.errorRepo.upsertFromEvent(event);
    const isNew = Boolean(group.is_new);
    const isCritical =
      event.severity === Severity.CRITICAL || event.severity === Severity.FATAL;
    const fp = event.fingerprint || "";

    if (!this.opts.autoAnalysisEnabled || !fp) return;

    const { should, reason } = this.cooldownRepo.shouldAnalyze(fp, {
      isNew,
      isCritical,
      cooldownMinutes: this.opts.cooldownMinutes ?? 60,
      occurrences: Number(group.occurrences ?? 0),
    });

    if (!should) {
      logger.debug({ msg: "observer.skipped_analysis", fingerprint: fp, reason });
      return;
    }

    const priority = isCritical ? "P0" : isNew ? "P1" : "P2";
    const analysisId = this.analysisRepo.createJob({
      triggerType: "observer_error",
      priority,
      eventId: event.event_id,
      fingerprint: fp,
    });
    if (!analysisId) {
      logger.debug({ msg: "observer.job_deduplicated", fingerprint: fp });
      return;
    }

    this.cooldownRepo.markAnalysed(fp);
    this.errorRepo.setLastAnalysis(fp, analysisId);
    this.queuedForAnalysis += 1;
    logger.info({
      msg: "observer.analysis_queued",
      analysis_id: analysisId,
      fingerprint: fp,
      reason,
      priority,
    });
  }

  private isErrorLike(event: Event): boolean {
    if (ERROR_EVENT_TYPES.has(String(event.event_type))) return true;
    if (ERROR_SEVERITIES.has(String(event.severity))) return true;
    if (event.error_type || event.error_message) return true;
    return false;
  }
}
