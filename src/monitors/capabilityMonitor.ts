import type { Event } from "../collector/eventModels.js";
import {
  EventType,
  TaskStatus,
  ReasonCategory,
  nowIso,
  newId,
} from "../collector/eventModels.js";
import type {
  EventRepository,
  TaskRepository,
  AnalysisRepository,
  CooldownRepository,
} from "../storage/repositories.js";
import type { Database } from "../storage/database.js";
import { SecretFilter } from "../security/secretFilter.js";
import { logger } from "../app/logger.js";

const UNFULFILLED = new Set<string>([
  TaskStatus.FAILED,
  TaskStatus.PARTIAL,
  TaskStatus.BLOCKED,
]);

const ANALYSIS_REASONS = new Set<string>([
  ReasonCategory.MISSING_CAPABILITY,
  ReasonCategory.MISSING_TOOL,
  ReasonCategory.MISSING_INTEGRATION,
  ReasonCategory.ARCHITECTURE_LIMITATION,
  ReasonCategory.MODEL_LIMITATION,
]);

const NON_ACTIONABLE = new Set<string>([
  ReasonCategory.POLICY_RESTRICTION,
  ReasonCategory.USER_CONFIRMATION_REQUIRED,
  ReasonCategory.MISSING_DATA,
  ReasonCategory.INSUFFICIENT_CONTEXT,
  ReasonCategory.MISSING_PERMISSION,
]);

export class CapabilityMonitor {
  private readonly secrets = new SecretFilter();
  detected = 0;

  constructor(
    private readonly _eventRepo: EventRepository,
    private readonly taskRepo: TaskRepository,
    private readonly analysisRepo: AnalysisRepository,
    private readonly cooldownRepo: CooldownRepository,
    private readonly db: Database,
    private readonly opts: { autoAnalysis?: boolean; cooldownMinutes?: number } = {},
  ) {}

  get stats() {
    return { capability_issues_detected: this.detected };
  }

  async handle(event: Event): Promise<void> {
    const et = String(event.event_type);
    if (
      et !== EventType.TASK_UNFULFILLED &&
      et !== EventType.TASK_FAILED &&
      et !== EventType.TASK_PARTIAL &&
      et !== EventType.TASK_BLOCKED
    ) {
      return;
    }

    let statusRaw = (event.metadata?.status as string | undefined) ?? null;
    if (!statusRaw && et !== EventType.TASK_UNFULFILLED) {
      statusRaw = et.replace("task_", "");
    }
    const status = (Object.values(TaskStatus) as string[]).includes(statusRaw ?? "")
      ? (statusRaw as TaskStatus)
      : TaskStatus.FAILED;

    const reasonRaw = (event.metadata?.reason_category as string) ?? "unknown";
    const reason = (Object.values(ReasonCategory) as string[]).includes(reasonRaw)
      ? (reasonRaw as ReasonCategory)
      : ReasonCategory.UNKNOWN;

    const userRequest = this.secrets.redactText(
      (event.metadata?.user_request as string) ?? "",
    );
    const explanation = this.secrets.redactText(
      (event.metadata?.grisha_explanation as string) ?? "",
    );
    const meta = this.secrets.redactDict({ ...(event.metadata ?? {}) });
    if (userRequest) meta.user_request = userRequest;
    if (explanation) meta.grisha_explanation = explanation;

    const taskId = event.task_id || event.event_id;
    this.taskRepo.upsert(taskId, {
      status,
      reason_category: reason,
      user_request_reference: userRequest || null,
      main_commit: event.main_commit ?? null,
      duration_ms: event.duration_ms ?? null,
      metadata: JSON.stringify(meta),
    });

    const capName =
      (event.metadata?.missing_capability as string) ||
      (event.metadata?.missing_tool as string) ||
      (ANALYSIS_REASONS.has(reason) ? reason : null);

    if (capName) this.upsertCapability(String(capName), reason);
    this.detected += 1;

    if (!this.opts.autoAnalysis) return;
    if (NON_ACTIONABLE.has(reason)) {
      logger.debug({ msg: "capability_monitor.non_actionable", reason });
      return;
    }
    if (!UNFULFILLED.has(status) || !ANALYSIS_REASONS.has(reason) || !capName) return;

    const fp = `cap:${capName}`;
    let { should, reason: reasonTxt } = this.cooldownRepo.shouldAnalyze(fp, {
      isNew: false,
      isCritical: false,
      cooldownMinutes: this.opts.cooldownMinutes ?? 120,
    });

    const existing = this.db.get<{ occurrences: number; last_analysis_id: string | null }>(
      "SELECT occurrences, last_analysis_id FROM capabilities WHERE name = ?",
      [capName],
    );
    if (existing && Number(existing.occurrences) <= 1 && !existing.last_analysis_id) {
      should = true;
      reasonTxt = "first_capability_detection";
    }

    if (!should) {
      logger.debug({ msg: "capability_monitor.skipped", capability: capName, reason: reasonTxt });
      return;
    }

    const analysisId = this.analysisRepo.createJob({
      triggerType: "capability_gap",
      priority: "P3",
      eventId: event.event_id,
      fingerprint: fp,
    });
    if (!analysisId) return;

    this.cooldownRepo.markAnalysed(fp);
    this.db.execute(
      "UPDATE capabilities SET last_analysis_id = ?, last_analysis_at = ? WHERE name = ?",
      [analysisId, nowIso(), capName],
    );
    logger.info({
      msg: "capability_monitor.analysis_queued",
      analysis_id: analysisId,
      capability: capName,
      status,
      reason,
    });
  }

  private upsertCapability(name: string, category: string): void {
    const now = nowIso();
    this.db.transaction(() => {
      const existing = this.db.get("SELECT capability_id FROM capabilities WHERE name = ?", [
        name,
      ]);
      if (existing) {
        this.db.execute(
          "UPDATE capabilities SET last_detected = ?, occurrences = occurrences + 1 WHERE name = ?",
          [now, name],
        );
      } else {
        this.db.execute(
          `INSERT INTO capabilities
           (capability_id, name, category, status, first_detected, last_detected, occurrences)
           VALUES (?, ?, ?, 'detected', ?, ?, 1)`,
          [newId("cap"), name, category, now, now],
        );
      }
    });
  }
}
