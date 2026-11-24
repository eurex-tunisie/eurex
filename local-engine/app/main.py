from __future__ import annotations

import json
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .auth import verify_token, TOKEN  # noqa: F401
from .config import settings
from .cors import install_cors
from .ollama import OllamaClient
from .storage import init_db, log_event

import socket


def _is_loopback(host: str) -> bool:
    return host in ("127.0.0.1", "localhost", "::1")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not settings.is_loopback_host():
        raise RuntimeError("refusing to bind to a non-loopback host")
    init_db()
    log_event("info", "service.start", {"host": settings.host, "port": settings.port})
    app.state.ollama = OllamaClient()
    try:
        yield
    finally:
        await app.state.ollama.close()
        log_event("info", "service.stop", {})


app = FastAPI(
    title="AI Accounting Auditor - Local Engine",
    version="0.1.0",
    lifespan=lifespan,
)
install_cors(app)


@app.middleware("http")
async def localhost_guard(request: Request, call_next):
    client = request.client
    if client is None or client.host not in ("127.0.0.1", "::1", "localhost"):
        return JSONResponse(status_code=403, content={"detail": "localhost only"})
    return await call_next(request)


@app.exception_handler(Exception)
async def on_error(request: Request, exc: Exception):
    log_event("error", "unhandled", {"path": str(request.url.path), "error": str(exc)})
    return JSONResponse(status_code=500, content={"detail": "internal error"})


from .routes import health, models, chat  # noqa: E402

app.include_router(health.router)
app.include_router(models.router, prefix="/models", tags=["models"])
app.include_router(chat.router, prefix="/chat", tags=["chat"])


@app.get("/")
async def root():
    return {"service": "ai-accounting-auditor-local", "status": "ok", "ollama_host": settings.ollama_host}
