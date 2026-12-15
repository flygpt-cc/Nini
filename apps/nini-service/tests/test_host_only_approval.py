"""T804 — who may approve a guest's `ask` capability (contract §43.5).

The matrix this file pins (the task card's rules, one test each):

①-1  `policy.approval.mode="deny"`      → plain refusal, **no** `permission.requested`
①-2  `mode="ask-host"`                  → one request, `host_only: true`, host-only resolve;
                                          a guest's `POST /api/permissions/{id}` answers
                                          `403 host_only_approval` and the row **stays pending**
①-3  `policy.approval.timeout_s`        → settles as `deny / by=system / reason=timeout`
②    the broadcast                     → marks `host_only` and names the requester, so the
                                          visitor UI can show "waiting for the host"
③    `GET /api/permissions?session=`    → a guest sees **only its own** row; the host sees all
④    audit                             → `permission.resolved.by` + the triggering channel

The three-actor tests run two **sealed** guests (real `RelayClient`, real §17
handshake, two codes → two `code_id`s) against one host, on the shared echo
session — the exact configuration where a leak would matter (T803 makes that
session visible to every visitor).

Time is injected (`HostOnlyApprovals.bind_clock`, the same seam
`MediaTokenStore` uses), so the timeout test never sleeps.
"""

from __future__ import annotations

import asyncio
import json
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from nini_service.approvals import ApprovalPolicy
from nini_service.guest_policy import default_states
from nini_service.pairing_store import code_sha256
from nini_service.rpc import handle_rpc

CODE_A = "AAAAA-BBBBB"
CODE_B = "CCCCC-DDDDD"
CH_A = "ch_a"
CH_B = "ch_b"


# ------------------------------------------------------------------ harness
@asynccontextmanager
async def three_actors(
    workspace: Path,
    tmp_path: Path,
    *,
    mode: str = "ask-host",
    timeout_s: float = 120.0,
) -> Any:
    """Two sealed guests + the host, on one daemon with `sessions.prompt="ask"`."""
    from test_e2e import bridge

    async with bridge(workspace, tmp_path / "home", codes=(CODE_A, CODE_B)) as (b, runtime):
        # `bridge()` pre-writes an allow-all JSON for the *transport* tests; this
        # file measures the policy, so start from the shipped matrix with the one
        # probe bit (`sessions.prompt`) set to `ask`.
        policy = b.app.state.guest_policy
        policy.set_default({**default_states(), "sessions.prompt": "ask"})
        b.app.state.approvals.policy = ApprovalPolicy(mode=mode, timeout_s=timeout_s)

        b.open(CH_A)
        client_a, _ = await b.handshake(CODE_A, CH_A)
        b.open(CH_B)
        client_b, _ = await b.handshake(CODE_B, CH_B)
        echo = await runtime.create_session(agent="echo", title="访客区")
        yield b, runtime, client_a, client_b, echo.id


