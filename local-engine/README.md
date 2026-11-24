# AI Accounting Auditor - Local Engine (Phase 2)

FastAPI service bound to `127.0.0.1` only. Fronts Ollama for LOCAL mode and exposes
health, model listing and streaming chat. No accounting data leaves the PC.

## Run

```bash
cd local-engine
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
copy .env.example .env   # optional
uvicorn app.main:app --host 127.0.0.1 --port 8765
```

The service refuses to start if `AI_AUDITOR_HOST` is not a loopback address.

On first start a local token is generated at `%LOCALAPPDATA%\AI Accounting Auditor\local.token`.
Every request must carry it:

```
X-Local-Token: <token>
# or
Authorization: Bearer <token>
```

## Endpoints

- `GET  /health` - service + Ollama status, available models.
- `GET  /models` - Ollama models.
- `POST /chat`   - streaming SSE chat (`data: {"delta": "..."}` then `data: {"done": true}`).

## Security

- Binds to `127.0.0.1` only (host guard middleware + startup check).
- CORS allow-list is explicit (no wildcard).
- Localhost-only guard rejects non-loopback clients.
- Token compared with `hmac.compare_digest`.
- Request bodies validated with Pydantic (size/shape limits).
- Ollama reached over localhost only.
- Audit log is local SQLite; prompt content is not logged by default.
- Retention configurable via `AI_AUDITOR_LOG_RETENTION_DAYS`.

## Tests

```bash
.venv\Scripts\activate
pip install -r requirements-dev.txt
pytest -q
```
