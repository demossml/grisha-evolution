import BetterSqlite3 from "better-sqlite3";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "../app/logger.js";

type SqlValue = string | number | bigint | Buffer | null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
    event_id        TEXT PRIMARY KEY,
    event_type      TEXT NOT NULL,
    timestamp       TEXT NOT NULL,
    severity        TEXT NOT NULL,
    source          TEXT NOT NULL,
    schema_version  TEXT DEFAULT '1',
    service         TEXT,
    channel         TEXT,
    module          TEXT,
    operation       TEXT,
    task_id         TEXT,
    trace_id        TEXT,
    conversation_id TEXT,
    turn_id         TEXT,
    message_id      TEXT,
    agent_mode      TEXT,
    provider        TEXT,
    model           TEXT,
    tool_name       TEXT,
    tokens_in       INTEGER,
    tokens_out      INTEGER,
    redacted        INTEGER DEFAULT 0,
    truncated       INTEGER DEFAULT 0,
    message_role    TEXT,
    message_text    TEXT,
    fingerprint     TEXT,
    payload         TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_fingerprint ON events(fingerprint);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
CREATE INDEX IF NOT EXISTS idx_events_trace ON events(trace_id);
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp);
CREATE INDEX IF NOT EXISTS idx_events_conversation ON events(conversation_id);
CREATE INDEX IF NOT EXISTS idx_events_turn ON events(turn_id);
CREATE INDEX IF NOT EXISTS idx_events_message ON events(message_id);

