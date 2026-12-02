"""Watcher: 200 ms debounce turns a burst of writes into `file.changed`."""

from __future__ import annotations

import asyncio
import json

import httpx
import websockets


async def drain(ws, idle: float, limit: int = 200) -> list[dict]:
    events: list[dict] = []
    for _ in range(limit):
        try:
            raw = await asyncio.wait_for(ws.recv(), idle)
        except TimeoutError:
            break
        events.append(json.loads(raw))
    return events


def test_writes_emit_file_changed(watched_live) -> None:
    server = watched_live

    async def scenario() -> None:
        written = {f"watch/f{i}.txt" for i in range(3)}
        url = f"{server.ws}/ws?since=0&token={server.token}"
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
            assert hello["type"] == "server.hello"
            await drain(ws, idle=0.2)
            async with httpx.AsyncClient(
                base_url=server.http, headers=server.headers, timeout=10
            ) as api:
                for index, path in enumerate(sorted(written)):
                    response = await api.put(
                        "/api/files/content", json={"path": path, "content": str(index)}
                    )
                    assert response.status_code == 200
            changed = []
            for _ in range(200):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 4))
                except TimeoutError:
                    break
                if event["type"] == "file.changed":
                    changed.append(event)

        assert changed, "watcher published no file.changed events"
        paths = {event["data"]["path"] for event in changed}
        assert paths & written, paths
        assert paths <= written | {"watch"}
        assert all(event["data"]["kind"] in {"created", "modified", "deleted"} for event in changed)
        assert all(event["session"] is None for event in changed)
        pairs = [(event["data"]["path"], event["data"]["kind"]) for event in changed]
        assert len(pairs) == len(set(pairs)), f"duplicate change events: {pairs}"
        # Debounce: three writes must not explode into dozens of events.
        assert len(changed) <= 6, changed

    asyncio.run(scenario())
