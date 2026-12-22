import initSqlJs, { type Database as SqlJsDatabase, type SqlValue } from "sql.js";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import { logger } from "../app/logger.js";

const require = createRequire(import.meta.url);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
    event_id        TEXT PRIMARY KEY,
    event_type      TEXT NOT NULL,
    timestamp       TEXT NOT NULL,
    severity        TEXT NOT NULL,
    source          TEXT NOT NULL,
    module          TEXT,
    operation       TEXT,
    task_id         TEXT,
    trace_id        TEXT,
    fingerprint     TEXT,
    payload         TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_fingerprint ON events(fingerprint);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
CREATE INDEX IF NOT EXISTS idx_events_trace ON events(trace_id);
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp);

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

export class Database {
  private db: SqlJsDatabase | null = null;
  private dirty = false;

  constructor(
    public path: string,
    private readonly _wal = true,
  ) {}

  async connect(): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true });
    const SQL = await initSqlJs({
      locateFile: (file) => {
        try {
          return require.resolve(`sql.js/dist/${file}`);
        } catch {
          return file;
        }
      },
    });
    if (existsSync(this.path)) {
      const buf = readFileSync(this.path);
      this.db = new SQL.Database(buf);
    } else {
      this.db = new SQL.Database();
    }
    this.db.run(SCHEMA);
    this.migrate();
    this.persist();
    logger.info({ msg: "database.connected", path: this.path });
  }

  private migrate(): void {
    const cols = this.all<{ name: string }>("PRAGMA table_info(errors)");
    const names = new Set(cols.map((c) => c.name));
    if (!names.has("last_analysis_at")) {
      this.raw().run("ALTER TABLE errors ADD COLUMN last_analysis_at TEXT");
      this.dirty = true;
    }
    const capCols = this.all<{ name: string }>("PRAGMA table_info(capabilities)");
    const capNames = new Set(capCols.map((c) => c.name));
    if (!capNames.has("last_analysis_at")) {
      this.raw().run("ALTER TABLE capabilities ADD COLUMN last_analysis_at TEXT");
      this.dirty = true;
    }
    if (!capNames.has("last_analysis_id")) {
      this.raw().run("ALTER TABLE capabilities ADD COLUMN last_analysis_id TEXT");
      this.dirty = true;
    }
  }

  private persist(): void {
    if (!this.db) return;
    const data = this.db.export();
    writeFileSync(this.path, Buffer.from(data));
    this.dirty = false;
  }

  close(): void {
    if (this.db) {
      if (this.dirty) this.persist();
      this.db.close();
      this.db = null;
      logger.info({ msg: "database.closed" });
    }
  }

  raw(): SqlJsDatabase {
    if (!this.db) throw new Error("Database not connected");
    return this.db;
  }

  execute(sql: string, params: SqlValue[] = []): { changes: number } {
    this.raw().run(sql, params);
    this.dirty = true;
    this.persist();
    // sql.js does not expose changes reliably for all statements
    return { changes: 1 };
  }

  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: SqlValue[] = [],
  ): T | undefined {
    const stmt = this.raw().prepare(sql);
    stmt.bind(params);
    if (stmt.step()) {
      const row = stmt.getAsObject() as T;
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: SqlValue[] = [],
  ): T[] {
    const stmt = this.raw().prepare(sql);
    stmt.bind(params);
    const rows: T[] = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as T);
    }
    stmt.free();
    return rows;
  }

  transaction<T>(fn: () => T): T {
    this.raw().run("BEGIN");
    try {
      const result = fn();
      this.raw().run("COMMIT");
      this.dirty = true;
      this.persist();
      return result;
    } catch (e) {
      try {
        this.raw().run("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  recoverStaleJobs(): number {
    this.execute(
      "UPDATE analysis_jobs SET status = 'queued', started_at = NULL WHERE status = 'analyzing'",
    );
    return 0;
  }
}
