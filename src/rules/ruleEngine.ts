import { readFileSync, existsSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { Event } from "../collector/eventModels.js";
import { Severity } from "../collector/eventModels.js";

const DEFAULTS = {
  severity: {
    DEBUG: 0,
    INFO: 1,
    NOTICE: 2,
    WARNING: 3,
    ERROR: 4,
    CRITICAL: 5,
    FATAL: 6,
  } as Record<string, number>,
  limits: { max_concurrent: 2, max_context_chars: 12000, max_retries: 3 },
};

export class RuleEngine {
  private rules: typeof DEFAULTS;

  constructor(rulesPath?: string) {
    this.rules = { ...DEFAULTS };
    if (rulesPath && existsSync(rulesPath)) {
      const loaded = parseYaml(readFileSync(rulesPath, "utf8")) as Partial<typeof DEFAULTS>;
      this.rules = { ...DEFAULTS, ...loaded, severity: { ...DEFAULTS.severity, ...loaded.severity } };
    }
  }

  severityLevel(severity: string): number {
    return this.rules.severity[severity] ?? 1;
  }

  isSubstantial(event: Event): boolean {
    return this.severityLevel(String(event.severity)) >= this.severityLevel(Severity.ERROR);
  }

  withinTokenBudget(usedToday: number, dailyLimit: number): boolean {
    return usedToday < dailyLimit;
  }

  maxConcurrent(): number {
    return this.rules.limits.max_concurrent ?? 2;
  }
}
