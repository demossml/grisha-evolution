#!/usr/bin/env node
import { resolve, isAbsolute } from "node:path";
import { getSettings, ensureDirs, CONFIG_DIR, ROOT, type Settings } from "./config.js";
import { EvolutionLifecycle, SystemState } from "./lifecycle.js";
import { logger } from "./logger.js";
import { EventCollector } from "../collector/eventCollector.js";
import { EventBus } from "../bus/eventBus.js";
import { Database } from "../storage/database.js";
import {
  EventRepository,
  ErrorRepository,
  AnalysisRepository,
  TaskRepository,
  CooldownRepository,
} from "../storage/repositories.js";
import { StorageManager } from "../storage/storageManager.js";
import { LogQueryService } from "../query/logQueryService.js";
import { OpenAiCompatibleClient } from "../llm/openAiCompatibleClient.js";
import { InvestigationRepository } from "../investigation/investigationRepository.js";
import { InvestigationWorker } from "../investigation/investigationWorker.js";
import { InvestigationTrigger } from "../investigation/investigationTrigger.js";
import { Observer } from "../observers/observer.js";
import { CapabilityMonitor } from "../monitors/capabilityMonitor.js";
import { PerformanceMonitor } from "../monitors/performanceMonitor.js";
import { RuleEngine } from "../rules/ruleEngine.js";
import { ContextBuilder } from "../analysis/contextBuilder.js";
import { LLMAnalyst, StubLLMProvider } from "../analysis/analyst.js";
import { ManualAnalyzer } from "../analysis/manualAnalyzer.js";
import { ReportGenerator } from "../reports/reportGenerator.js";
import { PromptGenerator } from "../reports/promptGenerator.js";
import { GitHubPublisher } from "../github/publisher.js";
import { AuditLog } from "../security/audit.js";
import { EvolutionApiServer } from "../api/server.js";
import { assertHttpConfig, getHttpConfig } from "../api/config.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class EvolutionApp {
  settings: Settings;
  lifecycle = new EvolutionLifecycle();
  db: Database;
  bus = new EventBus();
  private stopFlag = false;
  private analysisTimer: ReturnType<typeof setTimeout> | null = null;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private storageTimer: ReturnType<typeof setInterval> | null = null;

  eventRepo!: EventRepository;
  errorRepo!: ErrorRepository;
  analysisRepo!: AnalysisRepository;
  taskRepo!: TaskRepository;
  cooldownRepo!: CooldownRepository;
  audit!: AuditLog;
  rules!: RuleEngine;
  observer!: Observer;
  capability!: CapabilityMonitor;
  performance!: PerformanceMonitor;
  analyst!: LLMAnalyst;
  manual!: ManualAnalyzer;
  publisher!: GitHubPublisher;
  collector!: EventCollector;
  storageManager!: StorageManager;
  logQuery!: LogQueryService;
  llmClient!: OpenAiCompatibleClient;
  investigationRepo!: InvestigationRepository;
  investigationWorker!: InvestigationWorker;
  investigationTrigger!: InvestigationTrigger;

  constructor(configPath?: string) {
    this.settings = getSettings(configPath);
    ensureDirs();
    const storagePath = process.env.EVOLUTION_DB_PATH ?? this.settings.evolution.storage.path;
    const dbPath = isAbsolute(storagePath) ? storagePath : resolve(ROOT, storagePath);
    this.db = new Database(dbPath, this.settings.evolution.storage.wal);
  }

  async start(): Promise<void> {
    this.lifecycle.transition(SystemState.STARTING);
    this.db.connect();

    const recovered = this.db.recoverStaleJobs();
    if (recovered) logger.warn({ msg: "evolution.recovered_stale_jobs", count: recovered });

    this.eventRepo = new EventRepository(this.db);
    this.errorRepo = new ErrorRepository(this.db);
    this.analysisRepo = new AnalysisRepository(this.db);
    this.taskRepo = new TaskRepository(this.db);
    this.cooldownRepo = new CooldownRepository(this.db);
    this.audit = new AuditLog(this.db);
    this.rules = new RuleEngine(resolve(CONFIG_DIR, "rules.yaml"));
    const evo = this.settings.evolution;
    const storageCfg = evo.storage;
    const maxBytes = Number(process.env.EVOLUTION_MAX_DB_BYTES ?? storageCfg.max_db_bytes);
    const usable = Math.max(1024, maxBytes - storageCfg.reserve_bytes);
    this.storageManager = new StorageManager(this.db, {
      maxBytes,
      softBytes: Number(
        process.env.EVOLUTION_SOFT_DB_BYTES ??
          storageCfg.soft_db_bytes ??
          Math.floor(maxBytes * 0.8),
      ),
      hardBytes: Number(
        process.env.EVOLUTION_HARD_DB_BYTES ??
          storageCfg.hard_db_bytes ??
          Math.floor(usable),
      ),
      reserveBytes: storageCfg.reserve_bytes,
      ordinaryRetentionDays: storageCfg.ordinary_events_retention_days,
      checkIntervalMs: storageCfg.check_interval_seconds * 1000,
      maintenanceIntervalMs: storageCfg.maintenance_interval_seconds * 1000,
    });
    this.logQuery = new LogQueryService(this.db, this.eventRepo);
    const llmApiKey = process.env.EVOLUTION_LLM_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? "";
    const llmBaseUrl = process.env.EVOLUTION_LLM_BASE_URL ?? evo.llm.base_url;
    const llmModel = process.env.EVOLUTION_LLM_MODEL ?? evo.llm.model;
    const llmTimeoutSeconds = Number(
      process.env.EVOLUTION_LLM_TIMEOUT_SECONDS ?? evo.llm.timeout_seconds,
    );
    this.llmClient = new OpenAiCompatibleClient({
      baseUrl: llmBaseUrl,
      apiKey: llmApiKey,
      model: llmModel,
      timeoutMs: Number.isFinite(llmTimeoutSeconds) ? llmTimeoutSeconds * 1000 : 120_000,
      providerKind: evo.llm.provider,
    });
    this.observer = new Observer(
      this.eventRepo,
      this.errorRepo,
      this.analysisRepo,
      this.cooldownRepo,
      {
        cooldownMinutes: evo.observer.cooldown_minutes,
        autoAnalysisEnabled: evo.llm.automatic_analysis && evo.observer.enabled,
        redactSecrets: evo.security.redact_secrets,
      },
    );
    this.capability = new CapabilityMonitor(
      this.eventRepo,
      this.taskRepo,
      this.analysisRepo,
      this.cooldownRepo,
      this.db,
      { autoAnalysis: evo.capability_monitor.enabled && evo.llm.automatic_analysis },
    );
    this.performance = new PerformanceMonitor(
      this.db,
      this.analysisRepo,
      this.cooldownRepo,
      {
        anomalyFactor: evo.performance_monitor.anomaly_threshold_factor,
        autoAnalysis: evo.performance_monitor.enabled && evo.llm.automatic_analysis,
      },
    );

    const contextBuilder = new ContextBuilder(this.eventRepo, this.errorRepo);
    const reportGen = new ReportGenerator();
    const promptGen = new PromptGenerator();
    this.analyst = new LLMAnalyst(
      this.eventRepo,
      this.errorRepo,
      this.analysisRepo,
      contextBuilder,
      reportGen,
      promptGen,
      this.audit,
      this.llmClient.configured ? this.llmClient : new StubLLMProvider(),
    );
    this.manual = new ManualAnalyzer(this.db, this.analysisRepo, this.audit);
    this.investigationRepo = new InvestigationRepository(this.db);
    this.investigationTrigger = new InvestigationTrigger(this.investigationRepo, this.audit, {
      autoInvestigate: evo.triggers.auto_investigate && evo.llm.investigation_enabled && this.llmClient.configured,
      cooldownMinutes: evo.triggers.cooldown_minutes,
      maxConcurrent: evo.triggers.max_concurrent,
      maxTokens: evo.llm.token_budget.per_analysis,
      timeoutSeconds: evo.llm.timeout_seconds,
    });
    this.investigationWorker = new InvestigationWorker({
      db: this.db,
      logQuery: this.logQuery,
      eventRepo: this.eventRepo,
      analysisRepo: this.analysisRepo,
      investigationRepo: this.investigationRepo,
      audit: this.audit,
      llm: this.llmClient,
      maxIterations: evo.llm.max_iterations,
      defaultMaxTokens: evo.llm.token_budget.per_analysis,
      defaultTimeoutSeconds: evo.llm.timeout_seconds,
      pollIntervalMs: 1000,
    });
    this.publisher = new GitHubPublisher(this.db, this.audit, {
      enabled: evo.github.enabled,
      branchPrefix: evo.github.branch_prefix,
      repository: evo.github.repository,
      localMirror: resolve(ROOT, "data/github_mirror"),
    });

    this.bus.subscribe((e) => this.observer.handle(e));
    this.bus.subscribe((e) => this.investigationTrigger.handle(e));
    this.bus.subscribe((e) => this.capability.handle(e));
    this.bus.subscribe((e) => this.performance.handle(e));

    this.collector = new EventCollector({
      onEvent: (e) => this.bus.publish(e),
      maxQueueSize: evo.queue.max_size,
    });
    await this.collector.start();

    this.stopFlag = false;
    this.scheduleAnalysisLoop();
    if (evo.llm.enabled && evo.llm.investigation_enabled) {
      if (this.llmClient.configured) this.investigationWorker.start();
      else logger.warn({ msg: "investigation.worker_disabled", reason: "llm_not_configured" });
    }
    try {
      this.storageManager.maintain();
    } catch (err) {
      logger.error({ msg: "storage.startup_maintenance_error", error: String(err) });
    }
    this.storageTimer = setInterval(() => {
      try {
        this.storageManager.maintain();
      } catch (err) {
        logger.error({ msg: "storage.maintenance_error", error: String(err) });
      }
    }, storageCfg.check_interval_seconds * 1000);
    this.retentionTimer = setInterval(() => {
      try {
        this.storageManager.applyAgeRetention((days) => this.eventRepo.deleteOlderThan(days));
        this.storageManager.maintain();
      } catch (err) {
        logger.error({ msg: "retention.error", error: String(err) });
      }
    }, Math.max(3600_000, storageCfg.maintenance_interval_seconds * 1000));

    this.lifecycle.transition(SystemState.RUNNING);
    this.lifecycle.transition(SystemState.OBSERVING);
    this.audit.record("system_started", { details: { mode: evo.mode } });
    logger.info({ msg: "evolution.started", version: "1.0.0" });
  }

  async stop(): Promise<void> {
    this.lifecycle.transition(SystemState.STOPPED);
    this.stopFlag = true;
    clearTimeout(this.analysisTimer ?? undefined);
    clearInterval(this.retentionTimer ?? undefined);
    clearInterval(this.storageTimer ?? undefined);
    await this.investigationWorker?.stop();
    await this.collector.stop();
    this.audit.record("system_stopped");
    this.db.close();
    logger.info({ msg: "evolution.stopped" });
  }

  private scheduleAnalysisLoop(): void {
    const tick = async () => {
      if (this.stopFlag) return;
      try {
        if (this.lifecycle.state === SystemState.PAUSED) {
          this.analysisTimer = setTimeout(tick, 2000);
          return;
        }
        const used = this.analysisRepo.getDailyTokenUsage();
        const daily = this.settings.evolution.llm.token_budget.daily;
        if (!this.rules.withinTokenBudget(used, daily)) {
          logger.warn({ msg: "analysis.budget_exhausted", used, daily });
          this.analysisTimer = setTimeout(tick, 30_000);
          return;
        }
        const job = this.analysisRepo.claimNext();
        if (!job) {
          this.analysisTimer = setTimeout(tick, 1500);
          return;
        }
        this.lifecycle.transition(SystemState.ANALYZING);
        const result = await this.analyst.runJob(job);
        if (result?.report_id) {
          const report = this.analysisRepo.getReport(String(result.report_id));
          if (report) {
            this.lifecycle.transition(SystemState.PUBLISHING);
            this.publisher.publishReport({
              reportId: String(result.report_id),
              title: String(report.title || result.title || "report"),
              fullReport: String(report.full_report || ""),
              prompt: String(report.prompt || ""),
              commitSha: (report.commit_sha as string) ?? null,
              issueSlug: String(result.report_id),
            });
          }
        }
        this.lifecycle.transition(SystemState.OBSERVING);
      } catch (err) {
        logger.error({ msg: "analysis_loop.error", error: String(err) });
        this.lifecycle.transition(SystemState.DEGRADED);
      }
      if (!this.stopFlag) this.analysisTimer = setTimeout(tick, 500);
    };
    this.analysisTimer = setTimeout(tick, 500);
  }

  async status(): Promise<Record<string, unknown>> {
    const summary = this.manual.summary(24);
    const used = this.analysisRepo.getDailyTokenUsage();
    return {
      state: this.lifecycle.state,
      collector: this.collector.stats,
      observer: this.observer.stats,
      capability: this.capability.stats,
      performance: this.performance.stats,
      github: this.publisher.stats,
      last_24h: summary,
      events_total: this.eventRepo.count(),
      storage: this.storageManager.getStatus(),
      investigation_worker: {
        llm_configured: this.llmClient.configured,
        model: process.env.EVOLUTION_LLM_MODEL ?? this.settings.evolution.llm.model,
      },
      token_budget: {
        used_today: used,
        daily_limit: this.settings.evolution.llm.token_budget.daily,
      },
    };
  }

  canAcceptIngest(): boolean {
    return this.storageManager?.canAccept() ?? true;
  }

  ingest(raw: Record<string, unknown>): boolean {
    if (!this.lifecycle.isActive && this.lifecycle.state !== SystemState.PAUSED) return false;
    if (!this.canAcceptIngest()) return false;
    return this.collector.ingest(raw);
  }
}

