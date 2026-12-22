# Grisha Evolution v1.0

**Независимая подсистема автономного наблюдения, диагностики и развития интеллектуального агента Grisha.**

Версия: 1.0 · Статус: observational (Observer & Analyst) · Дата: 21 декабря 2026

## Главный принцип

- **Постоянное наблюдение без LLM**
- Интеллектуальный анализ — только при значимых событиях или по команде владельца
- Evolution **не изменяет** исходный код Grisha Core
- Все предложения публикуются только в ветки `evolution/*`
- Сбой Evolution **не останавливает** Core

## Быстрый старт

```bash
cd grisha-evolution
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt

# Демо-прогон (офлайн, без API-ключей)
python -m app.main --demo

# Долгоживущий процесс
python -m app.main
```

## Архитектура (кратко)

```
Grisha Core  →  Event Collector  →  Event Bus
                                      ├─ Observer
                                      ├─ Capability Monitor
                                      └─ Performance Monitor
                                              ↓
                                         SQLite Storage
                                              ↓
                                         Rule Engine
                                              ↓
                                      Analysis Queue  →  LLM Analyst
                                                              ↓
                                                    Report + Prompt Generator
                                                              ↓
                                                      GitHub Publisher
                                                      (evolution/* only)
```

## Интеграция с Core

Core должен асинхронно отправлять события в Evolution. Минимальный контракт:

```python
# Пример адаптера со стороны Core (не входит в этот репозиторий)
await evolution_client.ingest({
    "event_type": "operation_error",
    "severity": "ERROR",
    "source": "grisha_core",
    "module": "report_generator",
    "operation": "create_report",
    "task_id": "task_1042",
    "trace_id": "trace_1042",
    "main_commit": "abc123",
    "error_type": "FileGenerationError",
    "error_message": "Failed to generate report",
    "duration_ms": 2400,
})
```

Для невыполненных задач:

```python
await evolution_client.ingest({
    "event_type": "task_unfulfilled",
    "task_id": "task_1042",
    "metadata": {
        "status": "failed",
        "reason_category": "missing_capability",
        "user_request": "Сделай PDF-отчёт",
        "missing_capability": "pdf_generation",
    },
})
```

## Команды владельца

| Команда | Действие |
|---------|----------|
| `/evolution status` | Состояние системы |
| `/evolution pause` / `resume` | Пауза / продолжение |
| `/evolution analyze last 24h` | Ручной анализ |
| `/evolution analyze capabilities` | Аудит возможностей |
| `/evolution budget` | Расход токенов |
| `/evolution queue` | Очередь анализа |

## Что запрещено в v1.0

- Изменение исходников Core
- Запись в `main`
- Merge / Production-деплой
- Автоматическое внедрение предложений
- Постоянные вызовы LLM в фоне

## Структура

См. `docs/ARCHITECTURE.md` и полное ТЗ.

## Лицензия

Проект внутреннего контура. Права — у владельца Grisha.
