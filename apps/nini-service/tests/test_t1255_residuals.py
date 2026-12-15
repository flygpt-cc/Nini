"""T1255 — Service guest-permission and approval residuals.

Covers the service-side items that could not be landed by the tasks that found
them (T1249, T1253, T1262) plus the service halves of T929/T1029/T1030/T1131/
T1136/T1143/T1144:

* **T966/T936** `POST /api/permissions/{id}` echoes the scope core actually
  stored and the downgrade fields, not the caller's requested scope;
* **T1121** a permission row without `attributed` is fail-closed;
* **T1137** `may_answer_question` is a set test over `authors` (multi-steer);
* **T1227/T1253** guest refusal bodies carry an English sentence beside the
  Chinese one;
* **T1032/T1033** `SessionScope` asks both store and live/overlay rows and logs
  a structured `scope.stored_row_probe_failed` event;
* **T1144** guest-bound approval events are redacted by the service (and a 403
  `capability` never quotes a host path);
* **T1030** the host-only queue's `resolved_at` is the settle moment while
  `expires_at` stays the deadline (injected clock, no sleeping);
* **T929** `GET /api/permissions` returns the runtime ledger's **pending** rows
  (settled rows disappear) so a resync can replace the local pending list;
* **T1029** an ask refusal says the approval unlocks the next retry.
"""

from __future__ import annotations

import asyncio
import json
import logging
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from nini_service import approvals as approvals_mod
from nini_service import rpc as rpc_mod
from nini_service.approvals import ApprovalPolicy, HostOnlyApprovals, may_answer_question
from nini_service.redaction import sanitize_permission_event, sanitize_text
from nini_service.scope import SessionScope


