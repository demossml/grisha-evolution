import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventValidator } from "../src/collector/eventValidator.js";
import {
  EventType,
  Severity,
  newId,
  nowIso,
  type Event,
} from "../src/collector/eventModels.js";
import { EvolutionLifecycle, SystemState } from "../src/app/lifecycle.js";
import { getHttpConfig, assertHttpConfig } from "../src/api/config.js";
import { buildOpenApi } from "../src/api/openapi.js";
import { Database } from "../src/storage/database.js";
import {
  EventRepository,
  ErrorRepository,
  AnalysisRepository,
  TaskRepository,
  CooldownRepository,
} from "../src/storage/repositories.js";
import { InvestigationRepository } from "../src/investigation/investigationRepository.js";
import { StorageManager } from "../src/storage/storageManager.js";
import { LogQueryService, SqlValidationError } from "../src/query/logQueryService.js";
import { EvolutionApp } from "../src/app/main.js";
import { EvolutionApiServer } from "../src/api/server.js";

function makeEvent(overrides: Partial<Event> = {}): Event {
  return {
    event_id: `evt_${Math.random().toString(36).slice(2)}`,
    event_type: EventType.API_ERROR,
    timestamp: nowIso(),
    severity: Severity.ERROR,
    source: "grisha_core",
    metadata: {},
    ...overrides,
  } as Event;
}

