import type { Database } from "../storage/database.js";
import type { AnalysisRepository } from "../storage/repositories.js";
import type { AuditLog } from "../security/audit.js";
import { logger } from "../app/logger.js";

const SUPPORTED = new Set([
  "errors",
  "capabilities",
  "performance",
  "tokens",
  "architecture",
  "comprehensive",
  "last",
]);

export class ManualAnalyzer {
  constructor(
    private readonly db: Database,
    private readonly analysisRepo: AnalysisRepository,
    private readonly audit: AuditLog,
  ) {}

  request(kind: string, opts: { hours?: number; days?: number } = {}): string {
    if (!SUPPORTED.has(kind) && !kind.startsWith("last")) {
      throw new Error(`Unsupported analysis kind: ${kind}`);
    }
    const hours = opts.hours ?? (opts.days ? opts.days * 24 : 24);
    const period = `last_${hours}h`;
    const analysisId = this.analysisRepo.createJob({
      triggerType: "manual",
      priority: "P5",
      fingerprint: `manual:${kind}:${period}`,
    });
    if (!analysisId) throw new Error("Failed to queue manual analysis (deduplicated?)");
    this.audit.record("manual_analysis_requested", {
      details: { analysis_id: analysisId, kind, period },
    });
    logger.info({ msg: "manual_analyzer.queued", analysis_id: analysisId, kind, period });
    return analysisId;
  }

  summary(hours = 24): Record<string, number> {
    const since = new Date(Date.now() - hours * 3600_000).toISOString();
    const events = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM events WHERE timestamp >= ?",
      [since],
    );
    const errors = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM errors WHERE last_seen >= ?",
      [since],
    );
    const openErrors = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM errors WHERE status = 'open'",
    );
    const failedTasks = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM tasks WHERE status IN ('failed','partial','blocked') AND created_at >= ?",
      [since],
    );
    const queued = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM analysis_jobs WHERE status = 'queued'",
    );
    return {
      period_hours: hours,
      events: events?.c ?? 0,
      error_groups: errors?.c ?? 0,
      open_errors: openErrors?.c ?? 0,
      unfulfilled_tasks: failedTasks?.c ?? 0,
      analysis_queue: queued?.c ?? 0,
    };
  }
}
