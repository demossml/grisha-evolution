# Grisha Evolution — Architecture Notes

## Independence

Evolution runs as a separate process (or container). Communication with Core is one-way event ingestion. Core must not await Evolution for user-facing work.

## Data flow

1. Core emits structured events (JSON).
2. EventCollector validates & normalizes (async, bounded queue).
3. EventBus fans out to Observer, CapabilityMonitor, PerformanceMonitor.
4. All events are persisted to SQLite (WAL).
5. Rule Engine + Deduplicator decide whether to enqueue LLM analysis.
6. LLM Analyst runs only for queued jobs / manual commands.
7. Report + Prompt generators produce Markdown artefacts.
8. GitHubPublisher writes to `evolution/*` only (local mirror always; remote when configured).

## Token economy

- Zero LLM calls for routine logging.
- Fingerprinting + cooldown prevent duplicate analyses.
- Daily / per-analysis budgets enforced by Rule Engine.

## Security

- SecretFilter redacts tokens/passwords before storage and before LLM context.
- DataSanitizer wraps external content as UNTRUSTED DATA.
- Analyst has no shell / no write access to Core.
- GitHub App permissions must forbid `main` write and production secrets.

## Next integration step

Produce `GRISHA_EVOLUTION_INTEGRATION_SPEC.md` after auditing the real Core logging and task-completion points (TZ §38).
