import type { Event } from "../collector/eventModels.js";
import { EventType, newId, nowIso } from "../collector/eventModels.js";
import type { Database } from "../storage/database.js";
import type { AnalysisRepository, CooldownRepository } from "../storage/repositories.js";
import { logger } from "../app/logger.js";

const ERROR_TYPES = new Set<string>([
  EventType.OPERATION_ERROR,
  EventType.EXCEPTION,
  EventType.API_ERROR,
  EventType.TOOL_ERROR,
  EventType.MODEL_ERROR,
]);

export class PerformanceMonitor {
  anomalies = 0;

  constructor(
    private readonly db: Database,
    private readonly analysisRepo: AnalysisRepository,
    private readonly cooldownRepo: CooldownRepository,
    private readonly opts: {
      anomalyFactor?: number;
      minSamples?: number;
      autoAnalysis?: boolean;
      cooldownMinutes?: number;
    } = {},
  ) {}

  get stats() {
    return { anomalies_detected: this.anomalies };
  }

  async handle(event: Event): Promise<void> {
    if (event.event_type === EventType.PERFORMANCE_METRIC) {
      let name =
        (event.metadata?.metric_name as string) || event.operation || "unknown";
      let value = event.metadata?.metric_value as number | undefined;
      if (value == null && event.duration_ms != null) {
        value = event.duration_ms;
        if (name === "unknown") name = "duration_ms";
      }
      if (value != null) this.record(String(name), Number(value), event);
      return;
    }

    if (
      event.duration_ms != null &&
      event.operation &&
      !ERROR_TYPES.has(String(event.event_type))
    ) {
      const key = `${event.module || "core"}.${event.operation}.duration_ms`;
      this.record(key, event.duration_ms, event);
    }

    if (event.event_type === EventType.TOKEN_USAGE) {
      const tokens =
        (event.metadata?.total_tokens as number) ?? (event.metadata?.tokens as number);
      if (tokens != null) this.record("tokens.total", Number(tokens), event);
    }
  }

  private record(name: string, value: number, event: Event): void {
    this.db.execute(
      `INSERT INTO performance_metrics
       (metric_id, task_id, metric_name, metric_value, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        newId("met"),
        event.task_id ?? null,
        name,
        value,
        event.timestamp,
        JSON.stringify(event.metadata ?? {}),
      ],
    );

    const { mean, count } = this.updateBaseline(name, value);
    const factor = this.opts.anomalyFactor ?? 2.5;
    const minSamples = this.opts.minSamples ?? 5;

    if (!this.opts.autoAnalysis || count < minSamples || mean <= 0) return;
    if (value <= mean * factor) return;

    const fp = `perf:${name}`;
    const { should, reason } = this.cooldownRepo.shouldAnalyze(fp, {
      isNew: false,
      isCritical: false,
      cooldownMinutes: this.opts.cooldownMinutes ?? 60,
    });
    if (!should) {
      logger.debug({ msg: "performance_monitor.skipped", metric: name, reason });
      return;
    }

    const analysisId = this.analysisRepo.createJob({
      triggerType: "performance_anomaly",
      priority: "P4",
      eventId: event.event_id,
      fingerprint: fp,
    });
    if (!analysisId) return;

    this.cooldownRepo.markAnalysed(fp);
    this.anomalies += 1;
    logger.warn({
      msg: "performance_monitor.anomaly",
      metric: name,
      value,
      mean: Math.round(mean * 100) / 100,
      factor: Math.round((value / mean) * 100) / 100,
      samples: count,
      analysis_id: analysisId,
    });
  }

  private updateBaseline(name: string, value: number): { mean: number; count: number } {
    return this.db.transaction(() => {
      const row = this.db.get<{ sample_count: number; mean_value: number; m2: number }>(
        "SELECT sample_count, mean_value, m2 FROM performance_baselines WHERE metric_name = ?",
        [name],
      );
      const now = nowIso();
      if (!row) {
        this.db.execute(
          `INSERT INTO performance_baselines (metric_name, sample_count, mean_value, m2, updated_at)
           VALUES (?, 1, ?, 0, ?)`,
          [name, value, now],
        );
        return { mean: value, count: 1 };
      }
      const n = row.sample_count + 1;
      let mean = row.mean_value;
      let m2 = row.m2;
      const delta = value - mean;
      mean += delta / n;
      const delta2 = value - mean;
      m2 += delta * delta2;
      this.db.execute(
        `UPDATE performance_baselines
         SET sample_count = ?, mean_value = ?, m2 = ?, updated_at = ?
         WHERE metric_name = ?`,
        [n, mean, m2, now, name],
      );
      return { mean, count: n };
    });
  }
}
