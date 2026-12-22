export class PromptGenerator {
  private readonly template = `РОЛЬ

Ты выступаешь в роли senior software engineer
и отвечаешь за исследование и реализацию
изменений в проекте Grisha.

КОНТЕКСТ

{title}

{diagnosis_excerpt}

ИСТОЧНИК ПРОБЛЕМЫ

- event_id: {event_id}
- module: {module}
- operation: {operation}
- error_type: {error_type}
- main_commit: {main_commit}
- fingerprint: {fingerprint}

ЦЕЛЬ

Исследовать описанную проблему, подтвердить или опровергнуть гипотезы
и подготовить минимально необходимые изменения.

ОБЯЗАТЕЛЬНЫЙ ПОРЯДОК РАБОТЫ

1. Изучи текущую архитектуру.
2. Найди соответствующие компоненты.
3. Проверь существующие реализации.
4. Не создавай дублирующие функции.
5. Определи минимально необходимый объём изменений.
6. Проведи анализ совместимости.
7. Подготовь план реализации.

ОГРАНИЧЕНИЯ

- Не изменяй существующие функции без необходимости.
- Не нарушай обратную совместимость.
- Не удаляй существующие механизмы.
- Не меняй архитектуру за пределами задачи без отдельного обоснования.
- Не записывай секреты и персональные данные в код или коммиты.

ТЕСТИРОВАНИЕ

- Опиши необходимые тесты.
- Проверь негативные сценарии.
- Проверь отсутствие регрессий.

КРИТЕРИИ ГОТОВНОСТИ

- Проблема воспроизведена или подтверждена по логам.
- Исправление / улучшение реализовано минимальным диффом.
- Добавлены или обновлены тесты.
- Документация обновлена при необходимости.

РЕЗУЛЬТАТ

Предоставь описание изменений, затронутых файлов, тестов и рисков.
`;

  build(opts: {
    title: string;
    diagnosis: string;
    event: Record<string, unknown>;
  }): string {
    const excerpt =
      opts.diagnosis.length > 1500 ? opts.diagnosis.slice(0, 1500) + "…" : opts.diagnosis;
    return this.template
      .replace("{title}", opts.title)
      .replace("{diagnosis_excerpt}", excerpt)
      .replace("{event_id}", String(opts.event.event_id ?? "n/a"))
      .replace("{module}", String(opts.event.module ?? "n/a"))
      .replace("{operation}", String(opts.event.operation ?? "n/a"))
      .replace("{error_type}", String(opts.event.error_type ?? "n/a"))
      .replace("{main_commit}", String(opts.event.main_commit ?? "unknown"))
      .replace("{fingerprint}", String(opts.event.fingerprint ?? "n/a"));
  }
}
