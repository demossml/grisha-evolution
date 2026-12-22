"""Prompt Generator — ready-to-use developer prompts (TZ §16)."""

from __future__ import annotations

from typing import Any


class PromptGenerator:
    TEMPLATE = """РОЛЬ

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
"""

    def build(
        self,
        *,
        title: str,
        diagnosis: str,
        event: dict[str, Any],
    ) -> str:
        excerpt = diagnosis[:1500] + ("…" if len(diagnosis) > 1500 else "")
        return self.TEMPLATE.format(
            title=title,
            diagnosis_excerpt=excerpt,
            event_id=event.get("event_id") or "n/a",
            module=event.get("module") or "n/a",
            operation=event.get("operation") or "n/a",
            error_type=event.get("error_type") or "n/a",
            main_commit=event.get("main_commit") or "unknown",
            fingerprint=event.get("fingerprint") or "n/a",
        )
