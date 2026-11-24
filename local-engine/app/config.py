from __future__ import annotations

import os
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


def _data_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA") or str(Path.home())
    d = Path(base) / "AI Accounting Auditor"
    d.mkdir(parents=True, exist_ok=True)
    return d


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="AI_AUDITOR_", env_file=".env", extra="ignore")

    host: str = "127.0.0.1"
    port: int = 8765
    ollama_host: str = "http://127.0.0.1:11434"
    default_model: str = "qwen2.5:7b"
    allowed_origins: list[str] = ["http://localhost:3000", "https://localhost:3000"]
    data_dir: Path = _data_dir()
    db_path: Path = _data_dir() / "audit.db"
    token_file: Path = _data_dir() / "local.token"
    log_retention_days: int = 30
    max_message_chars: int = 8000
    max_messages: int = 50
    request_timeout_seconds: float = 120.0

    def is_loopback_host(self) -> bool:
        return self.host in ("127.0.0.1", "localhost", "::1")


settings = Settings()
