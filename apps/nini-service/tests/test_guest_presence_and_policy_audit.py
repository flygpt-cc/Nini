"""T1247 appendix-1/appendix-2 (+ T905 B backend / T908 service metadata).

* `GET /api/relay/channels` lists open channels (opaque id, prefix, established
  time, last activity) with no digest/device/IP; `POST /api/relay/channels/{ch}
  /close` drops exactly that one channel and tells the relay to close it.
* `GET /api/relay/pairings` rows carry non-sensitive corroboration (`connected`,
  `connections`, `last_active_at`) next to the host-typed label (T908).
* `PUT /api/policy/guest` and `PUT /api/policy/guest/{code_id}` append a
  `guest.policy.updated` audit row (who / target / before / after / at), read
  back host-only at `GET /api/policy/guest/audit`.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
from nini_service.pairing_store import code_sha256

CODE = "ABCDE-FGHJK"
CH = "ch_presence"


def test_channels_presence_close_and_pairing_activity(workspace: Path, tmp_path: Path) -> None:
    from test_e2e import bridge

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", e2e="required", codes=(CODE,)) as (
            b,
            _runtime,
        ):
            b.open(CH)
            _client, _hello = await b.handshake(code=CODE, ch=CH)
            relay = b.relay
            assert CH in relay.channels
            client = httpx.AsyncClient(
                transport=httpx.ASGITransport(app=b.app),
                base_url="http://nini.test",
                headers={"Authorization": f"Bearer {b.app.state.token}"},
            )
            async with client as api:
                listed = await api.get("/api/relay/channels")
                assert listed.status_code == 200, listed.text
                body = listed.json()
                assert body["paired_clients"] == 1, body
                rows = body["items"]
                assert [row["channel"] for row in rows] == [CH], rows
                row = rows[0]
                assert row["prefix"] == CH[:6]
                assert row["created_at"].endswith("Z") and row["last_activity_at"].endswith("Z")
                assert isinstance(row["idle_ms"], int) and row["idle_ms"] >= 0
                assert row["closed"] is False
                # No credential material on the presence payload.
                assert code_sha256(CODE) not in listed.text
                assert CODE.replace("-", "") not in listed.text

                pairings = await api.get("/api/relay/pairings")
                assert pairings.status_code == 200, pairings.text
                p_rows = pairings.json()["pairings"]
                assert len(p_rows) == 1, p_rows
                p_row = p_rows[0]
                assert p_row["connected"] == 1, p_row
                assert p_row["connections"] == 1, p_row
                assert p_row["last_active_at"] is not None
                assert code_sha256(CODE) not in pairings.text

                closed = await api.post(f"/api/relay/channels/{CH}/close")
                assert closed.status_code == 200, closed.text
                assert closed.json() == {"ok": True, "channel": CH, "closed": True}
                assert CH not in relay.channels
                # The relay was told to drop this one channel (no rotate-key).
                assert any(
                    message.get("t") == "close" and message.get("ch") == CH
                    for message in b.socket.sent
                )
                # Idempotent second close: nothing to close, still 200.
                again = await api.post(f"/api/relay/channels/{CH}/close")
                assert again.status_code == 200
                assert again.json()["closed"] is False

                after = (await api.get("/api/relay/pairings")).json()["pairings"][0]
                assert after["connected"] == 0, after
                assert after["connections"] >= 1, after
                assert after["last_active_at"] is not None

    asyncio.run(scenario())


def test_policy_changes_are_audited_with_who_before_after(app: Any, client: Any) -> None:
    entry = app.state.relay.pairing.add("AAAAA-BBBBB")
    put = client.put("/api/policy/guest", json={"default": {"files.write": "allow"}})
    assert put.status_code == 200, put.text
    put_code = client.put(f"/api/policy/guest/{entry.id}", json={"files.write": "deny"})
    assert put_code.status_code == 200, put_code.text

    audit = client.get("/api/policy/guest/audit")
    assert audit.status_code == 200, audit.text
    body = audit.json()
    items = body["items"]
    assert body["total"] >= 2, body
    assert [item["type"] for item in items] == ["guest.policy.updated"] * len(items)
    last_default = next(item for item in reversed(items) if item["target"] == {"kind": "default"})
    assert last_default["who"] == "host"
    assert last_default["action"] == "update_guest_policy"
    assert last_default["at"].endswith("Z")
    assert last_default["after"]["default"]["files.write"] == "allow"
    assert last_default["before"] != last_default["after"]

    last_code = next(
        item for item in reversed(items) if item["target"] == {"kind": "code", "entry_id": entry.id}
    )
    assert last_code["action"] == "update_code_policy"
    assert last_code["before"] == {}
    assert last_code["after"] == {"files.write": "deny"}
    assert entry.id in json.dumps(last_code["target"])
    # The audit never carries a request body or code material (T918: no digest either).
    raw = audit.text
    assert CODE.replace("-", "") not in raw
    assert code_sha256(CODE) not in raw
    assert "code_id" not in raw
    assert "password" not in raw.lower()
