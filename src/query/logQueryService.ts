import BetterSqlite3 from "better-sqlite3";
import type { EventRepository } from "../storage/repositories.js";
import type { Database } from "../storage/database.js";

const MAX_SQL_ROWS = 500;
const SQL_TIMEOUT_MS = 5000;
const ALLOWED_TABLES: Record<string, true> = {
  events: true,
  log_messages: true,
  investigations: true,
  errors: true,
  analysis_reports: true,
  analysis_jobs: true,
  capabilities: true,
  performance_metrics: true,
  storage_stats: true,
  audit_log: true,
};
const FORBIDDEN_SQL = /\b(ATTACH|DETACH|PRAGMA|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|REINDEX|ANALYZE|TRIGGER|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK)\b/i;
const GROUP_COLUMNS: Record<string, true> = {
  event_type: true,
  severity: true,
  tool_name: true,
  provider: true,
  model: true,
  conversation_id: true,
  module: true,
  service: true,
  channel: true,
  agent_mode: true,
  fingerprint: true,
  error_type: true,
  task_id: true,
  message_id: true,
  trace_id: true,
};
const METRICS: Record<string, string> = {
  count: "COUNT(*)",
  avg_duration_ms: "AVG(duration_ms)",
  sum_tokens_in: "SUM(tokens_in)",
  sum_tokens_out: "SUM(tokens_out)",
};

export class SqlValidationError extends Error {}

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n\r]*/g, " ")
    .trim();
}

function validateReadOnlySql(input: string): string {
  const raw = stripSqlComments(input);
  if (!raw) throw new SqlValidationError("sql_empty");
  const sql = raw.replace(/;\s*$/, "").trim();
  if (sql.includes(";")) throw new SqlValidationError("multiple_statements_not_allowed");
  if (!/^(SELECT|WITH)\b/i.test(sql)) throw new SqlValidationError("only_select_or_with_allowed");
  if (!/\bSELECT\b/i.test(sql)) throw new SqlValidationError("select_required");
  if (FORBIDDEN_SQL.test(sql)) throw new SqlValidationError("sql_keyword_not_allowed");
  if (/\b(sqlite_|pragma_)/i.test(sql)) throw new SqlValidationError("sqlite_internal_table_not_allowed");

  const ctes = new Set<string>();
  for (const match of sql.matchAll(
    /\b(?:WITH|,)\s+(?:RECURSIVE\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\([^)]*\))?\s+AS\s*\(/gi,
  )) {
    ctes.add(match[1].toLowerCase());
  }
  for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+((?:[a-zA-Z_][a-zA-Z0-9_]*\s*,\s*)*[a-zA-Z_][a-zA-Z0-9_]*)/gi)) {
    for (const part of match[1].split(",")) {
      const table = part.trim().toLowerCase();
      if (!ALLOWED_TABLES[table] && !ctes.has(table)) {
        throw new SqlValidationError(`table_not_allowed:${table}`);
      }
    }
  }
  return sql;
}

function buildWhere(filters: Record<string, string | number | undefined>): { where: string; params: Array<string | number> } {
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
  return { where: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

export class LogQueryService {
  constructor(
    private readonly db: Database,
    private readonly eventRepo: EventRepository,
  ) {}

  queryLogs(filters: Record<string, string | number | undefined> = {}): Record<string, unknown>[] {
    return this.eventRepo.list(filters);
  }

  getRecentMessages(conversationId: string, limit = 20): Record<string, unknown>[] {
    const bounded = Math.min(Math.max(limit, 1), 200);
    return this.db
      .all<Record<string, unknown>>(
        `SELECT * FROM log_messages WHERE conversation_id = ?
         ORDER BY timestamp DESC LIMIT ?`,
        [conversationId, bounded],
      )
      .reverse();
  }

  getMessageWindow(messageId: string, limit = 5): Record<string, unknown>[] {
    const anchor = this.db.get<Record<string, unknown>>(
      "SELECT * FROM log_messages WHERE message_id = ? OR event_id = ?",
      [messageId, messageId],
    );
    if (!anchor) return [];
    const conversationId = String(anchor.conversation_id ?? "");
    const timestamp = String(anchor.timestamp ?? "");
    if (!conversationId) return [anchor];
    const before = this.db.all<Record<string, unknown>>(
      `SELECT * FROM log_messages
       WHERE conversation_id = ? AND timestamp <= ?
       ORDER BY timestamp DESC LIMIT ?`,
      [conversationId, timestamp, Math.min(Math.max(limit, 1), 100)],
    );
    const after = this.db.all<Record<string, unknown>>(
      `SELECT * FROM log_messages
       WHERE conversation_id = ? AND timestamp > ?
       ORDER BY timestamp ASC LIMIT ?`,
      [conversationId, timestamp, Math.min(Math.max(limit, 1), 100)],
    );
    const seen = new Set<string>();
    return [...before.reverse(), ...after].filter((row) => {
      const id = String(row.message_id ?? row.event_id ?? "");
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  getTrace(traceId: string): Record<string, unknown>[] {
    return this.eventRepo.byTrace(traceId);
  }

  getTurnBundle(turnId: string): {
    turn_id: string;
    events: Record<string, unknown>[];
    messages: Record<string, unknown>[];
  } {
    const events = this.db
      .all<{ payload: string }>(
        "SELECT payload FROM events WHERE turn_id = ? ORDER BY timestamp ASC, event_id ASC",
        [turnId],
      )
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    const messages = this.db.all<Record<string, unknown>>(
      "SELECT * FROM log_messages WHERE turn_id = ? ORDER BY timestamp ASC",
      [turnId],
    );
    return { turn_id: turnId, events, messages };
  }

  aggregate(
    metric: string,
    groupBy: string,
    filters: Record<string, string | number | undefined> = {},
  ): Array<{ key: string | null; value: number | null }> {
    const metricSql = METRICS[metric];
    if (!metricSql) throw new SqlValidationError(`metric_not_allowed:${metric}`);
    if (!GROUP_COLUMNS[groupBy]) throw new SqlValidationError(`group_by_not_allowed:${groupBy}`);
    const { where, params } = buildWhere(filters);
    const rows = this.db.all<{ key: string | null; value: number | null }>(
      `SELECT ${groupBy} AS key, ${metricSql} AS value
       FROM events ${where}
       GROUP BY ${groupBy}
       ORDER BY value DESC
       LIMIT 200`,
      params,
    );
    return rows;
  }

  readSql(input: string): {
    columns: string[];
    rows: Record<string, unknown>[];
    truncated: boolean;
    elapsed_ms: number;
  } {
    const sql = validateReadOnlySql(input);
    const readonlyDb = new BetterSqlite3(this.db.path, { readonly: true, fileMustExist: true });
    const started = Date.now();
    try {
      readonlyDb.pragma("query_only = ON");
      readonlyDb.pragma("busy_timeout = 5000");
      const stmt = readonlyDb.prepare(sql);
      const columns = stmt.columns().map((column) => column.name);
      const rows: Record<string, unknown>[] = [];
      let truncated = false;
      for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
        if (Date.now() - started > SQL_TIMEOUT_MS) throw new SqlValidationError("sql_timeout");
        if (rows.length >= MAX_SQL_ROWS) {
          truncated = true;
          break;
        }
        rows.push(row);
      }
      return { columns, rows, truncated, elapsed_ms: Date.now() - started };
    } finally {
      readonlyDb.close();
    }
  }
}
