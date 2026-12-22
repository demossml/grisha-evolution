import type { Event } from "../collector/eventModels.js";
import { newId, nowIso } from "../collector/eventModels.js";
import type { Database } from "./database.js";

function dayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export class EventRepository {
  constructor(private readonly db: Database) {}

  save(event: Event): void {
    const payload = JSON.stringify(event);
    this.db.execute(
      `INSERT OR REPLACE INTO events
       (event_id, event_type, timestamp, severity, source, schema_version, service,
        channel, module, operation, task_id, trace_id, conversation_id, turn_id,
        message_id, agent_mode, provider, model, tool_name, tokens_in, tokens_out,
        redacted, truncated, message_role, message_text, error_message, fingerprint, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.event_id,
        event.event_type,
        event.timestamp,
        event.severity,
        event.source,
        event.schema_version ?? "1",
        event.service ?? null,
        event.channel ?? null,
        event.module ?? null,
        event.operation ?? null,
        event.task_id ?? null,
        event.trace_id ?? null,
        event.conversation_id ?? null,
        event.turn_id ?? null,
        event.message_id ?? null,
        event.agent_mode ?? null,
        event.provider ?? null,
        event.model ?? null,
        event.tool_name ?? null,
        event.tokens_in ?? null,
        event.tokens_out ?? null,
        event.redacted ? 1 : 0,
        event.truncated ? 1 : 0,
        event.message_role ?? null,
        event.message_text ?? null,
        event.error_message ?? null,
        event.fingerprint ?? null,
        payload,
      ],
    );

    if (this.db.hasFts) {
      this.db.execute("DELETE FROM events_fts WHERE event_id = ?", [event.event_id]);
      this.db.execute(
        "INSERT INTO events_fts (event_id, error_message, message_text) VALUES (?, ?, ?)",
        [event.event_id, event.error_message ?? "", event.message_text ?? ""],
      );
    }

    const isMessage =
      event.event_type === "message_received" || event.event_type === "message_sent";
    if (isMessage) {
      const text =
        event.message_text ??
        String((event.metadata as Record<string, unknown> | undefined)?.text ?? "");
      const role =
        event.message_role ?? (event.event_type === "message_received" ? "user" : "assistant");
      this.db.execute(
        `INSERT OR REPLACE INTO log_messages
         (message_id, event_id, conversation_id, turn_id, role, channel, text, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.message_id ?? event.event_id,
          event.event_id,
          event.conversation_id ?? null,
          event.turn_id ?? null,
          role,
          event.channel ?? null,
          text,
          event.timestamp,
        ],
      );
    }
  }

  list(filters: Record<string, string | number | undefined> = {}): Record<string, unknown>[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    const add = (column: string, value: string | number | undefined) => {
      if (value === undefined || value === "") return;
      where.push(`${column} = ?`);
      params.push(value);
    };
    add("event_type", filters.type);
    add("severity", filters.severity);
    add("module", filters.module);
    add("task_id", filters.task_id);
    add("trace_id", filters.trace_id);
    add("conversation_id", filters.conversation_id);
    add("turn_id", filters.turn_id);
    add("message_id", filters.message_id);
    if (filters.from) {
      where.push("timestamp >= ?");
      params.push(String(filters.from));
    }
    if (filters.to) {
      where.push("timestamp <= ?");
      params.push(String(filters.to));
    }
    if (filters.q) {
      const q = String(filters.q).trim();
      if (this.db.hasFts && q) {
        const match = q
          .split(/\s+/)
          .filter(Boolean)
          .map((token) => `"${token.replace(/"/g, '""')}"`)
          .join(" AND ");
        where.push("event_id IN (SELECT event_id FROM events_fts WHERE events_fts MATCH ?)");
        params.push(match);
      } else {
        where.push("(payload LIKE ? OR COALESCE(error_message, '') LIKE ? OR COALESCE(message_text, '') LIKE ?)");
        const like = `%${q}%`;
        params.push(like, like, like);
      }
    }
    if (filters.cursor) {
      const cursor = String(filters.cursor);
      const split = cursor.lastIndexOf("|");
      if (split > 0) {
        const cursorTs = cursor.slice(0, split);
        const cursorId = cursor.slice(split + 1);
        where.push("(timestamp < ? OR (timestamp = ? AND event_id < ?))");
        params.push(cursorTs, cursorTs, cursorId);
      }
    }
    const rawLimit = Number(filters.limit ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 100;
    const sql = `SELECT payload FROM events ${
      where.length ? `WHERE ${where.join(" AND ")}` : ""
    } ORDER BY timestamp DESC, event_id DESC LIMIT ?`;
    params.push(limit);
    return this.db
      .all<{ payload: string }>(sql, params)
      .map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  }

  messagesByConversation(conversationId: string, limit = 50): Record<string, unknown>[] {
    const bounded = Math.min(Math.max(limit, 1), 200);
    return this.db.all(
      `SELECT * FROM log_messages WHERE conversation_id = ? ORDER BY timestamp DESC LIMIT ?`,
      [conversationId, bounded],
    );
  }

  get(eventId: string): Record<string, unknown> | null {
    const row = this.db.get<{ payload: string }>("SELECT payload FROM events WHERE event_id = ?", [
      eventId,
    ]);
    return row ? (JSON.parse(row.payload) as Record<string, unknown>) : null;
  }

  byFingerprint(fingerprint: string, limit = 50): Record<string, unknown>[] {
    return this.db
      .all<{ payload: string }>(
        "SELECT payload FROM events WHERE fingerprint = ? ORDER BY timestamp DESC LIMIT ?",
        [fingerprint, limit],
      )
      .map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  }

  byTrace(traceId: string): Record<string, unknown>[] {
    return this.db
      .all<{ payload: string }>(
        "SELECT payload FROM events WHERE trace_id = ? ORDER BY timestamp ASC",
        [traceId],
      )
      .map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  }

  count(): number {
    const row = this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM events");
    return row?.c ?? 0;
  }

  deleteOlderThan(days: number): number {
    const cutoff = `-${days} days`;
    return this.db.transaction(() => {
      const rows = this.db.all<{ event_id: string }>(
        "SELECT event_id FROM events WHERE timestamp < datetime('now', ?) ORDER BY timestamp ASC LIMIT 5000",
        [cutoff],
      );
      if (rows.length === 0) return 0;
      const ids = rows.map((r) => r.event_id);
      const placeholders = ids.map(() => "?").join(", ");
      if (this.db.hasFts) {
        this.db.execute(`DELETE FROM events_fts WHERE event_id IN (${placeholders})`, ids);
      }
      const result = this.db.execute(`DELETE FROM events WHERE event_id IN (${placeholders})`, ids);
      return result.changes;
    });
  }
}

