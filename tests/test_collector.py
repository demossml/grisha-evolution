"""Unit tests for collector, fingerprinting, secrets, cooldowns."""

from __future__ import annotations

from collector.event_models import Event, EventType, Severity
from collector.event_validator import EventValidator
from collector.event_normalizer import EventNormalizer
from observers.fingerprint import FingerprintGenerator
from observers.deduplication import Deduplicator
from security.secret_filter import SecretFilter


def test_validator_accepts_valid():
    v = EventValidator()
    ok, err = v.validate({
        "event_type": "operation_error",
        "source": "grisha_core",
    })
    assert ok and err is None


def test_validator_rejects_missing():
    v = EventValidator()
    ok, err = v.validate({"event_type": "operation_error"})
    assert not ok
    assert "source" in (err or "")


def test_validator_rejects_bad_type():
    v = EventValidator()
    ok, err = v.validate({"event_type": "not_a_real_type", "source": "x"})
    assert not ok


def test_normalizer_fills_timestamp():
    n = EventNormalizer()
    e = n.normalize({
        "event_type": "operation_error",
        "source": "grisha_core",
        "severity": "ERROR",
        "module": "report_generator",
        "error_type": "FileGenerationError",
        "error_message": "Failed",
        "custom_field": 123,
    })
    assert e.event_type == EventType.OPERATION_ERROR
    assert e.severity == Severity.ERROR
    assert e.metadata.get("custom_field") == 123
    assert e.timestamp is not None
    assert e.event_id.startswith("evt_")


def test_fingerprint_stable_across_dynamic_ids():
    fp = FingerprintGenerator()
    e1 = Event(
        event_type=EventType.OPERATION_ERROR,
        severity=Severity.ERROR,
        module="report_generator",
        operation="create_report",
        error_type="FileGenerationError",
        error_message="Failed to generate report task_abc123",
    )
    e2 = Event(
        event_type=EventType.OPERATION_ERROR,
        severity=Severity.ERROR,
        module="report_generator",
        operation="create_report",
        error_type="FileGenerationError",
        error_message="Failed to generate report task_xyz999",
    )
    assert fp.generate(e1) == fp.generate(e2)


def test_fingerprint_differs_by_module():
    fp = FingerprintGenerator()
    e1 = Event(
        event_type=EventType.OPERATION_ERROR,
        severity=Severity.ERROR,
        module="a",
        error_type="X",
        error_message="boom",
    )
    e2 = Event(
        event_type=EventType.OPERATION_ERROR,
        severity=Severity.ERROR,
        module="b",
        error_type="X",
        error_message="boom",
    )
    assert fp.generate(e1) != fp.generate(e2)


def test_deduplicator_new_always_analyzes():
    d = Deduplicator(cooldown_minutes=60)
    should, reason = d.should_analyze("fp1", is_new=True, is_critical=False)
    assert should and reason == "new_fingerprint"


def test_deduplicator_cooldown():
    d = Deduplicator(cooldown_minutes=60)
    d.mark_analysed("fp1")
    should, reason = d.should_analyze("fp1", is_new=False, is_critical=False)
    assert not should
    assert reason == "in_cooldown"


def test_secret_filter_redacts_keys():
    f = SecretFilter()
    text = "Failed with api_key=sk-abcdefghijklmnopqrstuvwxyz password=hunter2"
    out = f.redact_text(text)
    assert "sk-abcdefghijklmnopqrstuvwxyz" not in out
    assert "hunter2" not in out
    assert "REDACTED" in out


def test_secret_filter_dict():
    f = SecretFilter()
    data = {"token": "abc", "message": "ok", "nested": {"password": "x"}}
    out = f.redact_dict(data)
    assert out["token"] == "<REDACTED>"
    assert out["message"] == "ok"
    assert out["nested"]["password"] == "<REDACTED>"
