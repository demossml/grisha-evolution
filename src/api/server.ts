import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import type { EvolutionApp } from "../app/main.js";
import type { EvolutionHttpConfig } from "./config.js";
import { buildOpenApi } from "./openapi.js";

type JsonObject = Record<string, unknown>;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new HttpError(413, "request_too_large");
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "invalid_json_object");
    }
    return parsed as JsonObject;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "invalid_json");
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function bearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (!raw || !raw.startsWith("Bearer ")) return null;
  const value = raw.slice("Bearer ".length).trim();
  return value ? value : null;
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseLimit(value: string | null, fallback = 100): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), 1), 500);
}

function queryFilters(url: URL): Record<string, string | number> {
  const keys = [
    "from",
    "to",
    "type",
    "severity",
    "module",
    "task_id",
    "trace_id",
    "conversation_id",
    "turn_id",
    "message_id",
    "q",
    "cursor",
  ];
  const out: Record<string, string | number> = {};
  for (const key of keys) {
    const value = url.searchParams.get(key);
    if (value !== null && value !== "") out[key] = value;
  }
  const limit = url.searchParams.get("limit");
  if (limit) out.limit = parseLimit(limit);
  return out;
}

function filterValues(input: JsonObject): Record<string, string | number | undefined> {
  const out: Record<string, string | number | undefined> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string" || typeof value === "number") out[key] = value;
  }
  if (typeof out.limit === "number") out.limit = parseLimit(String(out.limit));
  return out;
}

export class EvolutionApiServer {
  private server: Server | null = null;
  private readonly rateWindowStart = new Map<string, number>();
  private readonly rateCounts = new Map<string, number>();

  constructor(
    private readonly app: EvolutionApp,
    private readonly config: EvolutionHttpConfig,
  ) {}