export class ErrorRepository {
  constructor(private readonly db: Database) {}

  upsertFromEvent(event: Event): Record<string, unknown> {
    const fp = event.fingerprint || `unknown_${event.event_id}`;
    const now = nowIso();
    const severity = event.severity;

    return this.db.transaction(() => {
      const existing = this.db.get<Record<string, unknown>>(
        "SELECT * FROM errors WHERE fingerprint = ?",
        [fp],
      );
      if (existing) {
        this.db.execute(
          `UPDATE errors SET last_seen = ?, occurrences = occurrences + 1, severity = ?,
           last_context = ?, module = COALESCE(?, module), error_type = COALESCE(?, error_type)
           WHERE fingerprint = ?`,
          [now, severity, event.error_message ?? null, event.module ?? null, event.error_type ?? null, fp],
        );
        const row = this.db.get<Record<string, unknown>>(
          "SELECT * FROM errors WHERE fingerprint = ?",
          [fp],
        )!;
        return { ...row, is_new: false };
      }
      const errorId = newId("err");
      this.db.execute(
        `INSERT INTO errors
         (error_id, fingerprint, first_seen, last_seen, occurrences, severity,
          status, last_context, module, error_type)
         VALUES (?, ?, ?, ?, 1, ?, 'open', ?, ?, ?)`,
        [
          errorId,
          fp,
          now,
          now,
          severity,
          event.error_message ?? null,
          event.module ?? null,
          event.error_type ?? null,
        ],
      );
      return {
        error_id: errorId,
        fingerprint: fp,
        first_seen: now,
        last_seen: now,
        occurrences: 1,
        severity,
        status: "open",
        last_analysis_id: null,
        last_analysis_at: null,
        is_new: true,
      };
    });
  }

  getByFingerprint(fingerprint: string): Record<string, unknown> | null {
    return this.db.get("SELECT * FROM errors WHERE fingerprint = ?", [fingerprint]) ?? null;
  }

  setLastAnalysis(fingerprint: string, analysisId: string): void {
    this.db.execute(
      "UPDATE errors SET last_analysis_id = ?, last_analysis_at = ? WHERE fingerprint = ?",
      [analysisId, nowIso(), fingerprint],
    );
  }

  list(limit = 50, status?: string): Record<string, unknown>[] {
    const bounded = Math.min(Math.max(limit, 1), 500);
    if (status) {
      return this.db.all(
        "SELECT * FROM errors WHERE status = ? ORDER BY last_seen DESC LIMIT ?",
        [status, bounded],
      );
    }
    return this.db.all("SELECT * FROM errors ORDER BY last_seen DESC LIMIT ?", [bounded]);
  }
}

