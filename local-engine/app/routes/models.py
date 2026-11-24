from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request

from ..auth import verify_token
from ..config import settings

router = APIRouter()


@router.get("")
async def list_models(request: Request, _: None = Depends(verify_token)):
    ollama = request.app.state.ollama
    h = await ollama.health()
    if not h.get("ok"):
        raise HTTPException(status_code=503, detail="ollama unavailable")
    models = await ollama.list_models()
    return {"models": models, "default": settings.default_model}