  async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof HttpError ? err.message : "internal_error";
        if (!res.headersSent) sendJson(res, status, { ok: false, error: message });
        else res.destroy();
      });
    });
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.server.once("error", reject);
    this.server.listen(this.config.port, this.config.host, () => resolve());
    await promise;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }

  get port(): number {
    const address = this.server?.address();
    if (address && typeof address === "object") return address.port;
    return this.config.port;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const method = req.method ?? "GET";
    const path = url.pathname;

    if (method === "GET" && path === "/health") {
      sendJson(res, 200, { ok: true, service: "grisha-evolution" });
      return;
    }

    if (path === "/api/v1/events") {
      if (method !== "POST") throw new HttpError(405, "method_not_allowed");
      this.requireToken(req, this.config.ingestToken);
      await this.ingest(req, res);
      return;
    }

    if (!path.startsWith("/api/v1/")) {
      throw new HttpError(404, "not_found");
    }
    this.requireToken(req, this.config.agentToken);
    this.enforceRateLimit(req);

    if (method === "GET" && path === "/api/v1/openapi.json") {
      sendJson(res, 200, buildOpenApi());
      return;
    }

    if (method === "GET" && path === "/api/v1/status") {
      const status = await this.app.status();
      this.audit("status.read", { method, path });
      sendJson(res, 200, { ok: true, ...status, api: { ok: true } });
      return;
    }

    if (method === "GET" && path === "/api/v1/logs") {
      const filters = queryFilters(url);
      const items = this.app.logQuery.queryLogs(filters);
      const limit = typeof filters.limit === "number" ? filters.limit : 100;
      const last = items[items.length - 1];
      const nextCursor =
        items.length >= limit && last && last.timestamp && last.event_id
          ? `${String(last.timestamp)}|${String(last.event_id)}`
          : null;
      this.audit("logs.query", { method, path, count: items.length });
      sendJson(res, 200, { ok: true, items, next_cursor: nextCursor });
      return;
    }

    if (method === "POST" && path === "/api/v1/logs/query") {
      const body = await readJson(req, this.config.maxBodyBytes);
      const items = this.app.logQuery.queryLogs(filterValues(body));
      this.audit("logs.query", { method, path, count: items.length });
      sendJson(res, 200, { ok: true, items });
      return;
    }

    if (method === "POST" && path === "/api/v1/logs/sql") {
      const body = await readJson(req, this.config.maxBodyBytes);
      const query = typeof body.query === "string" ? body.query : "";
      try {
        const result = this.app.logQuery.readSql(query);
        this.audit("logs.sql", {
          method,
          path,
          columns: result.columns.length,
          rows: result.rows.length,
          truncated: result.truncated,
          elapsed_ms: result.elapsed_ms,
        });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        const message = err instanceof Error ? err.message : "sql_error";
        this.audit("logs.sql_rejected", { method, path, error: message });
        throw new HttpError(400, message);
      }
      return;
    }

    if (method === "GET" && path.startsWith("/api/v1/logs/")) {
      const eventId = decodeURIComponent(path.slice("/api/v1/logs/".length));
      const item = this.app.eventRepo.get(eventId);
      if (!item) throw new HttpError(404, "event_not_found");
      this.audit("logs.get", { method, path, event_id: eventId });
      sendJson(res, 200, { ok: true, item });
      return;
    }

    if (method === "GET" && path.startsWith("/api/v1/conversations/") && path.endsWith("/messages")) {
      const parts = path.split("/");
      const conversationId = decodeURIComponent(parts[4] ?? "");
      const items = this.app.eventRepo.messagesByConversation(conversationId, parseLimit(url.searchParams.get("limit")));
      this.audit("messages.list", { method, path, conversation_id: conversationId, count: items.length });
      sendJson(res, 200, { ok: true, conversation_id: conversationId, items });
      return;
    }

    if (method === "GET" && path.startsWith("/api/v1/traces/")) {
      const traceId = decodeURIComponent(path.slice("/api/v1/traces/".length));
      const items = this.app.logQuery.getTrace(traceId);
      this.audit("trace.get", { method, path, trace_id: traceId, count: items.length });
      sendJson(res, 200, { ok: true, trace_id: traceId, items });
      return;
    }

    if (method === "GET" && path.startsWith("/api/v1/turns/")) {
      const turnId = decodeURIComponent(path.slice("/api/v1/turns/".length));
      const bundle = this.app.logQuery.getTurnBundle(turnId);
      this.audit("turn.get", { method, path, turn_id: turnId, events: bundle.events.length });
      sendJson(res, 200, { ok: true, ...bundle });
      return;
    }

    if (method === "GET" && path === "/api/v1/errors") {
      const items = this.app.errorRepo.list(
        parseLimit(url.searchParams.get("limit"), 50),
        url.searchParams.get("status") ?? undefined,
      );
      this.audit("errors.list", { method, path, count: items.length });
      sendJson(res, 200, { ok: true, items });
      return;
    }

    if (method === "GET" && path === "/api/v1/reports") {
      const items = this.app.analysisRepo.listReports(parseLimit(url.searchParams.get("limit"), 50));
      this.audit("reports.list", { method, path, count: items.length });
      sendJson(res, 200, { ok: true, items });
      return;
    }

    if (method === "GET" && path.startsWith("/api/v1/reports/")) {
      const reportId = decodeURIComponent(path.slice("/api/v1/reports/".length));
      const item = this.app.analysisRepo.getReport(reportId);
      if (!item) throw new HttpError(404, "report_not_found");
      this.audit("reports.get", { method, path, report_id: reportId });
      sendJson(res, 200, { ok: true, item });
      return;
    }

    if (method === "POST" && path === "/api/v1/investigations") {
      const body = await readJson(req, this.config.maxBodyBytes);
      const trigger = typeof body.trigger === "string" ? body.trigger : "manual";
      const question = typeof body.question === "string" ? body.question : null;
      const scope = body.scope && typeof body.scope === "object" ? body.scope : null;
      const context = body.context && typeof body.context === "object" ? body.context : null;
      const budget = body.budget && typeof body.budget === "object" ? body.budget : null;
      const scopeRecord = scope as Record<string, unknown> | null;
      const contextRecord = context as Record<string, unknown> | null;
      const fingerprint =
        (scopeRecord && typeof scopeRecord.fingerprint === "string" ? scopeRecord.fingerprint : null) ??
        (contextRecord && typeof contextRecord.fingerprint === "string" ? contextRecord.fingerprint : null);
      const created = this.app.investigationRepo.create({
        trigger,
        question,
        scope: scopeRecord,
        context: contextRecord,
        budget: budget as Record<string, unknown> | null,
        fingerprint,
      });
      this.audit("investigation.start", {
        method,
        path,
        investigation_id: created.investigation_id,
        trigger,
      });
      sendJson(res, 202, { ok: true, ...created });
      return;
    }

    if (method === "GET" && path === "/api/v1/investigations") {
      const limit = parseLimit(url.searchParams.get("limit"), 50);
      const items = this.app.investigationRepo.list(limit);
      this.audit("investigations.list", { method, path, count: items.length });
      sendJson(res, 200, { ok: true, items });
      return;
    }

    if (method === "POST" && path.startsWith("/api/v1/investigations/") && path.endsWith("/cancel")) {
      const investigationId = decodeURIComponent(
        path.slice("/api/v1/investigations/".length, -"/cancel".length),
      );
      const result = this.app.investigationRepo.cancel(investigationId);
      if (!result.ok) {
        throw new HttpError(result.error === "investigation_not_found" ? 404 : 409, result.error ?? "cancel_failed");
      }
      this.audit("investigations.cancel", {
        method,
        path,
        investigation_id: investigationId,
        status: result.status,
      });
      sendJson(res, 200, { ok: true, investigation_id: investigationId, status: result.status });
      return;
    }

    if (method === "GET" && path.startsWith("/api/v1/investigations/")) {
      const investigationId = decodeURIComponent(path.slice("/api/v1/investigations/".length));
      const item = this.app.investigationRepo.get(investigationId);
      if (!item) throw new HttpError(404, "investigation_not_found");
      this.audit("investigations.get", { method, path, investigation_id: investigationId });
      sendJson(res, 200, { ok: true, item });
      return;
    }

    throw new HttpError(404, "not_found");
  }

  private async ingest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.app.canAcceptIngest()) throw new HttpError(507, "storage_full");
    const body = await readJson(req, this.config.maxBodyBytes);
    const rawEvents = Array.isArray(body.events) ? body.events : [body];
    if (rawEvents.length > 100) throw new HttpError(413, "too_many_events");
    let accepted = 0;
    let rejected = 0;
    for (const raw of rawEvents) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        rejected += 1;
        continue;
      }
      if (this.app.ingest(raw as Record<string, unknown>)) accepted += 1;
      else rejected += 1;
    }
    this.audit("events.ingest", { accepted, rejected });
    sendJson(res, 202, { ok: true, accepted, rejected });
  }

  private requireToken(req: IncomingMessage, expected: string): void {
    const token = bearerToken(req);
    if (!token) throw new HttpError(401, "unauthorized");
    if (sameToken(token, expected)) return;
    const other =
      expected === this.config.agentToken ? this.config.ingestToken : this.config.agentToken;
    if (other && sameToken(token, other)) throw new HttpError(403, "forbidden");
    throw new HttpError(401, "unauthorized");
  }

  private enforceRateLimit(req: IncomingMessage): void {
    const limit = this.config.rateLimitPerMinute ?? 300;
    if (limit <= 0) return;
    const token = bearerToken(req) ?? "";
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 16);
    const key = `${req.socket.remoteAddress ?? "unknown"}:${tokenHash}`;
    const now = Date.now();
    const windowStart = this.rateWindowStart.get(key) ?? now;
    if (now - windowStart >= 60_000) {
      this.rateWindowStart.set(key, now);
      this.rateCounts.set(key, 0);
    }
    const count = (this.rateCounts.get(key) ?? 0) + 1;
    this.rateCounts.set(key, count);
    if (count > limit) {
      this.audit("rate_limited", { limit, window_ms: 60_000 });
      throw new HttpError(429, "rate_limited");
    }
  }

  private audit(action: string, details: Record<string, unknown>): void {
    try {
      this.app.audit.record(`api.${action}`, { actor: "agent", details });
    } catch {
      // Audit must never break the response path.
    }
  }
}
