"""HTTP surface for contract §28 (prompt queue) against the real core runtime.

The point of these tests is the seam: the route must answer 202/409/429 with the
documented shapes, the queue must be visible through GET/DELETE, abort must hand
back the drafts, and a deleted session must not leave queued work behind.
"""

from __future__ import annotations

import asyncio

import httpx


def _event_data(events: list, kind: str) -> list[dict]:
    result = []
    for event in events:
        data = getattr(event, "data", None)
        if data is None and isinstance(event, dict):
            data = event.get("data")
        type_ = getattr(event, "type", None) or (
            event.get("type") if isinstance(event, dict) else None
        )
        if type_ == kind:
            result.append(data or {})
    return result


def test_queue_http_contract(core_live) -> None:
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            provider = server.app.state.runtime.provider
            provider.delay = 0.05
            provider.chunk_size = 1
            text = (f"slow first question {server.token} " * 12)[:400]

            session = (await api.post("/api/sessions", json={"title": "queue"})).json()
            sid = session["id"]
            first = await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})
            assert first.status_code == 200, first.text

            # 1) busy + queue=true -> 202 receipt, no message row yet.
            second = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={
                    "text": "second question",
                    "queue": True,
                    "client_request_id": "k1",
                    "attachments": [
                        {"name": "a.png", "mime": "image/png", "size": 3, "data": "QUJD"}
                    ],
                },
            )
            assert second.status_code == 202, second.text
            receipt = second.json()
            assert receipt["queued"] is True
            assert receipt["position"] == 1
            assert receipt["message_id"] is None
            assert receipt["queue_id"].startswith("q_")

            duplicate = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "second question", "queue": True, "client_request_id": "k1"},
            )
            assert duplicate.status_code == 202, duplicate.text
            assert duplicate.json()["queue_id"] == receipt["queue_id"]
            assert duplicate.json()["position"] == 1

            third = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "third question", "queue": True},
            )
            assert third.status_code == 202, third.text
            assert third.json()["position"] == 2

            # 2) GET queue: no base64, only name/mime/size.
            queue = (await api.get(f"/api/sessions/{sid}/queue")).json()
            assert [item["text"] for item in queue["items"]] == [
                "second question",
                "third question",
            ]
            assert queue["items"][0]["attachments"] == [
                {"name": "a.png", "mime": "image/png", "size": 3}
            ]
            assert "data" not in queue["items"][0]["attachments"][0]

            # 3) queue_len is a read-only derived field on the session + list.
            detail = (await api.get(f"/api/sessions/{sid}")).json()
            assert detail["queue_len"] == 2
            listed = (await api.get("/api/sessions?limit=200")).json()["items"]
            assert next(item for item in listed if item["id"] == sid)["queue_len"] == 2

            # 4) DELETE one, 404 on the second attempt, then clear the rest.
            removed = await api.delete(f"/api/sessions/{sid}/queue/{third.json()['queue_id']}")
            assert removed.status_code == 200 and removed.json() == {"removed": True}
            missing = await api.delete(f"/api/sessions/{sid}/queue/{third.json()['queue_id']}")
            assert missing.status_code == 404
            cleared = await api.delete(f"/api/sessions/{sid}/queue")
            assert cleared.status_code == 200
            assert cleared.json()["removed"] == 1
            assert cleared.json()["items"][0]["text"] == "second question"
            assert (await api.get(f"/api/sessions/{sid}/queue")).json()["items"] == []
            assert (await api.get(f"/api/sessions/{sid}")).json()["queue_len"] == 0

            # 5) queue absent/false keeps the legacy 409.
            legacy = await api.post(f"/api/sessions/{sid}/prompt", json={"text": "busy"})
            assert legacy.status_code == 409, legacy.text
            assert legacy.json()["code"] == "session_busy"
            explicit_false = await api.post(
                f"/api/sessions/{sid}/prompt", json={"text": "busy", "queue": False}
            )
            assert explicit_false.status_code == 409, explicit_false.text

            # 6) the 11th enqueue is refused with 429 queue_full.
            for index in range(1, 11):
                accepted = await api.post(
                    f"/api/sessions/{sid}/prompt",
                    json={
                        "text": f"queued {index}",
                        "queue": True,
                        "client_request_id": f"b{index}",
                    },
                )
                assert accepted.status_code == 202, accepted.text
            overflow = await api.post(
                f"/api/sessions/{sid}/prompt", json={"text": "overflow", "queue": True}
            )
            assert overflow.status_code == 429, overflow.text
            assert overflow.json()["code"] == "queue_full"

            # 7) abort clears everything and hands the drafts back.
            aborted = await api.post(f"/api/sessions/{sid}/abort")
            assert aborted.status_code == 200, aborted.text
            body = aborted.json()
            assert body["aborted"] is True
            assert [item["text"] for item in body["cleared"]] == [
                f"queued {index}" for index in range(1, 11)
            ]
            assert (await api.get(f"/api/sessions/{sid}/queue")).json()["items"] == []
            assert (await api.get(f"/api/sessions/{sid}")).json()["queue_len"] == 0

            events = await server.app.state.runtime.replay(0)
            queued_events = _event_data(events, "prompt.queued")
            assert queued_events
            assert "data" not in queued_events[0]["attachments"][0]
            abort_events = _event_data(events, "queue.cleared")
            assert abort_events[-1]["reason"] == "abort"
            assert len(abort_events[-1]["items"]) == 10

            # 8) deleting a session drops its queue (and the session).
            other = (await api.post("/api/sessions", json={"title": "gone"})).json()
            await api.post(f"/api/sessions/{other['id']}/prompt", json={"text": text})
            queued = await api.post(
                f"/api/sessions/{other['id']}/prompt",
                json={"text": "never runs", "queue": True},
            )
            assert queued.status_code == 202
            deleted = await api.delete(f"/api/sessions/{other['id']}")
            assert deleted.status_code == 200
            assert (await api.get(f"/api/sessions/{other['id']}")).status_code == 404
            assert (await api.get(f"/api/sessions/{other['id']}/queue")).status_code == 404

    asyncio.run(scenario())


