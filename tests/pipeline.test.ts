import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvolutionApp } from "../src/app/main.js";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

describe("Evolution pipeline", () => {
  let dir: string;
  let app: EvolutionApp;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "evo-"));
    const cfg = join(dir, "evolution.yaml");
    const dbPath = join(dir, "test.db");
    writeFileSync(
      cfg,
      `
evolution:
  enabled: true
  mode: observer
  llm:
    enabled: true
    automatic_analysis: true
    investigation_enabled: false
    token_budget:
      daily: 100000
  storage:
    path: "${dbPath.replace(/\\/g, "/")}"
    wal: true
  github:
    enabled: false
  security:
    redact_secrets: true
  observer:
    cooldown_minutes: 60
`,
      "utf8",
    );
    app = new EvolutionApp(cfg);
    app.db.path = dbPath;
    await app.start();
  });

  afterEach(async () => {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("triggers analysis and redacts secrets", async () => {
    const ok = app.ingest({
      event_type: "operation_error",
      severity: "ERROR",
      source: "grisha_core",
      module: "report_generator",
      operation: "create_report",
      error_type: "FileGenerationError",
      error_message: "boom api_key=sk-supersecretvalue123456789",
      task_id: "t1",
      trace_id: "tr1",
      main_commit: "deadbeef",
    });
    expect(ok).toBe(true);
    await sleep(2500);

    expect(app.eventRepo.count()).toBeGreaterThanOrEqual(1);
    const rows = app.db.all<{ payload: string }>(
      "SELECT payload FROM events ORDER BY created_at DESC LIMIT 1",
    );
    expect(rows[0].payload).not.toContain("sk-supersecretvalue123456789");
    expect(rows[0].payload).toMatch(/REDACTED/);

    const jobs = app.db.all("SELECT * FROM analysis_jobs");
    expect(jobs.length).toBeGreaterThanOrEqual(1);
  });

  it("dedups capability gaps", async () => {
    for (let i = 0; i < 5; i++) {
      app.ingest({
        event_type: "task_unfulfilled",
        severity: "WARNING",
        source: "grisha_core",
        module: "executor",
        task_id: `t_cap_${i}`,
        metadata: {
          status: "failed",
          reason_category: "missing_capability",
          missing_capability: "xlsx_export",
        },
      });
    }
    await sleep(2500);

    const jobs = app.db.all(
      "SELECT * FROM analysis_jobs WHERE fingerprint = ?",
      ["cap:xlsx_export"],
    );
    expect(jobs.length).toBe(1);

    const caps = app.db.all<{ occurrences: number }>(
      "SELECT occurrences FROM capabilities WHERE name = ?",
      ["xlsx_export"],
    );
    expect(caps[0].occurrences).toBe(5);
  });

  it("does not analyse policy restrictions", async () => {
    app.ingest({
      event_type: "task_unfulfilled",
      severity: "INFO",
      source: "grisha_core",
      module: "executor",
      task_id: "t_policy",
      metadata: { status: "blocked", reason_category: "policy_restriction" },
    });
    await sleep(1500);
    const jobs = app.db.all(
      "SELECT * FROM analysis_jobs WHERE trigger_type = 'capability_gap'",
    );
    expect(jobs.length).toBe(0);
  });

  it("respects error cooldown", async () => {
    const payload = {
      event_type: "operation_error",
      severity: "ERROR",
      source: "grisha_core",
      module: "api",
      operation: "call",
      error_type: "Timeout",
      error_message: "upstream timeout",
      task_id: "t_dup",
    };
    app.ingest(payload);
    await sleep(1500);
    app.ingest({ ...payload, task_id: "t_dup2" });
    await sleep(1500);

    const jobs = app.db.all(
      "SELECT * FROM analysis_jobs WHERE trigger_type = 'observer_error'",
    );
    expect(jobs.length).toBe(1);
  });

  it("returns status", async () => {
    const st = await app.status();
    expect(["OBSERVING", "ANALYZING", "PUBLISHING", "RUNNING"]).toContain(st.state);
    expect(st.collector).toBeTruthy();
    expect(st.token_budget).toBeTruthy();
  });
});
