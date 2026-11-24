"""Local FastAPI engine for the AI Accounting Auditor.

Security invariants (enforced here and tested):
- Binds to 127.0.0.1 only. Refuses non-loopback hosts at startup.
- Token auth on every route except none (all routes require the local token).
- CORS allow-list is explicit; no wildcard origin.
- Request bodies are validated with Pydantic (size + shape limits).
- Ollama is reached over localhost only.
- Audit log is local SQLite; no prompt content is logged by default.
"""
