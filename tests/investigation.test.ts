import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvolutionApp } from "../src/app/main.js";
import { InvestigationWorker } from "../src/investigation/investigationWorker.js";
import type { LlmChatOptions, LlmChatResult, LlmClient, LlmMessage } from "../src/llm/openAiCompatibleClient.js";

describe("Wave 3: investigation worker and LLM loop", () => {
  let dir: string;
  let app: EvolutionApp;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "evo-inv-"));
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
  });

  afterEach(async () => {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  async function seedEvents() {
    const ok = app.ingest({
      event_type: "message_received",
      severity: "INFO",
      source: "grisha_core",
      conversation_id: "tg:inv",
      message_id: "msg_inv_1",
      message_role: "user",
      message_text: "Гриша, почему не пришёл отчёт по продажам?",
    });
    expect(ok).toBe(true);
    app.ingest({
      event_type: "message_sent",
      severity: "INFO",
      source: "grisha_core",
      conversation_id: "tg:inv",
      turn_id: "turn_inv_1",
      message_id: "msg_inv_2",
      message_role: "assistant",
      message_text: "Не удалось получить данные из API.",
    });
    await vi.waitFor(() => {
      if (app.eventRepo.count() < 2) throw new Error("events not persisted");
    });
  }

  it("executes an investigation with tool calling and stores a report", async () => {
    await seedEvents();
    const calls: LlmMessage[][] = [];
    const options: Array<LlmChatOptions | undefined> = [];
    const mock: LlmClient = {
      configured: true,
      async chat(messages, opts): Promise<LlmChatResult> {
        calls.push(messages);
        options.push(opts);
        if (calls.length === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "call_1",
                name: "query_logs",
                arguments: JSON.stringify({ conversation_id: "tg:inv", limit: 10 }),
              },
            ],
            tokensIn: 100,
            tokensOut: 20,
          };
        }
        return {
          text: [
            "## Diagnosis",
            "Status: confirmed",
            "",
            "## Observed facts",
            "В логах есть сообщение пользователя и ответ ассистента с ошибкой.",
            "",
            "## Root cause",
            "Недостаточно данных для окончательного вывода.",
            "",
            "## Recommended solution",
            "Проверить интеграцию с API.",
            "",
            "## Risks",
            "Нет.",
            "",
            "## Test plan",
            "Повторить запрос.",
            "",
            "## Expected outcome",
            "Появится понятная ошибка.",
            "",
            "## Limitations",
            "Проверено только по логам.",
          ].join("\n"),
          toolCalls: [],
          tokensIn: 150,
          tokensOut: 50,
        };
      },
    };
    const created = app.investigationRepo.create({
      trigger: "manual",
      question: "Почему не пришёл отчёт?",
      scope: { kind: "last_messages", count: 5, conversation_id: "tg:inv" },
      context: { turn_id: "turn_inv_1" },
      budget: { max_tokens: 1000, timeout_seconds: 10 },
    });
    const worker = new InvestigationWorker({
      db: app.db,
      logQuery: app.logQuery,
      eventRepo: app.eventRepo,
      analysisRepo: app.analysisRepo,
      investigationRepo: app.investigationRepo,
      audit: app.audit,
      llm: mock,
      pollIntervalMs: 1000,
    });
    expect(await worker.pollOnce()).toBe(true);

    const item = app.investigationRepo.get(created.investigation_id);
    expect(item?.status).toBe("completed");
    expect(item?.report_id).toBeTruthy();
    expect(Number(item?.tokens_used)).toBe(320);
    const report = app.analysisRepo.getReport(String(item?.report_id));
    expect(report?.full_report).toContain("## Diagnosis");
    expect(report?.report_type).toBe("investigation");
    expect(report?.prompt).toContain("Почему не пришёл отчёт?");
    expect(calls.length).toBe(2);
    expect(options[0]?.tools?.some((tool) => tool.function.name === "query_logs")).toBe(true);
    const toolMessage = calls[1]?.find((message) => message.role === "tool");
    expect(toolMessage?.content).toContain("UNTRUSTED DATA (tool:query_logs)");
    expect(toolMessage?.content).toContain("почему не пришёл отчёт");
  });

  it("marks investigation failed when LLM is not configured", async () => {
    const created = app.investigationRepo.create({
      trigger: "manual",
      question: "Проверь логи",
      scope: { kind: "all", limit: 10 },
    });
    const worker = new InvestigationWorker({
      db: app.db,
      logQuery: app.logQuery,
      eventRepo: app.eventRepo,
      analysisRepo: app.analysisRepo,
      investigationRepo: app.investigationRepo,
      audit: app.audit,
      llm: { configured: false, chat: async () => ({ text: "", toolCalls: [], tokensIn: 0, tokensOut: 0 }) },
    });
    expect(await worker.pollOnce()).toBe(true);
    const item = app.investigationRepo.get(created.investigation_id);
    expect(item?.status).toBe("failed");
    expect(item?.error_message).toBe("llm_not_configured");
  });

  it("cancels queued and running investigations", async () => {
    const queued = app.investigationRepo.create({ trigger: "manual", question: "queued" });
    expect(app.investigationRepo.cancel(queued.investigation_id)).toEqual({
      ok: true,
      status: "cancelled",
    });
    expect(app.investigationRepo.get(queued.investigation_id)?.status).toBe("cancelled");

    const running = app.investigationRepo.create({ trigger: "manual", question: "running" });
    app.db.execute("UPDATE investigations SET status = 'running' WHERE investigation_id = ?", [
      running.investigation_id,
    ]);
    expect(app.investigationRepo.cancel(running.investigation_id)).toEqual({
      ok: true,
      status: "cancelling",
    });
    expect(app.investigationRepo.isCancelRequested(running.investigation_id)).toBe(true);
  });
});
