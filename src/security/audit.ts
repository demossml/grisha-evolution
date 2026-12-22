import type { Database } from "../storage/database.js";

export class AuditLog {
  constructor(private readonly db: Database) {}

  record(
    action: string,
    opts: { actor?: string; details?: Record<string, unknown> | string; success?: boolean } = {},
  ): void {
    const detailStr =
      typeof opts.details === "object" ? JSON.stringify(opts.details) : (opts.details ?? null);
    this.db.execute(
      "INSERT INTO audit_log (action, actor, details, success) VALUES (?, ?, ?, ?)",
      [action, opts.actor ?? "evolution", detailStr, opts.success === false ? 0 : 1],
    );
  }
}