async function runDemo(app: EvolutionApp): Promise<void> {
  const samples: Record<string, unknown>[] = [
    {
      event_type: "operation_error",
      severity: "ERROR",
      source: "grisha_core",
      module: "report_generator",
      operation: "create_report",
      task_id: "task_demo_001",
      trace_id: "trace_demo_001",
      main_commit: "abc123def",
      error_type: "FileGenerationError",
      error_message: "Failed to generate report: PermissionDenied api_key=sk-secret123456789012345",
      duration_ms: 2400,
    },
    {
      event_type: "task_unfulfilled",
      severity: "WARNING",
      source: "grisha_core",
      module: "task_executor",
      task_id: "task_demo_002",
      trace_id: "trace_demo_002",
      main_commit: "abc123def",
      metadata: {
        status: "failed",
        reason_category: "missing_capability",
        user_request: "Сделай PDF-отчёт",
        grisha_explanation: "Отсутствует функция генерации PDF",
        missing_capability: "pdf_generation",
      },
    },
    {
      event_type: "task_unfulfilled",
      severity: "WARNING",
      source: "grisha_core",
      module: "task_executor",
      task_id: "task_demo_002b",
      metadata: {
        status: "failed",
        reason_category: "missing_capability",
        missing_capability: "pdf_generation",
      },
    },
    {
      event_type: "performance_metric",
      severity: "INFO",
      source: "grisha_core",
      module: "model_router",
      operation: "complete",
      task_id: "task_demo_003",
      metadata: { metric_name: "model_router.complete.duration_ms", metric_value: 1200 },
    },
    {
      event_type: "task_unfulfilled",
      severity: "INFO",
      source: "grisha_core",
      module: "task_executor",
      task_id: "task_demo_policy",
      metadata: {
        status: "blocked",
        reason_category: "policy_restriction",
        user_request: "do something restricted",
      },
    },
  ];

  for (const s of samples) {
    const ok = app.ingest(s);
    logger.info({ msg: "demo.ingested", ok, type: s.event_type });
  }
  await sleep(4000);
  const st = await app.status();
  console.log("\n=== Evolution status ===");
  console.log(JSON.stringify(st, null, 2));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const demo = args.includes("--demo");
  const statusOnly = args.includes("--status");

  const app = new EvolutionApp();
  await app.start();

  if (demo) {
    await runDemo(app);
    await app.stop();
    return;
  }

  if (statusOnly) {
    console.log(JSON.stringify(await app.status(), null, 2));
    await app.stop();
    return;
  }

  const httpConfig = getHttpConfig();
  assertHttpConfig(httpConfig);
  const apiServer = new EvolutionApiServer(app, httpConfig);
  await apiServer.start();

  const shutdown = async () => {
    await apiServer.stop();
    await app.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  logger.info({
    msg: "evolution.ready",
    host: httpConfig.host,
    port: httpConfig.port,
    hint: "HTTP API started. Ctrl+C to stop.",
  });
  // keep process alive
  await new Promise(() => {});
}

const isDirect =
  process.argv[1] &&
  (process.argv[1].endsWith("main.ts") || process.argv[1].endsWith("main.js"));

if (isDirect) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