async def host_rpc(app: Any, method: str, path: str, body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {
        "type": "rpc",
        "id": f"h-{time.monotonic_ns()}",
        "method": method,
        "path": path,
    }
    if body is not None:
        frame["body"] = body
    return await handle_rpc(app, frame)


def pairing_id(app: Any, code: str) -> str | None:
    entry = app.state.relay.pairing.entry_for(code_sha256(code))
    return entry.id if entry is not None else None


async def guest_prompt(b: Any, client: Any, ch: str, session: str) -> dict[str, Any]:
    """`POST /api/sessions/{id}/prompt` over the sealed channel (the refused call)."""
    return await b.rpc(
        client,
        f"p-{time.monotonic_ns()}",
        "POST",
        f"/api/sessions/{session}/prompt",
        {"text": "hi"},
        ch=ch,
    )


async def permission_events(b: Any, since: int = 0) -> list[dict[str, Any]]:
    return [
        event
        for event in await b.app.state.stream.replay(since)
        if str(event.get("type", "")).startswith("permission.")
    ]


async def socket_events(b: Any, client: Any, ch: str) -> list[dict[str, Any]]:
    """Decode every event this guest's socket received (rpc.results are skipped)."""
    out: list[dict[str, Any]] = []
    for payload in b.payloads(ch):
        try:
            frame = client.open_json(payload, aad=ch)
        except Exception:  # noqa: BLE001 - handshake frames are not ours
            continue
        if isinstance(frame, dict) and isinstance(frame.get("type"), str):
            out.append(frame)
    return out


async def wait_socket_events(
    b: Any, client: Any, ch: str, predicate, timeout: float = 3.0
) -> list[dict[str, Any]]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        events = [event for event in await socket_events(b, client, ch) if predicate(event)]
        if events:
            return events
        await asyncio.sleep(0.01)
    raise AssertionError("timed out waiting for the guest's event")


async def queue(b: Any, actor: Any, session: str | None = None) -> list[dict[str, Any]]:
    """`GET /api/permissions[?session=]` **as `actor`** (`None` = host)."""
    path = "/api/permissions" if session is None else f"/api/permissions?session={session}"
    frame: dict[str, Any] = {
        "type": "rpc",
        "id": f"q-{time.monotonic_ns()}",
        "method": "GET",
        "path": path,
    }
    result = await handle_rpc(b.app, frame, actor)
    assert result["status"] == 200, result
    return result["body"]["items"]


# ------------------------------------------------------------------- ①-1 deny
def test_mode_deny_refuses_without_queueing_anything(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with three_actors(workspace, tmp_path, mode="deny") as (b, _rt, client_a, _cb, sid):
            refused = await guest_prompt(b, client_a, CH_A, sid)
            assert refused["status"] == 403, refused
            assert refused["body"]["code"] == "guest_forbidden", refused
            assert refused["body"]["capability"] == "sessions.prompt", refused
            # Pre-T804 semantics, kept as the operator's opt-out.
            assert refused["body"]["reason"] == "deny", refused
            assert "approval_id" not in refused["body"], refused

            assert await permission_events(b) == []
            host_view = await queue(b, None, sid)
            assert host_view == [], host_view

    asyncio.run(scenario())


# --------------------------------------------------------------- ①-2 ask-host
def test_ask_host_queues_once_and_a_guest_cannot_settle_it(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with three_actors(workspace, tmp_path) as (b, _rt, client_a, _cb, sid):
            refused = await guest_prompt(b, client_a, CH_A, sid)
            assert refused["status"] == 403, refused
            assert refused["body"]["reason"] == "ask", refused
            # T1029: an `ask` is not a failure — the refusal tells the visitor
            # the host was asked and to re-run once approved.
            assert "重新执行" in refused["body"]["message"], refused
            assert "re-run" in refused["body"]["message_en"], refused
            approval_id = refused["body"]["approval_id"]
            assert isinstance(approval_id, str) and approval_id, refused

            # ①-2: a guest may not settle a host-only request …
            attempted = await b.rpc(
                client_a,
                "resolve-1",
                "POST",
                f"/api/permissions/{approval_id}",
                {"decision": "allow", "by": "web"},
                ch=CH_A,
            )
            assert attempted["status"] == 403, attempted
            assert attempted["body"]["code"] == "host_only_approval", attempted

            # … and "403 but the row is gone" would be the silent failure this
            # assertion exists to catch: it is still pending.
            actor_a = {"kind": "guest", "code_id": code_sha256(CODE_A), "channel": CH_A}
            own = await queue(b, actor_a, sid)
            assert [item["id"] for item in own] == [approval_id], own
            assert own[0]["status"] == "pending", own

            # A second identical refusal dedupes onto the still-pending row.
            again = await guest_prompt(b, client_a, CH_A, sid)
            assert again["body"].get("approval_id") == approval_id, again
            assert len(await queue(b, None, sid)) == 1

    asyncio.run(scenario())


# ------------------------------------------------- ② + ③ three actors, no leak
def test_two_guests_and_a_host_see_only_what_they_may(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with three_actors(workspace, tmp_path) as (b, _rt, client_a, client_b, sid):
            refused_a = await guest_prompt(b, client_a, CH_A, sid)
            refused_b = await guest_prompt(b, client_b, CH_B, sid)
            id_a = refused_a["body"]["approval_id"]
            id_b = refused_b["body"]["approval_id"]
            assert id_a and id_b and id_a != id_b

            # ③ the host sees both; each guest sees exactly its own.
            host_view = await queue(b, None, sid)
            assert {item["id"] for item in host_view} == {id_a, id_b}, host_view
            actor_a = {"kind": "guest", "code_id": code_sha256(CODE_A), "channel": CH_A}
            actor_b = {"kind": "guest", "code_id": code_sha256(CODE_B), "channel": CH_B}
            view_a = await queue(b, actor_a, sid)
            view_b = await queue(b, actor_b, sid)
            assert [item["id"] for item in view_a] == [id_a], view_a
            assert [item["id"] for item in view_b] == [id_b], view_b
            # Another guest's row is not reachable by naming its id either.
            foreign = await b.rpc(
                client_a,
                "resolve-b",
                "POST",
                f"/api/permissions/{id_b}",
                {"decision": "deny"},
                ch=CH_A,
            )
            assert foreign["status"] == 403, foreign
            assert [item["id"] for item in await queue(b, actor_b, sid)] == [id_b]

            # ② both ends: the event is marked host_only and names the requester;
            # the guest's socket received its own event and not the other's.
            requested = [
                event
                for event in await permission_events(b)
                if event["type"] == "permission.requested"
            ]
            assert len(requested) == 2, requested
            for event in requested:
                assert event["data"]["host_only"] is True, event
                assert event["data"]["request"]["host_only"] is True, event
                assert event["data"]["requested_by"]["channel"] in {CH_A, CH_B}, event
                # The host-rendered line names the guest and the action.
                assert "请求：sessions.prompt" in event["data"]["request"]["title"], event

            got_a = await wait_socket_events(
                b, client_a, CH_A, lambda e: e.get("type") == "permission.requested"
            )
            got_b = await wait_socket_events(
                b, client_b, CH_B, lambda e: e.get("type") == "permission.requested"
            )
            assert [event["data"]["request"]["id"] for event in got_a] == [id_a], got_a
            assert [event["data"]["request"]["id"] for event in got_b] == [id_b], got_b

    asyncio.run(scenario())


# ------------------------------------------------------------- ①-3 timeout
def test_timeout_settles_as_a_system_deny_without_sleeping(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with three_actors(workspace, tmp_path, timeout_s=30.0) as (
            b,
            _rt,
            client_a,
            _cb,
            sid,
        ):
            clock = {"now": 1_000_000.0}
            b.app.state.approvals.bind_clock(lambda: clock["now"])
            refused = await guest_prompt(b, client_a, CH_A, sid)
            approval_id = refused["body"]["approval_id"]
            assert approval_id

            # Not yet: the row is still pending one second before the deadline.
            clock["now"] += 29.0
            assert (await queue(b, None, sid))[0]["status"] == "pending"

            # Past it: the very next read settles it (no timer, no sleep).
            clock["now"] += 2.0
            rows = await queue(b, None, sid)
            assert len(rows) == 1, rows
            assert rows[0]["id"] == approval_id
            assert rows[0]["status"] == "resolved"
            assert rows[0]["decision"] == "deny"
            assert rows[0]["by"] == "system"
            assert rows[0]["reason"] == "timeout"

            resolved = [
                event
                for event in await permission_events(b)
                if event["type"] == "permission.resolved"
            ]
            assert len(resolved) == 1, resolved
            data = resolved[0]["data"]
            assert data["decision"] == "deny"
            assert data["by"] == "system"
            assert data["reason"] == "timeout"
            assert data["channel"] == CH_A

    asyncio.run(scenario())


# ------------------------------------------------- ④ audit + a grant that works
def test_host_approval_is_audited_and_lets_exactly_one_retry_through(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with three_actors(workspace, tmp_path) as (b, _rt, client_a, _cb, sid):
            refused = await guest_prompt(b, client_a, CH_A, sid)
            approval_id = refused["body"]["approval_id"]

            settled = await host_rpc(
                b.app,
                "POST",
                f"/api/permissions/{approval_id}",
                {"decision": "allow", "by": "web"},
            )
            assert settled["status"] == 200, settled
            assert settled["body"]["decision"] == "allow", settled
            assert settled["body"]["status"] == "resolved", settled
            assert settled["body"]["by"] == "web", settled
            assert settled["body"]["source"] == "user", settled
            assert settled["body"]["host_only"] is True, settled

            # ④ the audit names who decided and which channel triggered it.
            audit = b.app.state.guest_audit.recent()
            resolved = [entry for entry in audit if entry["type"] == "permission.resolved"]
            assert resolved, audit
            assert resolved[-1]["decision"] == "allow", resolved[-1]
            assert resolved[-1]["by"] == "web", resolved[-1]
            assert resolved[-1]["channel"] == CH_A, resolved[-1]
            assert resolved[-1]["capability"] == "sessions.prompt", resolved[-1]

            # ② the guest sees its request resolve (and can retry once).
            got = await wait_socket_events(
                b, client_a, CH_A, lambda e: e.get("type") == "permission.resolved"
            )
            payload = got[-1]["data"]
            assert payload["request_id"] == approval_id, payload
            assert payload["decision"] == "allow", payload
            assert payload["by"] == "web", payload
            assert payload["channel"] == CH_A, payload
            assert payload["source"] == "user", payload
            # T1029: "approved — retry" rides the resolution event too.
            assert payload["retry"] is True, payload
            assert "可重试" in payload["message"], payload
            assert "retry" in payload["message_en"], payload

            retried = await guest_prompt(b, client_a, CH_A, sid)
            assert retried["status"] == 200, retried

            # The grant was one-shot: the next prompt asks again.
            exceeded = await guest_prompt(b, client_a, CH_A, sid)
            assert exceeded["status"] == 403, exceeded
            assert exceeded["body"]["reason"] == "ask", exceeded

    asyncio.run(scenario())


# ---------------------------------------------------- policy.approval surface
def test_policy_api_exposes_and_updates_the_approval_mode(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with three_actors(workspace, tmp_path) as (b, _rt, client_a, _cb, sid):
            current = await host_rpc(b.app, "GET", "/api/policy/guest")
            assert current["status"] == 200, current
            assert current["body"]["approval"] == {"mode": "ask-host", "timeout_s": 120.0}

            denied = await host_rpc(
                b.app, "PUT", "/api/policy/guest", {"approval": {"mode": "deny"}}
            )
            assert denied["status"] == 200, denied
            assert denied["body"]["approval"]["mode"] == "deny"

            refused = await guest_prompt(b, client_a, CH_A, sid)
            assert refused["body"]["reason"] == "deny", refused
            assert await permission_events(b) == []

            bad = await host_rpc(b.app, "PUT", "/api/policy/guest", {"approval": {"mode": "yolo"}})
            assert bad["status"] == 422, bad
            assert bad["body"]["code"] == "invalid_policy", bad

    asyncio.run(scenario())


def test_event_payload_is_json_serialisable(workspace: Path, tmp_path: Path) -> None:
    """The report quotes this: the event a guest's UI renders must be plain JSON."""

    async def scenario() -> None:
        async with three_actors(workspace, tmp_path) as (b, _rt, client_a, _cb, sid):
            refused = await guest_prompt(b, client_a, CH_A, sid)
            assert refused["status"] == 403
            requested = [
                event
                for event in await permission_events(b)
                if event["type"] == "permission.requested"
            ]
            payload = requested[0]["data"]
            encoded = json.dumps(payload, ensure_ascii=False)
            assert "host_only" in encoded
            # Rule ③'s negative: no digest, no other guest's identity.
            assert code_sha256(CODE_A) not in encoded
            assert code_sha256(CODE_B) not in encoded

    asyncio.run(scenario())


def test_t1123_unknown_request_id_for_a_guest_is_403_not_404(
    workspace: Path, tmp_path: Path
) -> None:
    """T1123: fail-closed, no existence leak — and the reason names the branch.

    A guest asking to settle an id the daemon knows nothing about gets
    `403 host_only_approval` (not 404), with `reason: host_only_unattributed` so
    a log/UI can tell "no ledger row yet" apart from "that was your own turn".
    """
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.runtime_stub import MemoryRuntime

    code = "ABCDE-FGHJK"
    app = create_app(
        settings=Settings(
            home=tmp_path / "home", workspace=workspace, watch_files=False, e2e="required"
        ),
        runtime=MemoryRuntime(workspace=workspace),
    )
    app.state.guest_policy.set_default({**default_states(), "permissions.approve": "allow"})
    guest = {"kind": "guest", "code_id": code_sha256(code), "channel": "ch_t1123"}

    async def scenario() -> None:
        frame = {
            "type": "rpc",
            "id": "t1123",
            "method": "POST",
            "path": "/api/permissions/perm_does_not_exist",
            "body": {"decision": "allow", "by": "web"},
        }
        result = await handle_rpc(app, frame, guest)
        assert result["status"] == 403, result
        body = result["body"]
        assert body["code"] == "host_only_approval", body
        assert body["reason"] == "host_only_unattributed", body

    asyncio.run(scenario())
