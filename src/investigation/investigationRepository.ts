import { newId, nowIso } from "../collector/eventModels.js";
import type { Database } from "../storage/database.js";

export interface CreateInvestigationInput {
  trigger: string;
  question?: string | null;
  scope?: Record<string, unknown> | null;
  context?: Record<string, unknown> | null;
  budget?: Record<string, unknown> | null;
  fingerprint?: string | null;
}

export interface CancelResult {
  ok: boolean;
  status?: string;
  error?: string;
}

export class InvestigationRepository {
  constructor(private readonly db: Database) {}

  create(input: CreateInvestigationInput): { investigation_id: string; status: "queued" } {
    const investigationId = newId("inv");
    this.db.execute(
      `INSERT INTO investigations
       (investigation_id, trigger_type, question, scope_json, context_json, budget_json,
        fingerprint, status, priority, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 'P5', ?)`,
      [
        investigationId,
        input.trigger,
        input.question ?? null,
        input.scope ? JSON.stringify(input.scope) : null,
        input.context ? JSON.stringify(input.context) : null,
        input.budget ? JSON.stringify(input.budget) : null,
        input.fingerprint ?? null,
        nowIso(),
      ],
    );
    return { investigation_id: investigationId, status: "queued" };
  }

  get(investigationId: string): Record<string, unknown> | null {
    return (
      this.db.get("SELECT * FROM investigations WHERE investigation_id = ?", [investigationId]) ??
      null
    );
  }

  activeCount(): number {
    const row = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM investigations WHERE status IN ('queued', 'running')",
    );
    return row?.c ?? 0;
  }

  canAutoInvestigate(fingerprint: string, cooldownMinutes: number): boolean {
    const row = this.db.get<{ last_investigation_at: string }>(
      "SELECT last_investigation_at FROM investigation_cooldowns WHERE fingerprint = ?",
      [fingerprint],
    );
    if (!row) return true;
    const last = Date.parse(row.last_investigation_at);
    if (!Number.isFinite(last)) return true;
    return Date.now() - last >= cooldownMinutes * 60_000;
  }

  markAutoInvestigated(fingerprint: string): void {
    const now = nowIso();
    const day = now.slice(0, 10);
    this.db.execute(
      `INSERT INTO investigation_cooldowns (fingerprint, last_investigation_at, day_key)
       VALUES (?, ?, ?)
       ON CONFLICT(fingerprint) DO UPDATE SET
         last_investigation_at = excluded.last_investigation_at,
         day_key = excluded.day_key`,
      [fingerprint, now, day],
    );
  }

  list(limit = 50): Record<string, unknown>[] {
    const bounded = Math.min(Math.max(limit, 1), 500);
    return this.db.all("SELECT * FROM investigations ORDER BY created_at DESC LIMIT ?", [bounded]);
  }

  claimNext(): Record<string, unknown> | null {
    return this.db.transaction(() => {
      const row = this.db.get<Record<string, unknown>>(
        "SELECT * FROM investigations WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1",
      );
      if (!row) return null;
      const id = String(row.investigation_id);
      const startedAt = nowIso();
      this.db.execute(
        "UPDATE investigations SET status = 'running', started_at = ? WHERE investigation_id = ? AND status = 'queued'",
        [startedAt, id],
      );
      const check = this.db.get<{ status: string }>(
        "SELECT status FROM investigations WHERE investigation_id = ?",
        [id],
      );
      if (!check || check.status !== "running") return null;
      return { ...row, status: "running", started_at: startedAt };
    });
  }

  cancel(investigationId: string): CancelResult {
    const row = this.get(investigationId);
    if (!row) return { ok: false, error: "investigation_not_found" };
    const status = String(row.status ?? "");
    if (status === "queued") {
      this.db.execute(
        "UPDATE investigations SET status = 'cancelled', completed_at = ?, error_message = 'cancelled_by_owner' WHERE investigation_id = ?",
        [nowIso(), investigationId],
      );
      return { ok: true, status: "cancelled" };
    }
    if (status === "running") {
      this.db.execute(
        "UPDATE investigations SET cancel_requested = 1 WHERE investigation_id = ?",
        [investigationId],
      );
      return { ok: true, status: "cancelling" };
    }
    return { ok: false, error: `cannot_cancel_${status || "unknown"}` };
  }

  isCancelRequested(investigationId: string): boolean {
    const row = this.db.get<{ cancel_requested: number; status: string }>(
      "SELECT cancel_requested, status FROM investigations WHERE investigation_id = ?",
      [investigationId],
    );
    return Boolean(row && (row.cancel_requested || row.status === "cancelled"));
  }

  markCancelled(investigationId: string, tokensUsed: number): void {
    this.db.execute(
      `UPDATE investigations
       SET status = 'cancelled', completed_at = ?, error_message = 'cancelled_by_owner', tokens_used = ?
       WHERE investigation_id = ?`,
      [nowIso(), tokensUsed, investigationId],
    );
  }

  complete(
    investigationId: string,
    opts: { reportId: string; summary: string; tokensUsed: number },
  ): void {
    this.db.execute(
      `UPDATE investigations
       SET status = 'completed', completed_at = ?, report_id = ?, result_summary = ?,
           error_message = NULL, tokens_used = ?
       WHERE investigation_id = ?`,
      [nowIso(), opts.reportId, opts.summary, opts.tokensUsed, investigationId],
    );
  }

  fail(investigationId: string, error: string, tokensUsed: number): void {
    this.db.execute(
      `UPDATE investigations
       SET status = 'failed', completed_at = ?, error_message = ?, tokens_used = ?
       WHERE investigation_id = ?`,
      [nowIso(), error, tokensUsed, investigationId],
    );
  }
}
