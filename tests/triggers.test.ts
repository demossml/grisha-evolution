import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/storage/database.js";
import { InvestigationRepository } from "../src/investigation/investigationRepository.js";
import { InvestigationTrigger } from "../src/investigation/investigationTrigger.js";
import { AuditLog } from "../src/security/audit.js";
import { EventType, Severity, type Event } from "../src/collector/eventModels.js";

function makeEvent(overrides: Partial<Event> = {}): Event {
  return {
    event_id: `evt_${Math.random().toString(36).slice(2)}`,
    event_type: EventType.API_ERROR,
    timestamp: new Date().toISOString(),
    severity: Severity.ERROR,
    source: "grisha_core",
    environment: "test",
    metadata: {},
    ...overrides,
  } as Event;
}

describe("Wave 4: automatic investigation triggers", () => {
  let dir: string;
  let db: Database;
  let repo: InvestigationRepository;
  let trigger: InvestigationTrigger;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evo-trigger-"));
    db = new Database(join(dir, "test.db"));
    db.connect();
    repo = new InvestigationRepository(db);
    trigger = new InvestigationTrigger(repo, new AuditLog(db), {
      autoInvestigate: true,
      cooldownMinutes: 60,
      maxConcurrent: 1,
    });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates an investigation on ERROR and dedups by fingerprint and concurrency", () => {
    const first = makeEvent({
      fingerprint: "fp-1",
      error_type: "ApiError",
      error_message: "upstream 503",
      conversation_id: "tg:1",
    });
    trigger.handle(first);
    expect(repo.list().length).toBe(1);
    const item = repo.list()[0]!;
    expect(item.trigger_type).toBe("error");
    expect(item.fingerprint).toBe("fp-1");
    expect(String(item.scope_json)).toContain("fp-1");

    trigger.handle({ ...first, event_id: "evt_dup" });
    expect(repo.list().length).toBe(1);

    trigger.handle(makeEvent({ fingerprint: "fp-2", error_type: "Timeout", error_message: "timeout" }));
    expect(repo.list().length).toBe(1);
  });

  it("skips expected validation errors and respects cooldown", () => {
    trigger.handle(makeEvent({ fingerprint: "fp-v", error_type: "ValidationError", error_message: "invalid_input" }));
    expect(repo.list().length).toBe(0);

    const event = makeEvent({ fingerprint: "fp-c", error_type: "ApiError", error_message: "boom" });
    trigger.handle(event);
    expect(repo.list().length).toBe(1);
    const claimed = repo.claimNext();
    expect(claimed?.status).toBe("running");
    repo.complete(String(claimed?.investigation_id), {
      reportId: "rpt_test",
      summary: "done",
      tokensUsed: 10,
    });
    trigger.handle({ ...event, event_id: "evt_c2" });
    expect(repo.list().length).toBe(1);

    trigger.handle(makeEvent({ fingerprint: "fp-c2", error_type: "ApiError", error_message: "boom2" }));
    expect(repo.list().length).toBe(2);
  });
});
