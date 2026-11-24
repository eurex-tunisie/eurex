from __future__ import annotations

import json

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse

from ..auth import verify_token
from ..config import settings
from ..models import ChatRequest
from ..storage import log_event

router = APIRouter()


@router.post("")
async def chat(request: Request, body: ChatRequest, _: None = Depends(verify_token)):
    ollama = request.app.state.ollama
    model = body.model or settings.default_model
    messages = [m.model_dump() for m in body.messages]
    log_event("info", "chat.request", {"model": model, "n_messages": len(messages)})

    async def event_stream():
        try:
            async for chunk in ollama.stream_chat(model, messages):
                if isinstance(chunk, dict) and "message" in chunk and isinstance(chunk["message"], dict):
                    content = chunk["message"].get("content")
                    if content:
                        yield f"data: {json.dumps({'delta': content})}\n\n"
                if isinstance(chunk, dict) and chunk.get("done"):
                    yield f"data: {json.dumps({'done': True, 'model': model})}\n\n"
        except Exception as exc:  # noqa: BLE001
            log_event("error", "chat.stream", {"error": str(exc)})
            yield f"data: {json.dumps({'error': str(exc)})}\n\n"

    return StreamingResponse(event_stream(), media_type="text/event-stream")
