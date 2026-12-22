import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvolutionApp } from "../src/app/main.js";
import { EvolutionApiServer } from "../src/api/server.js";

const AGENT_TOKEN = "agent-test-token";
const INGEST_TOKEN = "ingest-test-token";

describe("Evolution HTTP API", () => {
  let dir: string;
  let app: EvolutionApp;
  let server: EvolutionApiServer;
  let base: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "evo-api-"));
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
      maxBodyBytes: 1024 * 1024,
    });
    await server.start();
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server.stop();
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("requires auth and separates agent/ingest scopes", async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/api/v1/status`)).status).toBe(401);
    expect(
      (await fetch(`${base}/api/v1/status`, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } }))
        .status,
    ).toBe(200);
    expect(
      (await fetch(`${base}/api/v1/status`, { headers: { authorization: `Bearer ${INGEST_TOKEN}` } }))
        .status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/api/v1/events`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${AGENT_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ event_type: "message_received", source: "grisha_core" }),
        })
      ).status,
    ).toBe(403);
  });

  it("ingests events, redacts secrets and exposes filtered logs/messages", async () => {
    const ingest = await fetch(`${base}/api/v1/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${INGEST_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        events: [
          {
            event_type: "message_received",
            severity: "INFO",
            source: "grisha_core",
            service: "agent",
            channel: "telegram",
            conversation_id: "tg:1",
            turn_id: "turn_1",
            message_id: "msg_1",
            message_role: "user",
            message_text: "hello api_key=sk-secretvalue123456789012345",
          },
          {
            event_type: "turn.empty_response",
            severity: "ERROR",
            source: "grisha_core",
            service: "api",
            conversation_id: "tg:1",
            turn_id: "turn_1",
            provider: "deepseek",
            model: "deepseek-v4-pro",
            error_message: "empty",
          },
        ],
      }),
    });
    expect(ingest.status).toBe(202);
    const accepted = (await ingest.json()) as { accepted: number; rejected: number };
    expect(accepted).toEqual({ ok: true, accepted: 2, rejected: 0 });

    const logs = await vi.waitFor(
      async () => {
        const res = await fetch(`${base}/api/v1/logs?conversation_id=tg%3A1`, {
          headers: { authorization: `Bearer ${AGENT_TOKEN}` },
        });
        const body = (await res.json()) as { items?: Array<Record<string, unknown>> };
        if (body.items?.length !== 2) throw new Error("events not persisted yet");
        return body.items;
      },
      { timeout: 2000, interval: 25 },
    );
    expect(logs.some((item) => item.event_type === "message_received")).toBe(true);
    const raw = JSON.stringify(logs);
    expect(raw).not.toContain("sk-secretvalue123456789012345");
    expect(raw).toContain("REDACTED");

    const messages = await fetch(`${base}/api/v1/conversations/tg%3A1/messages`, {
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(messages.status).toBe(200);
    const messagesBody = (await messages.json()) as { items: Array<Record<string, unknown>> };
    expect(messagesBody.items.length).toBe(1);
    expect(String(messagesBody.items[0].text)).toContain("REDACTED");

    const query = await fetch(`${base}/api/v1/logs/query`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "turn.empty_response", severity: "ERROR" }),
    });
    expect(query.status).toBe(200);
    const queryBody = (await query.json()) as { items: Array<Record<string, unknown>> };
    expect(queryBody.items.length).toBe(1);
    expect(queryBody.items[0].model).toBe("deepseek-v4-pro");
  });

  it("creates and reads investigations", async () => {
    const create = await fetch(`${base}/api/v1/investigations`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        trigger: "manual",
        question: "Почему Гриша ответил неправильно?",
        scope: { kind: "last_messages", count: 10, conversation_id: "tg:1" },
      }),
    });
    expect(create.status).toBe(202);
    const created = (await create.json()) as { investigation_id: string };
    const get = await fetch(`${base}/api/v1/investigations/${created.investigation_id}`, {
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(get.status).toBe(200);
    const body = (await get.json()) as { item: Record<string, unknown> };
    expect(body.item.status).toBe("queued");
    expect(body.item.question).toBe("Почему Гриша ответил неправильно?");
  });
});
