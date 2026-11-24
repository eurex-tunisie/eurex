import pytest


@pytest.mark.asyncio
async def test_health_ok(client, token):
    r = await client.get("/health", headers={"X-Local-Token": token})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["host"] == "127.0.0.1"
    assert body["ollama"]["ok"] is True
    assert "qwen2.5:7b" in body["models_available"]


@pytest.mark.asyncio
async def test_health_requires_token(client):
    r = await client.get("/health")
    assert r.status_code == 401
    assert "detail" in r.json()


@pytest.mark.asyncio
async def test_health_rejects_wrong_token(client):
    r = await client.get("/health", headers={"X-Local-Token": "wrong"})
    assert r.status_code == 401
