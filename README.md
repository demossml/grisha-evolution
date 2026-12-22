# Grisha Evolution v1.0 (TypeScript)

Независимая подсистема автономного наблюдения, диагностики и развития интеллектуального агента **Grisha**.

- Постоянное наблюдение **без LLM**
- Интеллектуальный анализ — только по значимым событиям или команде владельца
- **Не изменяет** код Grisha Core
- Публикации только в ветки `evolution/*`
- Сбой Evolution **не останавливает** Core

## HTTP API (волна 1)

Сервис предоставляет HTTP API на `127.0.0.1:4100` (по умолчанию):

```text
GET  /health
GET  /api/v1/status
POST /api/v1/events              # EVOLUTION_INGEST_TOKEN
GET  /api/v1/logs
POST /api/v1/logs/query
GET  /api/v1/logs/:event_id
GET  /api/v1/conversations/:id/messages
GET  /api/v1/traces/:trace_id
GET  /api/v1/errors
GET  /api/v1/reports
GET  /api/v1/reports/:report_id
POST /api/v1/investigations
GET  /api/v1/investigations
GET  /api/v1/investigations/:id
```

Токены задаются только через env:

```text
EVOLUTION_AGENT_TOKEN   — чтение логов/отчётов и запуск расследований
EVOLUTION_INGEST_TOKEN  — приём событий от Grisha Core
```

Пример запуска:

```bash
cp .env.example .env
# заполнить EVOLUTION_AGENT_TOKEN и EVOLUTION_INGEST_TOKEN
set -a; source .env; set +a
npm run dev
```

Пример запроса:

```bash
curl -H "Authorization: Bearer $EVOLUTION_AGENT_TOKEN" \
  http://127.0.0.1:4100/api/v1/status

curl -X POST -H "Authorization: Bearer $EVOLUTION_INGEST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"events":[{"event_type":"message_received","source":"grisha_core","message_text":"hello"}]}' \
  http://127.0.0.1:4100/api/v1/events
```

Для доступа снаружи используется существующий домен и reverse proxy (`deploy/nginx-evolution.conf`), см. `deploy/grisha-evolution.service`.

## Требования

- Node.js **≥ 20**
- npm / pnpm / yarn

## Установка

```bash
cd grisha-evolution-ts
npm install
```

## Запуск

```bash
# Демо (офлайн, без API-ключей)
npm run demo

# Долгоживущий процесс
npm run dev

# После сборки
npm run build
npm start
```

## Тесты

```bash
npm test
```

## Интеграция с Core

```ts
app.ingest({
  event_type: "operation_error",
  severity: "ERROR",
  source: "grisha_core",
  module: "report_generator",
  operation: "create_report",
  task_id: "task_1042",
  trace_id: "trace_1042",
  main_commit: "abc123",
  error_type: "FileGenerationError",
  error_message: "Failed to generate report",
});
```

Невыполненная задача:

```ts
app.ingest({
  event_type: "task_unfulfilled",
  task_id: "task_1042",
  source: "grisha_core",
  metadata: {
    status: "failed",
    reason_category: "missing_capability",
    user_request: "Сделай PDF-отчёт",
    missing_capability: "pdf_generation",
  },
});
```

## Стек

| Часть | Технология |
|-------|------------|
| Язык | TypeScript (strict) |
| Runtime | Node.js ≥ 20 |
| Валидация | Zod |
| БД | better-sqlite3 (WAL) |
| Логи | pino |
| Конфиг | YAML |
| Тесты | Vitest |

## Запрещено в v1.0

- Изменение исходников Core  
- Запись в `main` / merge / Production  
- Автоматическое внедрение предложений  
- Постоянные вызовы LLM в фоне  
