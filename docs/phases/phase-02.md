# Phase 2 Report — Local FastAPI + Ollama Integration

Date: 2026-11-24
Scope: spec roadmap Phase 2. Local service on 127.0.0.1 with secure auth, strict CORS,
request validation, Ollama connectivity, model selection, streaming, health checks, error
handling, SQLite audit log.

## What was built

`/local-engine`

- `app/config.py` — pydantic-settings; host/port/ollama host/model/origins/data dir, all
  overridable via `AI_AUDITOR_*` env vars. `is_loopback_host()` guard.
- `app/auth.py` — token minted once into `%LOCALAPPDATA%\AI Accounting Auditor\local.token`
  (mode 0600 where possible); `X-Local-Token` or `Authorization: Bearer`; `hmac.compare_digest`.
- `app/cors.py` — explicit origin allow-list (no wildcard), credentials disabled.
- `app/storage.py` — local SQLite audit log (`audit_log` table, indexed, retention purge).
- `app/ollama.py` — async httpx client: `/api/version`, `/api/tags`, streaming `/api/chat`.
- `app/models.py` — Pydantic `ChatMessage`/`ChatRequest` with role pattern, length and count
  limits.
- `app/main.py` — FastAPI app with lifespan, localhost-only middleware, global error handler
  (no stack traces in responses), routers.
- `app/routes/health.py`, `models.py`, `chat.py` (SSE streaming).
- `tests/` — 14 tests (health, auth incl. bearer + CORS, chat streaming + validation, models).
- `requirements.txt`, `requirements-dev.txt`, `.env.example`, `pytest.ini`, `README.md`.
- `.venv/` (gitignored) with all dependencies installed.

## Validation performed (all on this machine)

| Check | Command | Result |
|---|---|---|
| Unit/integration tests | `pytest -q` | ✅ 14/14 pass in 0.47s |
| Service startup | `uvicorn app.main:app --host 127.0.0.1 --port 8765` | ✅ "Application startup complete" |
| Health (real Ollama) | `GET /health` | ✅ `ollama.ok=true`, version 0.40.18, model `qwen2.5:7b` available |
| Streaming chat (real Ollama) | `POST /chat` "Reply with exactly: PONG" | ✅ SSE deltas `P` + `ONG`, then `{"done":true}`; model answered "PONG" |
| Token auth | missing/wrong token | ✅ 401 |
| CORS | disallowed origin | ✅ no allow-origin header returned |
| Non-loopback bind | config guard | ✅ refuses non-loopback host at startup |

## Honest limitations / open items

1. **Streaming is SSE over HTTP/1.1**, not WebSockets. Sufficient for Phase 2; revisit if needed.
2. **No request rate limiting yet** — that lands in Phase 5 (Cloudflare) and optionally locally.
3. **Audit log stores metadata only** (model, message count, errors). Prompt content is never
   logged by default. Retention configurable.
4. **Ollama must be running** before the service starts; `/health` reports `ok:false` otherwise
   but the service stays up.
5. **No TLS on the local service** (plain HTTP on 127.0.0.1). Acceptable because traffic never
   leaves the loopback interface; the add-in calls `http://127.0.0.1:8765`. Documented.
6. **Token file permissions** best-effort on Windows (chmod 0600 is POSIX-only); relies on
   per-user `%LOCALAPPDATA%` ACLs.

## Phase gate

Phase 2 functional code: ✅
Phase 2 tests: ✅ 14/14
Phase 2 documentation: ✅ this report + README
Phase 2 errors reported honestly: ✅ (items 1-6 above)

**Phase 2 complete.** Next: Phase 3 (accounting audit engine).