def test_priority_and_promote_http(core_live) -> None:
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            provider = server.app.state.runtime.provider
            provider.delay = 0.05
            provider.chunk_size = 1
            sid = (await api.post("/api/sessions", json={"title": "priority"})).json()["id"]
            slow = await api.post(
                f"/api/sessions/{sid}/prompt", json={"text": "hold the turn open " * 20}
            )
            assert slow.status_code == 200, slow.text

            a = (
                await api.post(
                    f"/api/sessions/{sid}/prompt", json={"text": "A", "queue": True}
                )
            ).json()
            b = (
                await api.post(
                    f"/api/sessions/{sid}/prompt", json={"text": "B", "queue": True}
                )
            ).json()
            c_response = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "C", "queue": True, "priority": True},
            )
            assert c_response.status_code == 202, c_response.text
            c = c_response.json()
            assert c["position"] == 1  # 插队到队首
            assert a["position"] == 1 and b["position"] == 2

            queue = (await api.get(f"/api/sessions/{sid}/queue")).json()
            assert [item["text"] for item in queue["items"]] == ["C", "A", "B"]
            assert [item["position"] for item in queue["items"]] == [1, 2, 3]

            # promote A（原本第 2 条）→ 队首，其余相对顺序稳定
            promoted = await api.post(f"/api/sessions/{sid}/queue/{a['queue_id']}/promote")
            assert promoted.status_code == 200, promoted.text
            assert promoted.json() == {
                "ok": True,
                "queue_id": a["queue_id"],
                "position": 1,
                "items": [a["queue_id"], c["queue_id"], b["queue_id"]],
            }
            assert [
                item["queue_id"]
                for item in (await api.get(f"/api/sessions/{sid}/queue")).json()["items"]
            ] == [a["queue_id"], c["queue_id"], b["queue_id"]]

            missing = await api.post(f"/api/sessions/{sid}/queue/q_missing/promote")
            assert missing.status_code == 404, missing.text
            assert missing.json()["code"] == "queue_item_not_found"

            events = await server.app.state.runtime.replay(0)
            reordered = _event_data(events, "queue.reordered")
            assert reordered[-1]["reason"] == "promote"
            assert reordered[-1]["items"] == [a["queue_id"], c["queue_id"], b["queue_id"]]

            await api.post(f"/api/sessions/{sid}/abort")
            # A dequeued/cleared id is no longer promotable.
            gone = await api.post(f"/api/sessions/{sid}/queue/{a['queue_id']}/promote")
            assert gone.status_code == 404
            assert gone.json()["code"] == "queue_item_not_found"

    asyncio.run(scenario())
