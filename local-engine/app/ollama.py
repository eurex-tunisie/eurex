from __future__ import annotations

import json
from typing import Any, AsyncIterator

import httpx

from .config import settings


class OllamaClient:
    def __init__(self) -> None:
        self.base = settings.ollama_host.rstrip("/")
        self.client = httpx.AsyncClient(timeout=settings.request_timeout_seconds)

    async def health(self) -> dict[str, Any]:
        try:
            r = await self.client.get(f"{self.base}/api/version")
            r.raise_for_status()
            return {"ok": True, "version": r.json().get("version")}
        except Exception as exc:  # noqa: BLE001
            try:
                r = await self.client.get(f"{self.base}/")
                return {"ok": r.status_code == 200, "version": None, "detail": r.text[:200]}
            except Exception as exc2:  # noqa: BLE001
                return {"ok": False, "error": str(exc2)}

    async def list_models(self) -> list[dict[str, Any]]:
        r = await self.client.get(f"{self.base}/api/tags")
        r.raise_for_status()
        return r.json().get("models", [])

    async def stream_chat(self, model: str, messages: list[dict[str, str]]) -> AsyncIterator[dict[str, Any]]:
        payload = {"model": model, "messages": messages, "stream": True}
        async with self.client.stream("POST", f"{self.base}/api/chat", json=payload) as resp:
            resp.raise_for_status()
            async for line in resp.aiter_lines():
                line = line.strip()
                if not line:
                    continue
                try:
                    yield json.loads(line)
                except json.JSONDecodeError:
                    continue

    async def close(self) -> None:
        await self.client.aclose()
