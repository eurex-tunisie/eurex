from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request

from ..auth import verify_token
from ..config import settings
from ..storage import log_event

router = APIRouter()


@router.get("/health")
async def health(request: Request, _: None = Depends(verify_token)):
    ollama = request.app.state.ollama
    h = await ollama.health()
    models: list[str] = []
    if h.get("ok"):
        try:
            models = [m.get("name") for m in await ollama.list_models() if m.get("name")]
        except Exception:  # noqa: BLE001
            models = []
    log_event("info", "health.check", {"ollama_ok": bool(h.get("ok")), "n_models": len(models)})
    return {
        "status": "ok",
        "host": settings.host,
        "port": settings.port,
        "ollama": h,
        "default_model": settings.default_model,
        "models_available": models,
    }
