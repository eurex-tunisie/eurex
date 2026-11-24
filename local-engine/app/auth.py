from __future__ import annotations

import hmac
import secrets
from pathlib import Path

from fastapi import HTTPException, Request, Security
from fastapi.security import APIKeyHeader

from .config import settings

_header = APIKeyHeader(name="X-Local-Token", auto_error=False)


def _load_or_create_token() -> str:
    path = settings.token_file
    if path.exists():
        value = path.read_text(encoding="utf-8").strip()
        if value:
            return value
    token = secrets.token_urlsafe(32)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(token, encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return token


TOKEN: str = _load_or_create_token()


def get_token() -> str:
    return TOKEN


async def verify_token(request: Request, x_local_token: str | None = Security(_header)) -> None:
    candidate = x_local_token
    if candidate is None:
        auth = request.headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            candidate = auth[7:].strip()
    if not candidate or not hmac.compare_digest(candidate, TOKEN):
        raise HTTPException(status_code=401, detail="invalid or missing local token")
