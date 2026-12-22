import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvolutionApp } from "../src/app/main.js";
import { EvolutionApiServer } from "../src/api/server.js";

const AGENT_TOKEN = "wave2-agent-token";
const INGEST_TOKEN = "wave2-ingest-token";

describe("Wave 2: storage, retention, FTS, query API", () => {
  let dir: string;
  let app: EvolutionApp;
  let server: EvolutionApiServer;
  let base: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "evo-wave2-"));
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
    max_db_bytes: 2000000
    soft_db_bytes: 1200000
    hard_db_bytes: 1800000
    reserve_bytes: 100000
    check_interval_seconds: 60
    maintenance_interval_seconds: 60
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
    server = new EvolutionApiServer(app, {
      host: "127.0.0.1",
      port: 0,
      agentToken: AGENT_TOKEN,
      ingestToken: INGEST_TOKEN,
      maxBodyBytes: 2 * 1024 * 1024,
      rateLimitPerMinute: 1000,
    });
    await server.start();
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server.stop();
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  async function ingest(events: Record<string, unknown>[]) {
    const res = await fetch(`${base}/api/v1/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${INGEST_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ events }),
    });
    return res;
  }

  async function waitForCount(expected: number) {
    await vi.waitFor(
      async () => {
        if (app.eventRepo.count() < expected) throw new Error("events not persisted yet");
      },
      { timeout: 3000, interval: 25 },
    );
  }

  it("supports FTS search, OpenAPI and guarded read-only SQL", async () => {
    expect(
      (
        await ingest([
          {
            event_type: "message_received",
            severity: "INFO",
            source: "grisha_core",
            conversation_id: "tg:wave2",
            message_id: "msg_wave2_1",
            message_role: "user",
            message_text: "уникальноеслово для поиска",
          },
          {
            event_type: "turn_empty_response",
            severity: "ERROR",
            source: "grisha_core",
            conversation_id: "tg:wave2",
            turn_id: "turn_wave2",
            error_message: "empty model response uniqueerror",
          },
        ])
      ).status,
    ).toBe(202);
    await waitForCount(2);

    const search = await fetch(`${base}/api/v1/logs?q=${encodeURIComponent("уникальноеслово")}`, {
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(search.status).toBe(200);
    const searchBody = (await search.json()) as { items: Array<Record<string, unknown>> };
    expect(searchBody.items.length).toBe(1);
    expect(searchBody.items[0].event_id).toBeTruthy();

    const openapi = await fetch(`${base}/api/v1/openapi.json`, {
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(openapi.status).toBe(200);
    const spec = (await openapi.json()) as { openapi?: string };
    expect(spec.openapi).toBe("3.0.3");

    const sql = await fetch(`${base}/api/v1/logs/sql`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: "SELECT event_id, event_type FROM events ORDER BY timestamp ASC" }),
    });
    expect(sql.status).toBe(200);
    const sqlBody = (await sql.json()) as {
      columns: string[];
      rows: Array<Record<string, unknown>>;
      truncated: boolean;
    };
    expect(sqlBody.columns).toEqual(["event_id", "event_type"]);
    expect(sqlBody.rows.length).toBe(2);
    expect(sqlBody.truncated).toBe(false);

    const limited = await fetch(`${base}/api/v1/logs/sql`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query:
          "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 600) SELECT x FROM cnt",
      }),
    });
    expect(limited.status).toBe(200);
    const limitedBody = (await limited.json()) as { rows: unknown[]; truncated: boolean };
    expect(limitedBody.rows.length).toBe(500);
    expect(limitedBody.truncated).toBe(true);

    for (const query of [
      "DELETE FROM events",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM not_allowed_table",
      "SELECT 1; DROP TABLE events",
      "PRAGMA table_info(events)",
    ]) {
      const bad = await fetch(`${base}/api/v1/logs/sql`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${AGENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query }),
      });
      expect(bad.status).toBe(400);
    }

    const bundles = app.logQuery.getTurnBundle("turn_wave2");
    expect(bundles.events.length).toBe(1);
    const agg = app.logQuery.aggregate("count", "event_type");
    expect(agg.length).toBeGreaterThanOrEqual(2);
  });

  it("returns 507 when storage is full", async () => {
    const original = app.canAcceptIngest.bind(app);
    app.canAcceptIngest = () => false;
    try {
      const res = await ingest([{ event_type: "message_received", source: "grisha_core" }]);
      expect(res.status).toBe(507);
    } finally {
      app.canAcceptIngest = original;
    }
  });

  it("prunes oldest events when over the soft limit", async () => {
    const events = Array.from({ length: 80 }, (_, idx) => ({
      event_type: "message_received",
      severity: "INFO",
      source: "grisha_core",
      conversation_id: "tg:quota",
      message_id: `quota_${idx}`,
      message_role: "user",
      message_text: `quota-${idx}-${"x".repeat(8000)}`,
    }));
    const res = await ingest(events);
    expect(res.status).toBe(202);
    await waitForCount(80);

    app.storageManager.maintain();
    const status = app.storageManager.getStatus();
    expect(status.pruned_events).toBeGreaterThan(0);
    expect(app.eventRepo.count()).toBeLessThan(80);
    expect(status.soft_bytes).toBe(1200000);
    expect(app.db.all("SELECT * FROM storage_stats").length).toBe(1);
  });
});
