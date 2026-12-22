import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(__dirname, "../..");
export const CONFIG_DIR = join(ROOT, "config");
export const DATA_DIR = join(ROOT, "data");
export const LOGS_DIR = join(ROOT, "logs");

const EvolutionSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.string().default("observer"),
  llm: z
    .object({
      enabled: z.boolean().default(true),
      automatic_analysis: z.boolean().default(true),
      manual_analysis: z.boolean().default(true),
      investigation_enabled: z.boolean().default(true),
      provider: z.string().default("deepseek"),
      base_url: z.string().default("https://api.deepseek.com"),
      model: z.string().default("deepseek-v4-pro"),
      timeout_seconds: z.number().default(120),
      max_iterations: z.number().default(6),
      max_concurrent_analyses: z.number().default(2),
      token_budget: z
        .object({
          per_analysis: z.number().default(8000),
          daily: z.number().default(30000),
          monthly: z.number().default(500000),
        })
        .default({}),
    })
    .default({}),
  triggers: z
    .object({
      auto_investigate: z.boolean().default(true),
      cooldown_minutes: z.number().default(60),
      max_concurrent: z.number().default(1),
    })
    .default({}),
  observer: z
    .object({
      enabled: z.boolean().default(true),
      fingerprinting: z.boolean().default(true),
      deduplication: z.boolean().default(true),
      cooldown_minutes: z.number().default(60),
    })
    .default({}),
  capability_monitor: z
    .object({
      enabled: z.boolean().default(true),
      analyze_failed_tasks: z.boolean().default(true),
      analyze_partial_tasks: z.boolean().default(true),
      analyze_blocked_tasks: z.boolean().default(true),
    })
    .default({}),
  performance_monitor: z
    .object({
      enabled: z.boolean().default(true),
      anomaly_threshold_factor: z.number().default(2.5),
    })
    .default({}),
  storage: z
    .object({
      backend: z.string().default("sqlite"),
      path: z.string().default("data/evolution.db"),
      wal: z.boolean().default(true),
      max_db_bytes: z.number().default(5 * 1024 * 1024 * 1024),
      soft_db_bytes: z.number().optional(),
      hard_db_bytes: z.number().optional(),
      reserve_bytes: z.number().default(200 * 1024 * 1024),
      check_interval_seconds: z.number().default(300),
      maintenance_interval_seconds: z.number().default(3600),
      ordinary_events_retention_days: z.number().default(30),
      errors_retention_days: z.number().default(180),
      reports_retention: z.string().default("permanent"),
      fts_enabled: z.boolean().default(true),
    })
    .default({}),
  github: z
    .object({
      enabled: z.boolean().default(false),
      branch_prefix: z.string().default("evolution/"),
      allow_main_write: z.boolean().default(false),
      allow_main_merge: z.boolean().default(false),
      allow_production_access: z.boolean().default(false),
      create_pull_requests: z.boolean().default(true),
      repository: z.string().default(""),
    })
    .default({}),
  development: z
    .object({
      code_generation: z.boolean().default(false),
      code_modification: z.boolean().default(false),
      automatic_merge: z.boolean().default(false),
      automatic_deployment: z.boolean().default(false),
    })
    .default({}),
  security: z
    .object({
      redact_secrets: z.boolean().default(true),
      sanitize_external_data: z.boolean().default(true),
      audit_actions: z.boolean().default(true),
    })
    .default({}),
  queue: z
    .object({
      max_size: z.number().default(10000),
      batch_size: z.number().default(50),
    })
    .default({}),
  logging: z
    .object({
      level: z.string().default("info"),
      format: z.string().default("json"),
    })
    .default({}),
});

export type EvolutionSettings = z.infer<typeof EvolutionSchema>;

export interface Settings {
  evolution: EvolutionSettings;
}

export function loadYamlConfig(path?: string): Record<string, unknown> {
  const p = path ?? join(CONFIG_DIR, "evolution.yaml");
  if (!existsSync(p)) return {};
  return (parseYaml(readFileSync(p, "utf8")) as Record<string, unknown>) ?? {};
}

export function getSettings(configPath?: string): Settings {
  const raw = loadYamlConfig(configPath);
  const evolution = EvolutionSchema.parse(raw.evolution ?? raw);
  return { evolution };
}

export function ensureDirs(): void {
  mkdirSync(DATA_DIR, { recursive: true });
  mkdirSync(LOGS_DIR, { recursive: true });
}
