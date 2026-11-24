import os
import tempfile

_DATA_DIR = tempfile.mkdtemp(prefix="ai-auditor-test-")
os.environ.setdefault("AI_AUDITOR_HOST", "127.0.0.1")
os.environ.setdefault("AI_AUDITOR_PORT", "8799")
os.environ.setdefault("AI_AUDITOR_DATA_DIR", _DATA_DIR)
os.environ.setdefault("AI_AUDITOR_DB_PATH", os.path.join(_DATA_DIR, "test.db"))
os.environ.setdefault("AI_AUDITOR_TOKEN_FILE", os.path.join(_DATA_DIR, "local.token"))
os.environ.setdefault("AI_AUDITOR_OLLAMA_HOST", "http://127.0.0.1:11434")
os.environ.setdefault("AI_AUDITOR_ALLOWED_ORIGINS", '["http://localhost:3000","https://localhost:3000"]')
os.environ.setdefault("AI_AUDITOR_LOG_RETENTION_DAYS", "30")

import pytest  # noqa: E402
from httpx import ASGITransport, AsyncClient  # noqa: E402

from app import main as main_mod  # noqa: E402
from app import ollama as ollama_mod  # noqa: E402
from app.main import app  # noqa: E402
from app.auth import TOKEN  # noqa: E402


class FakeOllama:
    def __init__(self) -> None:
        pass

    async def health(self):
        return {"ok": True, "version": "test-ollama"}

    async def list_models(self):
        return [{"name": "qwen2.5:7b", "size": 123}]

    async def stream_chat(self, model, messages):
        yield {"message": {"content": "Hello "}, "done": False}
        yield {"message": {"content": "world"}, "done": False}
        yield {"done": True}

    async def close(self):
        pass


# Patch before any request triggers the lifespan.
ollama_mod.OllamaClient = FakeOllama
main_mod.OllamaClient = FakeOllama


@pytest.fixture
def token() -> str:
    return TOKEN


@pytest.fixture
async def client():
    async with app.router.lifespan_context(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as c:
            yield c
