import { describe, it, expect } from "vitest";
import { EventValidator } from "../src/collector/eventValidator.js";
import { EventNormalizer } from "../src/collector/eventNormalizer.js";
import { EventType, Severity, type Event } from "../src/collector/eventModels.js";
import { FingerprintGenerator } from "../src/observers/fingerprint.js";
import { SecretFilter } from "../src/security/secretFilter.js";

describe("EventValidator", () => {
  it("accepts valid event", () => {
    const v = new EventValidator();
    expect(v.validate({ event_type: "operation_error", source: "grisha_core" })).toEqual({
      ok: true,
    });
  });

  it("rejects missing source", () => {
    const v = new EventValidator();
    const r = v.validate({ event_type: "operation_error" });
    expect(r.ok).toBe(false);
  });

  it("rejects bad event_type", () => {
    const v = new EventValidator();
    const r = v.validate({ event_type: "not_real", source: "x" });
    expect(r.ok).toBe(false);
  });
});

describe("EventNormalizer", () => {
  it("fills timestamp and moves extras to metadata", () => {
    const n = new EventNormalizer();
    const e = n.normalize({
      event_type: "operation_error",
      source: "grisha_core",
      severity: "ERROR",
      module: "report_generator",
      custom_field: 123,
    });
    expect(e.event_type).toBe(EventType.OPERATION_ERROR);
    expect(e.severity).toBe(Severity.ERROR);
    expect(e.metadata.custom_field).toBe(123);
    expect(e.timestamp).toBeTruthy();
    expect(e.event_id.startsWith("evt_")).toBe(true);
  });
});

describe("FingerprintGenerator", () => {
  it("is stable across dynamic ids", () => {
    const fp = new FingerprintGenerator();
    const base = {
      event_id: "e1",
      event_type: EventType.OPERATION_ERROR,
      timestamp: new Date().toISOString(),
      severity: Severity.ERROR,
      source: "grisha_core",
      module: "report_generator",
      operation: "create_report",
      error_type: "FileGenerationError",
      metadata: {},
    };
    const a = fp.generate({ ...base, error_message: "Failed task_abc123" } as Event);
    const b = fp.generate({ ...base, error_message: "Failed task_xyz999" } as Event);
    expect(a).toBe(b);
  });

  it("differs by module", () => {
    const fp = new FingerprintGenerator();
    const base = {
      event_id: "e1",
      event_type: EventType.OPERATION_ERROR,
      timestamp: new Date().toISOString(),
      severity: Severity.ERROR,
      source: "grisha_core",
      error_type: "X",
      error_message: "boom",
      metadata: {},
    };
    const a = fp.generate({ ...base, module: "a" } as Event);
    const b = fp.generate({ ...base, module: "b" } as Event);
    expect(a).not.toBe(b);
  });
});

describe("SecretFilter", () => {
  it("redacts api keys and passwords", () => {
    const f = new SecretFilter();
    const out = f.redactText(
      "Failed with api_key=sk-abcdefghijklmnopqrstuvwxyz password=hunter2",
    );
    expect(out).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(out).not.toContain("hunter2");
    expect(out).toContain("REDACTED");
  });

  it("redacts dict keys", () => {
    const f = new SecretFilter();
    const out = f.redactDict({
      token: "abc",
      message: "ok",
      nested: { password: "x" },
    });
    expect(out.token).toBe("<REDACTED>");
    expect(out.message).toBe("ok");
    expect((out.nested as Record<string, unknown>).password).toBe("<REDACTED>");
  });
});