# ------------------------------------------------------------------ T966/T936
def test_resolve_permission_echoes_core_downgrade_fields(client, app) -> None:
    runtime = app.state.runtime
    seen: dict[str, Any] = {}

    async def fake_resolve(request_id, decision, by="cli", scope="once", tool=None, source=None):
        seen["scope"] = scope
        return {
            "id": request_id,
            "session": "ses_1",
            "tool": "write",
            "status": "resolved",
            "decision": decision,
            "by": by,
            "resolved_by_source": source,
            "scope": "once",
            "downgraded_from": scope,
            "downgrade_reason": "no_live_waiter",
            "downgrade_message": "no live waiter; applies once",
        }

    runtime.resolve_permission = fake_resolve
    response = client.post(
        "/api/permissions/perm_downgrade",
        json={"decision": "allow", "scope": "session", "by": "web"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert seen["scope"] == "session"
    assert body["scope"] == "once"
    assert body["downgraded_from"] == "session"
    assert body["downgrade_reason"] == "no_live_waiter"
    assert body["downgrade_message"] == "no live waiter; applies once"


def test_resolve_permission_echoes_the_scope_core_actually_stored(client, app) -> None:
    runtime = app.state.runtime

    async def fake_resolve(request_id, decision, by="cli", scope="once", tool=None, source=None):
        return {
            "id": request_id,
            "tool": "write",
            "status": "resolved",
            "decision": decision,
            "by": by,
            "resolved_by_source": source,
            "scope": "turn",
        }

    runtime.resolve_permission = fake_resolve
    response = client.post(
        "/api/permissions/perm_stored",
        json={"decision": "allow", "scope": "turn", "by": "cli"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["scope"] == "turn"
    assert "downgraded_from" not in body


def test_deny_never_echoes_a_scope_or_downgrade(client, app) -> None:
    runtime = app.state.runtime

    async def fake_resolve(request_id, decision, by="cli", scope="once", tool=None, source=None):
        return {
            "id": request_id,
            "tool": "write",
            "status": "resolved",
            "decision": decision,
            "by": by,
            "resolved_by_source": source,
        }

    runtime.resolve_permission = fake_resolve
    response = client.post(
        "/api/permissions/perm_deny",
        json={"decision": "deny", "scope": "session", "by": "web"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["scope"] == "once"
    assert "downgraded_from" not in body


# ------------------------------------------------------------------- T1121
def test_permission_row_without_attributed_is_fail_closed() -> None:
    async def scenario() -> None:
        class Runtime:
            async def permission_row(self, request_id: str) -> dict[str, Any]:
                return {"id": request_id, "tool": "bash", "author": {"kind": "unknown"}}

        class State:
            runtime = Runtime()

        initiated = await approvals_mod.host_only_for_request(State(), "perm_x")
        assert initiated == ("bash", {})

    asyncio.run(scenario())


def test_permission_row_does_not_normalise_missing_attributed_from_a_store_runtime() -> None:
    """T1121 core now marks its own rows; the service must not guess by `.store`."""

    async def scenario() -> None:
        class Runtime:
            store = object()

            async def permission_row(self, request_id: str) -> dict[str, Any]:
                return {"id": request_id, "tool": "bash", "author": {"kind": "unknown"}}

        class State:
            runtime = Runtime()

        initiated = await approvals_mod.host_only_for_request(State(), "perm_x")
        assert initiated == ("bash", {})

    asyncio.run(scenario())


# ------------------------------------------------------------------- T1137
def test_may_answer_question_accepts_every_steering_visitor() -> None:
    actor = {"kind": "guest", "code_id": "code-a"}
    row = {
        "author": {
            "kind": "guest",
            "id": "B",
            "label": "B",
            "authors": [
                {"kind": "guest", "id": "A", "label": "A"},
                {"kind": "guest", "id": "B", "label": "B"},
            ],
        }
    }
    assert may_answer_question(row, actor, identity="A") is True
    assert may_answer_question(row, actor, identity="B") is True
    assert may_answer_question(row, actor, identity="C") is False
    assert may_answer_question(row, None, identity=None) is True
    assert may_answer_question({"author": {"kind": "host"}}, actor, identity="A") is False


# ------------------------------------------------------------ T1227/T1253
def test_guest_refusal_carries_both_chinese_and_english_copy() -> None:
    assert "files.write" in rpc_mod.GUEST_REFUSAL_MESSAGES
    assert "files.write" in rpc_mod.GUEST_REFUSAL_MESSAGES_EN
    assert set(rpc_mod.GUEST_REFUSAL_MESSAGES) == set(rpc_mod.GUEST_REFUSAL_MESSAGES_EN)
    body = rpc_mod._forbidden("r1", "files.write", "deny", code="guest_forbidden")["body"]
    assert body["message"].startswith("访客只读")
    assert "read-only" in body["message_en"].lower()


def test_ask_refusal_says_the_approval_unlocks_the_next_attempt() -> None:
    body = rpc_mod._forbidden("r2", "sessions.prompt", "ask", approval_id="apv_1")["body"]
    assert body["reason"] == "ask"
    assert "重新执行" in body["message"]
    assert "re-run" in body["message_en"]


# --------------------------------------------------------------- T1032/T1033
class _FakeStore:
    def __init__(self, stored: Any, *, fail: bool = False) -> None:
        self._stored = stored
        self._fail = fail

    async def get_session(self, session_id: str) -> Any:
        if self._fail:
            raise RuntimeError("store closed mid-request")
        if self._stored is None:
            raise KeyError(session_id)
        return self._stored


class _ScopeRuntime:
    """Fake runtime with a store *and* a live/overlay row (T1032)."""

    def __init__(self, stored: Any, live: Any, *, fail_store: bool = False) -> None:
        self.store = _FakeStore(stored, fail=fail_store)
        self._live = live

    async def get_session(self, session_id: str) -> Any:
        if self._live is None:
            raise KeyError(session_id)
        return self._live


def test_scope_asks_the_live_overlay_even_when_a_store_answers() -> None:
    """T1032: store says "not visible" but the overlay names this guest."""

    async def scenario() -> None:
        stored = {"id": "ses_x", "project_id": "work"}
        live = {"id": "ses_x", "project_id": None, "owner_code_id": "code-1"}
        runtime = _ScopeRuntime(stored, live)
        state = SimpleNamespace(runtime=runtime, relay=None)
        scope = SessionScope(state, {"kind": "guest", "code_id": "code-1"})
        assert await scope.may_see("ses_x") is True

        # Store says echo → visible too (first source still wins without a second).
        echo_store = _ScopeRuntime({"id": "ses_x", "project_id": "echo"}, None)
        scope_echo = SessionScope(
            SimpleNamespace(runtime=echo_store, relay=None),
            {"kind": "guest", "code_id": "code-9"},
        )
        assert await scope_echo.may_see("ses_x") is True

    asyncio.run(scenario())


def test_stored_row_probe_failure_emits_structured_event(
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def scenario() -> None:
        runtime = _ScopeRuntime(None, None, fail_store=True)
        state = SimpleNamespace(runtime=runtime, relay=None)
        scope = SessionScope(state, {"kind": "guest", "code_id": "code-1"})
        with caplog.at_level(logging.WARNING, logger="nini_service.scope"):
            assert await scope.may_see("ses_x") is False
        events = [
            record
            for record in caplog.records
            if getattr(record, "event", None) == "scope.stored_row_probe_failed"
        ]
        assert len(events) == 1, caplog.records
        assert events[0].session_id == "ses_x"
        assert events[0].code_id == "code-1"

    asyncio.run(scenario())


# ------------------------------------------------------------------- T1144
def test_service_sanitizes_guest_permission_payload_but_keeps_host_copy() -> None:
    workspace = "/Users/jerry/project"
    event_data = {
        "request": {
            "id": "perm_1",
            "tool": "write",
            "title": f"Write {workspace}/src/secret.py",
            "payload": {
                "path": f"{workspace}/src/secret.py",
                "content": "TOP_SECRET_CODE",
                "command": "cat /etc/passwd",
                "rawInput": {"x": 1},
            },
        }
    }
    public = sanitize_permission_event(event_data, workspace)
    blob = json.dumps(public, ensure_ascii=False)
    assert "/Users/" not in blob, blob
    assert "TOP_SECRET" not in blob, blob
    assert "/etc/passwd" not in blob, blob
    assert public["request"]["payload"]["path"] == "src/secret.py"
    # The caller's original (what the host sees from the bus) is untouched.
    assert event_data["request"]["payload"]["content"] == "TOP_SECRET_CODE"


def test_403_capability_never_quotes_a_host_path() -> None:
    assert sanitize_text("/Users/jerry/secret/notes.py") == "notes.py"
    body = rpc_mod._forbidden(
        "r3", "/Users/jerry/secret/notes.py", "host_only", code="host_only_approval"
    )["body"]
    assert body["capability"] == "notes.py"
    assert "/Users/" not in json.dumps(body)


# ------------------------------------------------------------------- T1030
def test_host_only_timeout_resolved_at_is_the_settle_moment() -> None:
    async def scenario() -> None:
        approvals = HostOnlyApprovals(ApprovalPolicy(mode="ask-host", timeout_s=10.0))
        clock = {"now": 1_000.0}
        approvals.bind_clock(lambda: clock["now"])
        state = SimpleNamespace(relay=None)
        actor = {"kind": "guest", "code_id": "code-1", "channel": "ch"}
        request = await approvals.create(state, actor, "sessions.prompt", session="ses_1")
        assert request is not None
        assert request.expires_at == 1_010.0
        assert request.resolved_at is None

        # Nobody reads for 13 s: the lazy sweep settles 3 s after the deadline.
        clock["now"] = 1_013.0
        expired = await approvals.expire_due()
        assert [item.id for item in expired] == [request.id]
        assert request.expires_at == 1_010.0
        assert request.resolved_at == 1_013.0
        view = request.view()
        assert view["expires_at"] != view["resolved_at"]

    asyncio.run(scenario())


# -------------------------------------------------------------------- T929
def test_get_permissions_lists_pending_runtime_rows_only(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "pending"})).json()
            runtime = live.app.state.runtime
            first = await runtime.create_permission(session["id"], "write")
            second = await runtime.create_permission(session["id"], "bash")
            settled = await runtime.create_permission(session["id"], "edit")
            await runtime.resolve_permission(settled.id, "deny", by="web")

            listing = (await api.get("/api/permissions", params={"session": session["id"]})).json()
            ids = [item["id"] for item in listing["items"]]
            assert ids == [first.id, second.id], (ids, listing)
            assert listing["total"] == 2
            for item in listing["items"]:
                assert item["status"] == "pending"
                assert item["host_only"] is False
                assert {"id", "session", "tool", "title", "payload", "expires_at"} <= set(item)

            # T929 resync contract: the client replaces its pending set with the
            # GET answer instead of appending a replayed old card.
            local_pending = {first.id, second.id, settled.id}
            replayed_old_card = {
                "type": "permission.requested",
                "data": {"request": {"id": settled.id}},
            }
            assert replayed_old_card["data"]["request"]["id"] in local_pending
            local_pending = set(ids)
            assert local_pending == {first.id, second.id}

    asyncio.run(scenario())


def test_get_permissions_hides_another_guests_pending_row(live) -> None:
    from nini_service.rpc import handle_rpc

    async def scenario() -> None:
        session_resp = await handle_rpc(
            live.app,
            {
                "type": "rpc",
                "id": "h1",
                "method": "POST",
                "path": "/api/sessions",
                "body": {"title": "host"},
            },
        )
        session_id = session_resp["body"]["id"]
        runtime = live.app.state.runtime
        created = await runtime.create_permission(session_id, "write")
        guest = {"kind": "guest", "code_id": "code-x", "channel": "ch"}
        result = await handle_rpc(
            live.app,
            {
                "type": "rpc",
                "id": "g1",
                "method": "GET",
                "path": f"/api/permissions?session={session_id}",
            },
            guest,
        )
        assert result["status"] == 200, result
        assert created.id not in [item["id"] for item in result["body"]["items"]]

    asyncio.run(scenario())