export class TaskRepository {
  constructor(private readonly db: Database) {}

  upsert(taskId: string, fields: Record<string, unknown>): void {
    const existing = this.db.get("SELECT task_id FROM tasks WHERE task_id = ?", [taskId]);
    if (existing) {
      const keys = Object.keys(fields);
      const sets = keys.map((k) => `${k} = ?`).join(", ");
      this.db.execute(`UPDATE tasks SET ${sets} WHERE task_id = ?`, [
        ...keys.map((k) => fields[k]),
        taskId,
      ]);
    } else {
      const keys = Object.keys(fields);
      const cols = ["task_id", ...keys].join(", ");
      const placeholders = ["task_id", ...keys].map(() => "?").join(", ");
      this.db.execute(`INSERT INTO tasks (${cols}) VALUES (${placeholders})`, [
        taskId,
        ...keys.map((k) => fields[k]),
      ]);
    }
  }
}

export class AnalysisRepository {
  constructor(private readonly db: Database) {}

  createJob(opts: {
    triggerType: string;
    priority?: string;
    eventId?: string | null;
    fingerprint?: string | null;
  }): string | null {
    if (opts.fingerprint) {
      const existing = this.db.get(
        "SELECT analysis_id FROM analysis_jobs WHERE fingerprint = ? AND status IN ('queued', 'analyzing') LIMIT 1",
        [opts.fingerprint],
      );
      if (existing) return null;
    }
    const analysisId = newId("anl");
    this.db.execute(
      `INSERT INTO analysis_jobs
       (analysis_id, event_id, fingerprint, trigger_type, status, priority)
       VALUES (?, ?, ?, ?, 'queued', ?)`,
      [
        analysisId,
        opts.eventId ?? null,
        opts.fingerprint ?? null,
        opts.triggerType,
        opts.priority ?? "P3",
      ],
    );
    return analysisId;
  }

  claimNext(): Record<string, unknown> | null {
    return this.db.transaction(() => {
      const row = this.db.get<Record<string, unknown>>(
        `SELECT * FROM analysis_jobs
         WHERE status = 'queued'
         ORDER BY
           CASE priority
             WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2
             WHEN 'P3' THEN 3 WHEN 'P4' THEN 4 ELSE 5
           END,
           created_at ASC
         LIMIT 1`,
      );
      if (!row) return null;
      const now = nowIso();
      this.db.execute(
        "UPDATE analysis_jobs SET status = 'analyzing', started_at = ? WHERE analysis_id = ? AND status = 'queued'",
        [now, row.analysis_id],
      );
      const check = this.db.get<{ status: string }>(
        "SELECT status FROM analysis_jobs WHERE analysis_id = ?",
        [row.analysis_id],
      );
      if (!check || check.status !== "analyzing") return null;
      return { ...row, status: "analyzing", started_at: now };
    });
  }

  updateStatus(
    analysisId: string,
    status: string,
    opts: { tokenUsage?: number; resultSummary?: string; errorMessage?: string } = {},
  ): void {
    const now = nowIso();
    if (status === "analyzing") {
      this.db.execute(
        "UPDATE analysis_jobs SET status = ?, started_at = ? WHERE analysis_id = ?",
        [status, now, analysisId],
      );
    } else if (status === "completed" || status === "failed" || status === "deferred") {
      this.db.execute(
        `UPDATE analysis_jobs SET status = ?, completed_at = ?,
         token_usage = COALESCE(?, token_usage),
         result_summary = COALESCE(?, result_summary),
         error_message = COALESCE(?, error_message)
         WHERE analysis_id = ?`,
        [
          status,
          now,
          opts.tokenUsage ?? null,
          opts.resultSummary ?? null,
          opts.errorMessage ?? null,
          analysisId,
        ],
      );
    } else {
      this.db.execute("UPDATE analysis_jobs SET status = ? WHERE analysis_id = ?", [
        status,
        analysisId,
      ]);
    }
  }

