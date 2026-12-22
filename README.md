# Grisha Evolution v1.0 (TypeScript)

Независимая подсистема автономного наблюдения, диагностики и развития интеллектуального агента **Grisha**.

- Постоянное наблюдение **без LLM**
- Интеллектуальный анализ — только по значимым событиям или команде владельца
- **Не изменяет** код Grisha Core
- Публикации только в ветки `evolution/*`
- Сбой Evolution **не останавливает** Core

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