describe("EventValidator, lifecycle, HTTP config and OpenAPI", () => {
  it("validates fields and critical severity", () => {
    const validator = new EventValidator();
    expect(validator.validate(null)).toEqual({ ok: false, error: "event must be an object" });
    expect(validator.validate("bad")).toEqual({ ok: false, error: "event must be an object" });
    expect(validator.validate({ event_type: "operation_error", source: "" })).toEqual({
      ok: false,
      error: "missing required field: source",
    });
    expect(validator.validate({ event_type: "operation_error", source: "x", severity: "NOPE" })).toEqual({
      ok: false,
      error: "invalid severity: NOPE",
    });
    expect(validator.isCritical(makeEvent({ severity: Severity.CRITICAL }))).toBe(true);
    expect(validator.isCritical(makeEvent({ severity: Severity.FATAL }))).toBe(true);
    expect(validator.isCritical(makeEvent({ severity: Severity.ERROR }))).toBe(false);
    expect(newId("inv")).toMatch(/^inv_[a-f0-9]{12}$/);
    expect(nowIso()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("handles lifecycle pauses and active states", () => {
    const lifecycle = new EvolutionLifecycle();
    expect(lifecycle.state).toBe(SystemState.STOPPED);
    expect(lifecycle.isActive).toBe(false);
    lifecycle.pause();
    expect(lifecycle.state).toBe(SystemState.STOPPED);
    lifecycle.transition(SystemState.OBSERVING);
    expect(lifecycle.isActive).toBe(true);
    lifecycle.pause();
    expect(lifecycle.state).toBe(SystemState.PAUSED);
    lifecycle.resume();
    expect(lifecycle.state).toBe(SystemState.RUNNING);
    lifecycle.transition(SystemState.ERROR);
    lifecycle.pause();
    expect(lifecycle.state).toBe(SystemState.ERROR);
  });

  it("reads HTTP config defaults/overrides and exposes OpenAPI", () => {
    expect(getHttpConfig({})).toEqual({
      host: "127.0.0.1",
      port: 4100,
      agentToken: "",
      ingestToken: "",
      maxBodyBytes: 5 * 1024 * 1024,
      rateLimitPerMinute: 300,
    });
    expect(
      getHttpConfig({
        EVOLUTION_HOST: "0.0.0.0",
        EVOLUTION_PORT: "0",
        EVOLUTION_AGENT_TOKEN: "a",
        EVOLUTION_INGEST_TOKEN: "i",
        EVOLUTION_MAX_BODY_BYTES: "-1",
        EVOLUTION_RATE_LIMIT_PER_MINUTE: "0",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: 4100,
      agentToken: "a",
      ingestToken: "i",
      maxBodyBytes: 5 * 1024 * 1024,
      rateLimitPerMinute: 300,
    });
    expect(() => assertHttpConfig(getHttpConfig({}))).toThrow("EVOLUTION_AGENT_TOKEN is required");
    expect(() =>
      assertHttpConfig(getHttpConfig({ EVOLUTION_AGENT_TOKEN: "a" })),
    ).toThrow("EVOLUTION_INGEST_TOKEN is required");
    expect(() =>
      assertHttpConfig(getHttpConfig({ EVOLUTION_AGENT_TOKEN: "a", EVOLUTION_INGEST_TOKEN: "b" })),
    ).not.toThrow();

    const openapi = buildOpenApi();
    expect(openapi.openapi).toBe("3.0.3");
    expect(JSON.stringify(openapi)).toContain("/api/v1/logs/sql");
    expect(JSON.stringify(openapi)).toContain("investigations/{investigation_id}/cancel");
  });
});

describe("Database, repositories and storage manager", () => {
  let dir: string;
  let db: Database;
  let eventRepo: EventRepository;
  let errorRepo: ErrorRepository;
  let analysisRepo: AnalysisRepository;
  let taskRepo: TaskRepository;
  let cooldownRepo: CooldownRepository;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evo-edge-"));
    db = new Database(join(dir, "test.db"));
    expect(() => db.raw()).toThrow("Database not connected");
    db.connect();
    eventRepo = new EventRepository(db);
    errorRepo = new ErrorRepository(db);
    analysisRepo = new AnalysisRepository(db);
    taskRepo = new TaskRepository(db);
    cooldownRepo = new CooldownRepository(db);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("filters events, messages, fingerprints, traces and deletes old events", () => {
    const old = makeEvent({
      event_id: "evt_old",
      event_type: EventType.MESSAGE_RECEIVED,
      timestamp: "2020-01-01T00:00:00.000Z",
      conversation_id: "c1",
      turn_id: "t1",
      message_id: "m1",
      message_text: "old secret text",
      error_message: "boom",
      module: "mod",
      task_id: "task1",
      trace_id: "trace1",
      fingerprint: "fp1",
    });
    const fresh = makeEvent({
      event_id: "evt_new",
      event_type: EventType.MESSAGE_SENT,
      timestamp: nowIso(),
      severity: Severity.INFO,
      conversation_id: "c1",
      turn_id: "t1",
      message_id: "m2",
      message_text: "new answer",
      metadata: { text: "fallback" },
    });
    eventRepo.save(old);
    eventRepo.save(fresh);
    expect(eventRepo.get("evt_old")).toMatchObject({ event_id: "evt_old" });
    expect(eventRepo.get("missing")).toBeNull();
    expect(eventRepo.count()).toBe(2);

    expect(eventRepo.list({ type: "message_received" })).toHaveLength(1);
    expect(eventRepo.list({ severity: "ERROR" })).toHaveLength(1);
    expect(eventRepo.list({ module: "mod" })).toHaveLength(1);
    expect(eventRepo.list({ task_id: "task1" })).toHaveLength(1);
    expect(eventRepo.list({ trace_id: "trace1" })).toHaveLength(1);
    expect(eventRepo.list({ conversation_id: "c1" })).toHaveLength(2);
    expect(eventRepo.list({ turn_id: "t1" })).toHaveLength(2);
    expect(eventRepo.list({ message_id: "m1" })).toHaveLength(1);
    expect(eventRepo.list({ from: "2025-01-01", to: "2026-12-31" })).toHaveLength(1);
    expect(eventRepo.list({ q: "secret" })).toHaveLength(1);
    expect(eventRepo.list({ q: "new answer" })).toHaveLength(1);
    expect(eventRepo.list({ q: 'quote"', limit: 1 })).toHaveLength(0);
    expect(eventRepo.list({ limit: 0 })).toHaveLength(1);
    expect(eventRepo.list({ limit: 999 })).toHaveLength(2);

    const page1 = eventRepo.list({ limit: 1 });
    expect(page1).toHaveLength(1);
    const cursor = `${page1[0]!.timestamp}|${page1[0]!.event_id}`;
    const page2 = eventRepo.list({ limit: 1, cursor });
    expect(page2).toHaveLength(1);
    expect(page2[0]!.event_id).toBe("evt_old");

    expect(eventRepo.messagesByConversation("c1", 50)).toHaveLength(2);
    expect(eventRepo.messagesByConversation("missing")).toHaveLength(0);
    expect(eventRepo.byFingerprint("fp1", 5)).toHaveLength(1);
    expect(eventRepo.byTrace("trace1")).toHaveLength(1);
    expect(eventRepo.byTrace("missing")).toHaveLength(0);
    expect(eventRepo.deleteOlderThan(1)).toBe(1);
    expect(eventRepo.count()).toBe(1);
    expect(eventRepo.deleteOlderThan(36500)).toBe(0);
  });

  it("upserts errors, tasks and analysis jobs with dedup and statuses", () => {
    const event = makeEvent({ event_id: "e1", fingerprint: "fp", error_message: "first" });
    const first = errorRepo.upsertFromEvent(event);
    expect(first.is_new).toBe(true);
    const second = errorRepo.upsertFromEvent(
      makeEvent({ event_id: "e2", fingerprint: "fp", error_message: "second", module: "m" }),
    );
    expect(second.is_new).toBe(false);
    expect(second.occurrences).toBe(2);
    expect(errorRepo.getByFingerprint("fp")).toMatchObject({ occurrences: 2, module: "m" });
    expect(errorRepo.getByFingerprint("missing")).toBeNull();
    expect(errorRepo.list(50)).toHaveLength(1);
    expect(errorRepo.list(50, "open")).toHaveLength(1);
    expect(errorRepo.list(50, "closed")).toHaveLength(0);
    errorRepo.setLastAnalysis("fp", "anl");
    expect(errorRepo.getByFingerprint("fp")).toMatchObject({ last_analysis_id: "anl" });

    taskRepo.upsert("t1", { status: "running", metadata: "{}" });
    taskRepo.upsert("t1", { status: "failed" });
    expect(db.get("SELECT status FROM tasks WHERE task_id = ?", ["t1"])).toEqual({
      status: "failed",
    });

    const a1 = analysisRepo.createJob({ triggerType: "observer", priority: "P2", fingerprint: "f1" });
    expect(a1).toBeTruthy();
    expect(analysisRepo.createJob({ triggerType: "observer", fingerprint: "f1" })).toBeNull();
    const low = analysisRepo.createJob({ triggerType: "manual", priority: "P5" })!;
    const high = analysisRepo.createJob({ triggerType: "manual", priority: "P0" })!;
    const claimed = analysisRepo.claimNext();
    expect(claimed?.analysis_id).toBe(high);
    expect(analysisRepo.listQueued().map((j) => j.analysis_id)).toContain(a1);
    analysisRepo.updateStatus(high, "analyzing");
    analysisRepo.updateStatus(high, "completed", { tokenUsage: 12, resultSummary: "ok" });
    analysisRepo.updateStatus(low, "parsed");
    analysisRepo.updateStatus(low, "failed", { errorMessage: "boom" });
    const row = db.get<{ status: string; token_usage: number; completed_at: string }>(
      "SELECT status, token_usage, completed_at FROM analysis_jobs WHERE analysis_id = ?",
      [high],
    );
    expect(row?.status).toBe("completed");
    expect(row?.token_usage).toBe(12);
    expect(row?.completed_at).toBeTruthy();

    const reportId = analysisRepo.saveReport({ analysisId: high, title: "T", fullReport: "F" });
    expect(analysisRepo.getReport(reportId)).toMatchObject({ title: "T" });
    expect(analysisRepo.getReport("missing")).toBeNull();
    expect(analysisRepo.listReports()).toHaveLength(1);
    expect(analysisRepo.getDailyTokenUsage("2099-01-01")).toBe(0);
    analysisRepo.addTokenUsage(10, "2099-01-01");
    analysisRepo.addTokenUsage(5, "2099-01-01");
    expect(analysisRepo.getDailyTokenUsage("2099-01-01")).toBe(15);
    expect(analysisRepo.claimNext()).toBeTruthy();
    expect(analysisRepo.claimNext()).toBeNull();

    db.execute("UPDATE analysis_jobs SET status = 'analyzing' WHERE analysis_id = ?", [high]);
    expect(db.recoverStaleJobs()).toBe(2);
    expect(db.sizeBytes()).toBeGreaterThan(0);
  });

  it("covers cooldown decisions", () => {
    expect(cooldownRepo.shouldAnalyze("new", { isNew: true, isCritical: false })).toEqual({
      should: true,
      reason: "new_fingerprint",
    });
    expect(cooldownRepo.shouldAnalyze("no-row", { isNew: false, isCritical: false })).toEqual({
      should: true,
      reason: "no_cooldown_record",
    });

    db.execute(
      "INSERT INTO errors (error_id, fingerprint, first_seen, last_seen, occurrences, severity, status, last_analysis_id, last_analysis_at) VALUES (?,?,?,?,?,?,?,?,?)",
      ["err1", "err-fp", nowIso(), nowIso(), 1, "ERROR", "open", "anl_old", nowIso()],
    );
    expect(cooldownRepo.shouldAnalyze("err-fp", { isNew: false, isCritical: false, cooldownMinutes: 60 })).toEqual({
      should: false,
      reason: "in_cooldown_from_errors_table",
    });

    const old = new Date(Date.now() - 2 * 3600_000).toISOString();
    const recent = new Date(Date.now() - 10 * 60_000).toISOString();
    const half = new Date(Date.now() - 35 * 60_000).toISOString();
    db.execute(
      "INSERT INTO analysis_cooldowns (fingerprint, last_analysis_at, analysis_count_day, day_key) VALUES (?,?,?,?)",
      ["cooldown-old", old, 1, nowIso().slice(0, 10)],
    );
    expect(cooldownRepo.shouldAnalyze("cooldown-old", { isNew: false, isCritical: false, cooldownMinutes: 60 })).toEqual({
      should: true,
      reason: "cooldown_expired",
    });

    db.execute(
      "INSERT INTO analysis_cooldowns (fingerprint, last_analysis_at, analysis_count_day, day_key) VALUES (?,?,?,?)",
      ["cooldown-recent", recent, 1, nowIso().slice(0, 10)],
    );
    expect(cooldownRepo.shouldAnalyze("cooldown-recent", { isNew: false, isCritical: false, cooldownMinutes: 60 })).toEqual({
      should: false,
      reason: "in_cooldown",
    });
    expect(
      cooldownRepo.shouldAnalyze("cooldown-recent", { isNew: false, isCritical: true, cooldownMinutes: 60 }),
    ).toEqual({ should: false, reason: "critical_in_cooldown" });

    db.execute(
      "INSERT INTO analysis_cooldowns (fingerprint, last_analysis_at, analysis_count_day, day_key) VALUES (?,?,?,?)",
      ["cooldown-half", half, 1, nowIso().slice(0, 10)],
    );
    expect(
      cooldownRepo.shouldAnalyze("cooldown-half", {
        isNew: false,
        cooldownMinutes: 60,
        occurrences: 50,
      }),
    ).toEqual({ should: true, reason: "high_occurrence_escalation" });

    db.execute(
      "INSERT INTO analysis_cooldowns (fingerprint, last_analysis_at, analysis_count_day, day_key) VALUES (?,?,?,?)",
      ["cooldown-daily", recent, 3, nowIso().slice(0, 10)],
    );
    expect(cooldownRepo.shouldAnalyze("cooldown-daily", { isNew: false, isCritical: false })).toEqual({
      should: false,
      reason: "daily_limit_reached",
    });
    expect(
      cooldownRepo.shouldAnalyze("cooldown-daily", { isNew: false, isCritical: true }),
    ).toEqual({ should: false, reason: "critical_in_cooldown" });

    cooldownRepo.markAnalysed("mark-fp");
    cooldownRepo.markAnalysed("mark-fp");
    const row = db.get<{ analysis_count_day: number }>(
      "SELECT analysis_count_day FROM analysis_cooldowns WHERE fingerprint = ?",
      ["mark-fp"],
    );
    expect(row?.analysis_count_day).toBe(2);
    db.execute("UPDATE analysis_cooldowns SET day_key = 'yesterday' WHERE fingerprint = ?", ["mark-fp"]);
    cooldownRepo.markAnalysed("mark-fp");
    expect(
      db.get<{ analysis_count_day: number }>(
        "SELECT analysis_count_day FROM analysis_cooldowns WHERE fingerprint = ?",
        ["mark-fp"],
      )?.analysis_count_day,
    ).toBe(1);
  });

  it("manages investigation lifecycle and cancellation", () => {
    const repo = new InvestigationRepository(db);
    expect(repo.list()).toEqual([]);
    expect(repo.claimNext()).toBeNull();
    expect(repo.cancel("missing")).toEqual({ ok: false, error: "investigation_not_found" });
    expect(repo.canAutoInvestigate("fp", 60)).toBe(true);
    repo.markAutoInvestigated("fp");
    expect(repo.canAutoInvestigate("fp", 60)).toBe(false);
    db.execute(
      "UPDATE investigation_cooldowns SET last_investigation_at = ? WHERE fingerprint = ?",
      ["not-a-date", "fp"],
    );
    expect(repo.canAutoInvestigate("fp", 60)).toBe(true);

    const queued = repo.create({
      trigger: "manual",
      question: "q",
      scope: { kind: "all" },
      context: { a: 1 },
      budget: { max_tokens: 100 },
      fingerprint: "fp",
    });
    expect(repo.activeCount()).toBe(1);
    expect(repo.get(queued.investigation_id)).toMatchObject({ status: "queued" });
    expect(repo.list(0)).toHaveLength(1);
    expect(repo.cancel(queued.investigation_id)).toEqual({ ok: true, status: "cancelled" });
    expect(repo.isCancelRequested(queued.investigation_id)).toBe(true);
    expect(repo.cancel(queued.investigation_id)).toEqual({
      ok: false,
      error: "cannot_cancel_cancelled",
    });

    const running = repo.create({ trigger: "manual", question: "q2" });
    const claimed = repo.claimNext();
    expect(claimed?.investigation_id).toBe(running.investigation_id);
    expect(repo.cancel(running.investigation_id)).toEqual({ ok: true, status: "cancelling" });
    expect(repo.isCancelRequested(running.investigation_id)).toBe(true);
    repo.markCancelled(running.investigation_id, 42);
    expect(repo.get(running.investigation_id)).toMatchObject({
      status: "cancelled",
      tokens_used: 42,
    });

    const completed = repo.create({ trigger: "manual", question: "q3" });
    repo.claimNext();
    repo.complete(completed.investigation_id, { reportId: "rpt", summary: "done", tokensUsed: 7 });
    expect(repo.get(completed.investigation_id)).toMatchObject({
      status: "completed",
      report_id: "rpt",
      tokens_used: 7,
    });
    expect(repo.cancel(completed.investigation_id)).toEqual({
      ok: false,
      error: "cannot_cancel_completed",
    });

    const failed = repo.create({ trigger: "manual", question: "q4" });
    repo.claimNext();
    repo.fail(failed.investigation_id, "boom", 3);
    expect(repo.get(failed.investigation_id)).toMatchObject({
      status: "failed",
      error_message: "boom",
      tokens_used: 3,
    });
    expect(repo.activeCount()).toBe(0);
  });

  it("manages storage status and age retention", () => {
    const manager = new StorageManager(db, {
      maxBytes: 10_000_000,
      softBytes: 8_000_000,
      hardBytes: 9_000_000,
      reserveBytes: 100_000,
      ordinaryRetentionDays: 30,
      checkIntervalMs: 1000,
      maintenanceIntervalMs: 1000,
    });
    expect(manager.maxBytes).toBe(10_000_000);
    expect(manager.usableBytes).toBe(9_000_000);
    expect(manager.isFull()).toBe(false);
    expect(manager.canAccept()).toBe(true);
    const status = manager.getStatus();
    expect(status.max_bytes).toBe(10_000_000);
    expect(status.events_count).toBe(0);
    expect(status.alert).toBeNull();
    expect(status.full).toBe(false);
    expect(manager.maintain().full).toBe(false);

    let calls = 0;
    const deleted = manager.applyAgeRetention(() => {
      calls += 1;
      return calls === 1 ? 5000 : 100;
    });
    expect(deleted).toBe(5100);
    expect(calls).toBe(2);
    const after = manager.getStatus();
    expect(after.pruned_events).toBe(5100);
    expect(after.last_prune_at).toBeTruthy();
    expect(manager.maintain().pruned_events).toBe(5100);
  });
});

describe("LogQueryService", () => {
  let dir: string;
  let db: Database;
  let eventRepo: EventRepository;
  let service: LogQueryService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evo-query-"));
    db = new Database(join(dir, "test.db"));
    db.connect();
    eventRepo = new EventRepository(db);
    service = new LogQueryService(db, eventRepo);
    eventRepo.save(
      makeEvent({
        event_id: "m1",
        event_type: EventType.MESSAGE_RECEIVED,
        timestamp: "2026-01-01T00:00:00.000Z",
        conversation_id: "c1",
        turn_id: "t1",
        message_id: "m1",
        message_text: "first",
        severity: Severity.INFO,
        module: "mod",
        trace_id: "tr1",
      }),
    );
    eventRepo.save(
      makeEvent({
        event_id: "m2",
        event_type: EventType.MESSAGE_SENT,
        timestamp: "2026-01-01T00:00:01.000Z",
        conversation_id: "c1",
        turn_id: "t1",
        message_id: "m2",
        message_text: "second",
        severity: Severity.ERROR,
        module: "mod",
        trace_id: "tr1",
      }),
    );
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns messages, windows, trace, turn bundle and aggregates", () => {
    expect(service.queryLogs({ conversation_id: "c1" })).toHaveLength(2);
    expect(service.getRecentMessages("c1", 10).map((m) => m.message_id)).toEqual(["m1", "m2"]);
    expect(service.getRecentMessages("missing")).toEqual([]);
    expect(service.getMessageWindow("missing")).toEqual([]);
    expect(service.getMessageWindow("m1").map((m) => m.message_id)).toEqual(["m1", "m2"]);
    expect(service.getMessageWindow("m2").map((m) => m.message_id)).toEqual(["m1", "m2"]);
    expect(service.getTrace("tr1")).toHaveLength(2);
    const bundle = service.getTurnBundle("t1");
    expect(bundle.events).toHaveLength(2);
    expect(bundle.messages).toHaveLength(2);
    expect(service.aggregate("count", "event_type")).toEqual(
      expect.arrayContaining([
        { key: "message_received", value: 1 },
        { key: "message_sent", value: 1 },
      ]),
    );
    expect(service.aggregate("count", "severity", { severity: "ERROR" })).toEqual([
      { key: "ERROR", value: 1 },
    ]);
    expect(() => service.aggregate("bad", "event_type")).toThrow(SqlValidationError);
    expect(() => service.aggregate("count", "bad")).toThrow(SqlValidationError);

    db.execute(
      "INSERT INTO log_messages (message_id, event_id, conversation_id, role, text, timestamp) VALUES (?,?,?,?,?,?)",
      ["orphan", "e_orphan", null, "user", "orphan", nowIso()],
    );
    expect(service.getMessageWindow("orphan")).toHaveLength(1);
  });

  it("validates read-only SQL and truncates at 500 rows", () => {
    expect(() => service.readSql("")).toThrow("sql_empty");
    expect(() => service.readSql("SELECT 1; SELECT 2")).toThrow("multiple_statements_not_allowed");
    expect(() => service.readSql("DELETE FROM events")).toThrow("only_select_or_with");
    expect(() => service.readSql("WITH x AS (SELECT 1) DELETE FROM events")).toThrow(
      "sql_keyword_not_allowed",
    );
    expect(() => service.readSql("SELECT * FROM sqlite_master")).toThrow(
      "sqlite_internal_table_not_allowed",
    );
    expect(() => service.readSql("SELECT * FROM secret_table")).toThrow(
      "table_not_allowed:secret_table",
    );
    expect(() => service.readSql("FOO")).toThrow("only_select_or_with");
    expect(() => service.readSql("WITH")).toThrow("select_required");

    expect(service.readSql("SELECT event_id FROM events ORDER BY event_id")).toEqual(
      expect.objectContaining({ columns: ["event_id"], truncated: false }),
    );
    expect(service.readSql("/* comment */ SELECT COUNT(*) AS c FROM events -- tail").rows).toEqual([
      { c: 2 },
    ]);
    expect(
      service.readSql(
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 600) SELECT x FROM cnt",
      ),
    ).toEqual(expect.objectContaining({ truncated: true }));
  });
});

describe("Evolution HTTP API edge cases", () => {
  let dir: string;
  let app: EvolutionApp;
  let server: EvolutionApiServer;
  let base: string;
  const AGENT_TOKEN = "edge-agent";
  const INGEST_TOKEN = "edge-ingest";

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "evo-api-edge-"));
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
    automatic_analysis: false
    investigation_enabled: false
  storage:
    path: "${dbPath.replace(/\\/g, "/")}"
    wal: true
  github:
    enabled: false
  observer:
    cooldown_minutes: 60
`,
      "utf8",
    );
    app = new EvolutionApp(cfg);
    app.db.path = dbPath;
    await app.start();
    server = new EvolutionApiServer(app, {
      host: "127.0.0.1",
      port: 0,
      agentToken: AGENT_TOKEN,
      ingestToken: INGEST_TOKEN,
      maxBodyBytes: 256,
      rateLimitPerMinute: 1000,
    });
    await server.start();
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server.stop();
    await server.stop();
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("enforces methods, auth, JSON validation and payload limits", async () => {
    expect((await fetch(`${base}/unknown`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/events`)).status).toBe(405);
    expect((await fetch(`${base}/api/v1/status`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/api/v1/status`, {
          headers: { authorization: "Bearer wrong" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${base}/api/v1/logs/sql`, {
          method: "POST",
          headers: { authorization: `Bearer ${AGENT_TOKEN}`, "content-type": "application/json" },
          body: "not json",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${base}/api/v1/logs/sql`, {
          method: "POST",
          headers: { authorization: `Bearer ${AGENT_TOKEN}`, "content-type": "application/json" },
          body: "[]",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${base}/api/v1/events`, {
          method: "POST",
          headers: { authorization: `Bearer ${INGEST_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ events: Array.from({ length: 101 }, () => ({ event_type: "custom", source: "grisha_core" })) }),
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await fetch(`${base}/api/v1/events`, {
          method: "POST",
          headers: { authorization: `Bearer ${INGEST_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ event_type: "custom", source: "grisha_core", payload: "x".repeat(500) }),
        })
      ).status,
    ).toBe(413);
    const ingest = await fetch(`${base}/api/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${INGEST_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ events: [null, "bad", { event_type: "custom", source: "grisha_core" }] }),
    });
    expect(ingest.status).toBe(202);
    expect(await ingest.json()).toEqual({ ok: true, accepted: 1, rejected: 2 });
  });

  it("returns 404s, lists and SQL errors", async () => {
    const auth = { authorization: `Bearer ${AGENT_TOKEN}`, "content-type": "application/json" };
    expect((await fetch(`${base}/api/v1/logs/missing`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/api/v1/reports/missing`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/api/v1/investigations/missing`, { headers: auth })).status).toBe(404);
    expect(
      (await fetch(`${base}/api/v1/investigations/missing/cancel`, { method: "POST", headers: auth })).status,
    ).toBe(404);
    const created = await fetch(`${base}/api/v1/investigations`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ trigger: "manual", scope: { fingerprint: "scope-fp" } }),
    });
    expect(created.status).toBe(202);
    const createdBody = (await created.json()) as { investigation_id: string };
    expect((await fetch(`${base}/api/v1/investigations?limit=xx`, { headers: auth })).status).toBe(200);
    expect(
      (
        await fetch(`${base}/api/v1/logs/query`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ limit: 1, severity: "ERROR" }),
        })
      ).status,
    ).toBe(200);
    const sqlError = await fetch(`${base}/api/v1/logs/sql`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ query: "DELETE FROM events" }),
    });
    expect(sqlError.status).toBe(400);
    const badReport = await fetch(`${base}/api/v1/reports/missing`, { headers: auth });
    expect(badReport.status).toBe(404);
    const cancel = await fetch(`${base}/api/v1/investigations/${createdBody.investigation_id}/cancel`, {
      method: "POST",
      headers: auth,
    });
    expect(cancel.status).toBe(200);
    expect(
      (await fetch(`${base}/api/v1/investigations/${createdBody.investigation_id}/cancel`, {
        method: "POST",
        headers: auth,
      })).status,
    ).toBe(409);
  });

  it("rate limits agent requests and handles empty/status endpoints", async () => {
    const auth = { authorization: `Bearer ${AGENT_TOKEN}` };
    await fetch(`${base}/api/v1/status`, { headers: auth });
    await fetch(`${base}/api/v1/status`, { headers: auth });
    // The configured rate limit is high in this suite; construct a dedicated low-limit server.
    const limited = new EvolutionApiServer(app, {
      host: "127.0.0.1",
      port: 0,
      agentToken: AGENT_TOKEN,
      ingestToken: INGEST_TOKEN,
      maxBodyBytes: 1024,
      rateLimitPerMinute: 1,
    });
    await limited.start();
    try {
      const limitedBase = `http://127.0.0.1:${limited.port}`;
      expect((await fetch(`${limitedBase}/api/v1/status`, { headers: auth })).status).toBe(200);
      expect((await fetch(`${limitedBase}/api/v1/status`, { headers: auth })).status).toBe(429);
      expect((await fetch(`${limitedBase}/api/v1/openapi.json`, { headers: auth })).status).toBe(429);
    } finally {
      await limited.stop();
    }
  });
});