CREATE TABLE IF NOT EXISTS log_messages (
    message_id      TEXT PRIMARY KEY,
    event_id        TEXT,
    conversation_id TEXT,
    turn_id         TEXT,
    role            TEXT NOT NULL,
    channel         TEXT,
    text            TEXT NOT NULL,
    timestamp       TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON log_messages(conversation_id, timestamp);

CREATE TABLE IF NOT EXISTS investigations (
    investigation_id TEXT PRIMARY KEY,
    trigger_type     TEXT NOT NULL,
    question         TEXT,
    scope_json       TEXT,
    status           TEXT NOT NULL DEFAULT 'queued',
    priority         TEXT NOT NULL DEFAULT 'P5',
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    started_at       TEXT,
    completed_at     TEXT,
    result_summary   TEXT,
    error_message    TEXT,
    report_id        TEXT
);
CREATE INDEX IF NOT EXISTS idx_investigations_status ON investigations(status);

CREATE TABLE IF NOT EXISTS tasks (
    task_id                 TEXT PRIMARY KEY,
    user_request_reference  TEXT,
    status                  TEXT,
    reason_category         TEXT,
    started_at              TEXT,
    completed_at            TEXT,
    duration_ms             INTEGER,
    main_commit             TEXT,
    metadata                TEXT,
    created_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS errors (
    error_id            TEXT PRIMARY KEY,
    fingerprint         TEXT NOT NULL UNIQUE,
    first_seen          TEXT NOT NULL,
    last_seen           TEXT NOT NULL,
    occurrences         INTEGER NOT NULL DEFAULT 1,
    severity            TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'open',
    last_analysis_id    TEXT,
    last_analysis_at    TEXT,
    last_context        TEXT,
    module              TEXT,
    error_type          TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_errors_status ON errors(status);

CREATE TABLE IF NOT EXISTS analysis_jobs (
    analysis_id     TEXT PRIMARY KEY,
    event_id        TEXT,
    fingerprint     TEXT,
    trigger_type    TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'queued',
    priority        TEXT NOT NULL DEFAULT 'P3',
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    started_at      TEXT,
    completed_at    TEXT,
    token_usage     INTEGER DEFAULT 0,
    error_message   TEXT,
    result_summary  TEXT
);
CREATE INDEX IF NOT EXISTS idx_analysis_status ON analysis_jobs(status);
CREATE INDEX IF NOT EXISTS idx_analysis_fingerprint ON analysis_jobs(fingerprint);

CREATE TABLE IF NOT EXISTS analysis_reports (
    report_id       TEXT PRIMARY KEY,
    analysis_id     TEXT NOT NULL,
    title           TEXT NOT NULL,
    summary         TEXT,
    root_cause      TEXT,
    recommendation  TEXT,
    prompt          TEXT,
    risk_level      TEXT,
    report_type     TEXT,
    github_branch   TEXT,
    commit_sha      TEXT,
    full_report     TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS capabilities (
    capability_id   TEXT PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    category        TEXT,
    status          TEXT NOT NULL DEFAULT 'detected',
    first_detected  TEXT NOT NULL,
    last_detected   TEXT NOT NULL,
    occurrences     INTEGER NOT NULL DEFAULT 1,
    last_analysis_id TEXT,
    last_analysis_at TEXT,
    metadata        TEXT
);

CREATE TABLE IF NOT EXISTS performance_metrics (
    metric_id       TEXT PRIMARY KEY,
    task_id         TEXT,
    metric_name     TEXT NOT NULL,
    metric_value    REAL NOT NULL,
    unit            TEXT,
    timestamp       TEXT NOT NULL,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_perf_name ON performance_metrics(metric_name);

CREATE TABLE IF NOT EXISTS performance_baselines (
    metric_name     TEXT PRIMARY KEY,
    sample_count    INTEGER NOT NULL DEFAULT 0,
    mean_value      REAL NOT NULL DEFAULT 0,
    m2              REAL NOT NULL DEFAULT 0,
    last_anomaly_at TEXT,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS github_publications (
    publication_id      TEXT PRIMARY KEY,
    report_id           TEXT NOT NULL,
    repository          TEXT,
    branch              TEXT,
    commit_sha          TEXT,
    publication_status  TEXT NOT NULL DEFAULT 'pending',
    pr_url              TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp   TEXT NOT NULL DEFAULT (datetime('now')),
    action      TEXT NOT NULL,
    actor       TEXT DEFAULT 'evolution',
    details     TEXT,
    success     INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS token_budget (
    day         TEXT PRIMARY KEY,
    used_tokens INTEGER NOT NULL DEFAULT 0,
    used_cost   REAL NOT NULL DEFAULT 0.0
);

CREATE TABLE IF NOT EXISTS analysis_cooldowns (
    fingerprint     TEXT PRIMARY KEY,
    last_analysis_at TEXT NOT NULL,
    analysis_count_day INTEGER NOT NULL DEFAULT 0,
    day_key         TEXT NOT NULL
);
`;

const EVENT_EXTRA_COLUMNS: Array<[string, string]> = [
  ["schema_version", "TEXT DEFAULT '1'"],
  ["service", "TEXT"],
  ["channel", "TEXT"],
  ["conversation_id", "TEXT"],
  ["turn_id", "TEXT"],
  ["message_id", "TEXT"],
  ["agent_mode", "TEXT"],
  ["provider", "TEXT"],
  ["model", "TEXT"],
  ["tool_name", "TEXT"],
  ["tokens_in", "INTEGER"],
  ["tokens_out", "INTEGER"],
  ["redacted", "INTEGER DEFAULT 0"],
  ["truncated", "INTEGER DEFAULT 0"],
  ["message_role", "TEXT"],
  ["message_text", "TEXT"],
];

export class Database {
  private db: BetterSqlite3.Database | null = null;

  constructor(
    public path: string,
    private readonly wal = true,
  ) {}

  connect(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    this.db = new BetterSqlite3(this.path);
    if (this.wal) {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("synchronous = NORMAL");
    }
    this.db.exec(SCHEMA);
    this.migrate();
    logger.info({ msg: "database.connected", path: this.path, wal: this.wal });
  }

  private migrate(): void {
    this.ensureColumn("errors", "last_analysis_at", "TEXT");
    this.ensureColumn("capabilities", "last_analysis_at", "TEXT");
    this.ensureColumn("capabilities", "last_analysis_id", "TEXT");
    for (const [name, def] of EVENT_EXTRA_COLUMNS) {
      this.ensureColumn("events", name, def);
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.all<{ name: string }>(`PRAGMA table_info(${table})`);
    if (!cols.some((c) => c.name === column)) {
      this.raw().exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
      logger.info({ msg: "database.closed" });
    }
  }

  raw(): BetterSqlite3.Database {
    if (!this.db) throw new Error("Database not connected");
    return this.db;
  }

  sizeBytes(): number {
    try {
      return statSync(this.path).size;
    } catch {
      return 0;
    }
  }

  execute(sql: string, params: unknown[] = []): { changes: number } {
    const info = this.raw().prepare(sql).run(...(params as SqlValue[]));
    return { changes: info.changes };
  }

  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): T | undefined {
    return this.raw().prepare(sql).get(...(params as SqlValue[])) as T | undefined;
  }

  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): T[] {
    return this.raw().prepare(sql).all(...(params as SqlValue[])) as T[];
  }

  transaction<T>(fn: () => T): T {
    return this.raw().transaction(fn)();
  }

  recoverStaleJobs(): number {
    const result = this.execute(
      "UPDATE analysis_jobs SET status = 'queued', started_at = NULL WHERE status = 'analyzing'",
    );
    return result.changes;
  }
}