  saveReport(opts: {
    analysisId: string;
    title: string;
    summary?: string;
    recommendation?: string;
    prompt?: string;
    reportType?: string;
    commitSha?: string | null;
    fullReport?: string;
  }): string {
    const reportId = newId("rpt");
    this.db.execute(
      `INSERT INTO analysis_reports
       (report_id, analysis_id, title, summary, recommendation, prompt, report_type, commit_sha, full_report)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        reportId,
        opts.analysisId,
        opts.title,
        opts.summary ?? null,
        opts.recommendation ?? null,
        opts.prompt ?? null,
        opts.reportType ?? null,
        opts.commitSha ?? null,
        opts.fullReport ?? null,
      ],
    );
    return reportId;
  }

  getReport(reportId: string): Record<string, unknown> | null {
    return this.db.get("SELECT * FROM analysis_reports WHERE report_id = ?", [reportId]) ?? null;
  }

  listReports(limit = 50): Record<string, unknown>[] {
    const bounded = Math.min(Math.max(limit, 1), 500);
    return this.db.all("SELECT * FROM analysis_reports ORDER BY created_at DESC LIMIT ?", [bounded]);
  }

  listQueued(limit = 20): Record<string, unknown>[] {
    return this.db.all(
      `SELECT * FROM analysis_jobs WHERE status = 'queued'
       ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2
         WHEN 'P3' THEN 3 WHEN 'P4' THEN 4 ELSE 5 END, created_at ASC LIMIT ?`,
      [limit],
    );
  }

  getDailyTokenUsage(day?: string): number {
    const d = day ?? dayKey();
    const row = this.db.get<{ used_tokens: number }>(
      "SELECT used_tokens FROM token_budget WHERE day = ?",
      [d],
    );
    return row?.used_tokens ?? 0;
  }

  addTokenUsage(tokens: number, day?: string): void {
    const d = day ?? dayKey();
    this.db.execute(
      `INSERT INTO token_budget (day, used_tokens) VALUES (?, ?)
       ON CONFLICT(day) DO UPDATE SET used_tokens = used_tokens + ?`,
      [d, tokens, tokens],
    );
  }
}

export class CooldownRepository {
  constructor(private readonly db: Database) {}

  shouldAnalyze(
    fingerprint: string,
    opts: {
      isNew: boolean;
      isCritical: boolean;
      cooldownMinutes?: number;
      criticalCooldownMinutes?: number;
      maxPerDay?: number;
      occurrenceEscalation?: number;
      occurrences?: number;
    },
  ): { should: boolean; reason: string } {
    if (opts.isNew) return { should: true, reason: "new_fingerprint" };

    const cooldownMin = opts.isCritical
      ? (opts.criticalCooldownMinutes ?? 15)
      : (opts.cooldownMinutes ?? 60);
    const maxPerDay = opts.maxPerDay ?? 3;
    const day = dayKey();
    const row = this.db.get<{
      last_analysis_at: string;
      analysis_count_day: number;
      day_key: string;
    }>("SELECT * FROM analysis_cooldowns WHERE fingerprint = ?", [fingerprint]);

    const now = Date.now();

    if (!row) {
      const err = this.db.get<{ last_analysis_at: string | null; last_analysis_id: string | null }>(
        "SELECT last_analysis_at, last_analysis_id FROM errors WHERE fingerprint = ?",
        [fingerprint],
      );
      if (err?.last_analysis_id && err.last_analysis_at) {
        const last = new Date(err.last_analysis_at).getTime();
        if (now - last < cooldownMin * 60_000) {
          return { should: false, reason: "in_cooldown_from_errors_table" };
        }
      }
      return { should: true, reason: "no_cooldown_record" };
    }

    let countToday = row.analysis_count_day || 0;
    if (row.day_key !== day) countToday = 0;

    if (countToday >= maxPerDay && !opts.isCritical) {
      return { should: false, reason: "daily_limit_reached" };
    }

    const last = new Date(row.last_analysis_at).getTime();
    const elapsed = now - last;

    if (elapsed < cooldownMin * 60_000) {
      if (opts.isCritical) return { should: false, reason: "critical_in_cooldown" };
      const occ = opts.occurrences ?? 0;
      if (occ >= (opts.occurrenceEscalation ?? 50) && elapsed >= (cooldownMin * 60_000) / 2) {
        return { should: true, reason: "high_occurrence_escalation" };
      }
      return { should: false, reason: "in_cooldown" };
    }

    return { should: true, reason: "cooldown_expired" };
  }

  markAnalysed(fingerprint: string): void {
    const now = nowIso();
    const day = dayKey();
    this.db.execute(
      `INSERT INTO analysis_cooldowns (fingerprint, last_analysis_at, analysis_count_day, day_key)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(fingerprint) DO UPDATE SET
         last_analysis_at = excluded.last_analysis_at,
         analysis_count_day = CASE
           WHEN analysis_cooldowns.day_key = excluded.day_key
           THEN analysis_cooldowns.analysis_count_day + 1
           ELSE 1
         END,
         day_key = excluded.day_key`,
      [fingerprint, now, day],
    );
  }
}
