export function buildOpenApi(): Record<string, unknown> {
  const ok = { description: "OK" };
  return {
    openapi: "3.0.3",
    info: {
      title: "Grisha Evolution API",
      version: "1.0.0",
      description: "Observation, log query and investigation API for Grisha Evolution",
    },
    servers: [{ url: "/evolution" }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
      },
    },
    paths: {
      "/health": { get: { summary: "Health check", security: [], responses: { "200": ok } } },
      "/api/v1/status": { get: { summary: "Service status", responses: { "200": ok } } },
      "/api/v1/events": {
        post: {
          summary: "Ingest a batch of events",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", properties: { events: { type: "array", items: { type: "object" } } } } } },
          },
          responses: { "202": ok },
        },
      },
      "/api/v1/logs": {
        get: {
          summary: "Query log events",
          parameters: ["from", "to", "type", "severity", "module", "task_id", "trace_id", "conversation_id", "turn_id", "message_id", "q", "limit", "cursor"].map((name) => ({
            name,
            in: "query",
            schema: { type: "string" },
          })),
          responses: { "200": ok },
        },
      },
      "/api/v1/logs/query": {
        post: {
          summary: "Query log events with structured filters",
          requestBody: { content: { "application/json": { schema: { type: "object" } } } },
          responses: { "200": ok },
        },
      },
      "/api/v1/logs/sql": {
        post: {
          summary: "Run a read-only SQL query against allowed tables",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } } },
          responses: { "200": ok, "400": { description: "Invalid SQL" } },
        },
      },
      "/api/v1/logs/{event_id}": {
        get: { summary: "Get one event", responses: { "200": ok, "404": { description: "Not found" } } },
      },
      "/api/v1/conversations/{id}/messages": {
        get: { summary: "Recent messages of a conversation", responses: { "200": ok } },
      },
      "/api/v1/traces/{trace_id}": {
        get: { summary: "Events by trace id", responses: { "200": ok } },
      },
      "/api/v1/turns/{turn_id}": {
        get: { summary: "Turn bundle: events and messages", responses: { "200": ok } },
      },
      "/api/v1/errors": {
        get: { summary: "List grouped errors", parameters: [{ name: "limit", in: "query", schema: { type: "integer" } }], responses: { "200": ok } },
      },
      "/api/v1/reports": {
        get: { summary: "List reports", parameters: [{ name: "limit", in: "query", schema: { type: "integer" } }], responses: { "200": ok } },
      },
      "/api/v1/reports/{report_id}": {
        get: { summary: "Get one report", responses: { "200": ok, "404": { description: "Not found" } } },
      },
      "/api/v1/investigations": {
        get: { summary: "List investigations", responses: { "200": ok } },
        post: { summary: "Create an investigation", requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { "202": ok } },
      },
      "/api/v1/investigations/{investigation_id}": {
        get: { summary: "Get one investigation", responses: { "200": ok, "404": { description: "Not found" } } },
      },
      "/api/v1/investigations/{investigation_id}/cancel": {
        post: { summary: "Cancel a queued or running investigation", responses: { "200": ok, "409": { description: "Cannot cancel" } } },
      },
      "/api/v1/openapi.json": { get: { summary: "OpenAPI document", responses: { "200": ok } } },
    },
  };
}
