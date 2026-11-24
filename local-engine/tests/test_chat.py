import pytest


@pytest.mark.asyncio
async def test_chat_streams_deltas_and_done(client, token):
    r = await client.post(
        "/chat",
        headers={"X-Local-Token": token},
        json={"messages": [{"role": "user", "content": "hi"}]},
    )
    assert r.status_code == 200
    body = r.text
    assert "data:" in body
    assert '"delta": "Hello "' in body or '"delta":"Hello "' in body
    assert '"delta": "world"' in body or '"delta":"world"' in body
    assert '"done": true' in body or '"done":true' in body


@pytest.mark.asyncio
async def test_chat_requires_token(client):
    r = await client.post("/chat", json={"messages": [{"role": "user", "content": "hi"}]})
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_chat_rejects_empty_messages(client, token):
    r = await client.post("/chat", headers={"X-Local-Token": token}, json={"messages": []})
    assert r.status_code == 422


@pytest.mark.asyncio
async def test_chat_rejects_invalid_role(client, token):
    r = await client.post(
        "/chat",
        headers={"X-Local-Token": token},
        json={"messages": [{"role": "admin", "content": "hi"}]},
    )
    assert r.status_code == 422


@pytest.mark.asyncio
async def test_chat_rejects_oversized_message(client, token):
    r = await client.post(
        "/chat",
        headers={"X-Local-Token": token},
        json={"messages": [{"role": "user", "content": "x" * 100000}]},
    )
    assert r.status_code == 422


@pytest.mark.asyncio
async def test_models_endpoint(client, token):
    r = await client.get("/models", headers={"X-Local-Token": token})
    assert r.status_code == 200
    body = r.json()
    assert body["default"] == "qwen2.5:7b"
    assert any(m.get("name") == "qwen2.5:7b" for m in body["models"])
