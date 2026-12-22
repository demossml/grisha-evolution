"""Configuration loader for Grisha Evolution."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict


ROOT = Path(__file__).resolve().parent.parent
CONFIG_DIR = ROOT / "config"
DATA_DIR = ROOT / "data"
LOGS_DIR = ROOT / "logs"


class TokenBudget(BaseModel):
    per_analysis: int = 8000
    daily: int = 30000
    monthly: int = 500000


class LLMConfig(BaseModel):
    enabled: bool = True
    automatic_analysis: bool = True
    manual_analysis: bool = True
    max_concurrent_analyses: int = 2
    token_budget: TokenBudget = Field(default_factory=TokenBudget)


class ObserverConfig(BaseModel):
    enabled: bool = True
    fingerprinting: bool = True
    deduplication: bool = True
    cooldown_minutes: int = 60


class CapabilityMonitorConfig(BaseModel):
    enabled: bool = True
    analyze_failed_tasks: bool = True
    analyze_partial_tasks: bool = True
    analyze_blocked_tasks: bool = True


class PerformanceMonitorConfig(BaseModel):
    enabled: bool = True
    anomaly_threshold_factor: float = 2.5


class StorageConfig(BaseModel):
    backend: str = "sqlite"
    path: str = "data/evolution.db"
    wal: bool = True
    ordinary_events_retention_days: int = 30
    errors_retention_days: int = 180
    reports_retention: str = "permanent"


class GitHubConfig(BaseModel):
    enabled: bool = False
    branch_prefix: str = "evolution/"
    allow_main_write: bool = False
    allow_main_merge: bool = False
    allow_production_access: bool = False
    create_pull_requests: bool = True
    repository: str = ""


class DevelopmentConfig(BaseModel):
    code_generation: bool = False
    code_modification: bool = False
    automatic_merge: bool = False
    automatic_deployment: bool = False


class SecurityConfig(BaseModel):
    redact_secrets: bool = True
    sanitize_external_data: bool = True
    audit_actions: bool = True


class QueueConfig(BaseModel):
    max_size: int = 10000
    batch_size: int = 50


class LoggingConfig(BaseModel):
    level: str = "INFO"
    format: str = "json"


class EvolutionSettings(BaseModel):
    enabled: bool = True
    mode: str = "observer"
    llm: LLMConfig = Field(default_factory=LLMConfig)
    observer: ObserverConfig = Field(default_factory=ObserverConfig)
    capability_monitor: CapabilityMonitorConfig = Field(default_factory=CapabilityMonitorConfig)
    performance_monitor: PerformanceMonitorConfig = Field(default_factory=PerformanceMonitorConfig)
    storage: StorageConfig = Field(default_factory=StorageConfig)
    github: GitHubConfig = Field(default_factory=GitHubConfig)
    development: DevelopmentConfig = Field(default_factory=DevelopmentConfig)
    security: SecurityConfig = Field(default_factory=SecurityConfig)
    queue: QueueConfig = Field(default_factory=QueueConfig)
    logging: LoggingConfig = Field(default_factory=LoggingConfig)


class Settings(BaseSettings):
    """Top-level settings. Env vars: EVOLUTION__LLM__DAILY etc. via nested delimiter."""

    model_config = SettingsConfigDict(
        env_prefix="EVOLUTION_",
        env_nested_delimiter="__",
        extra="ignore",
    )

    evolution: EvolutionSettings = Field(default_factory=EvolutionSettings)


def load_yaml_config(path: Path | None = None) -> dict[str, Any]:
    path = path or (CONFIG_DIR / "evolution.yaml")
    if not path.exists():
        return {}
    with path.open(encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    return data


def get_settings(config_path: Path | None = None) -> Settings:
    raw = load_yaml_config(config_path)
    return Settings(**raw)


def ensure_dirs() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
