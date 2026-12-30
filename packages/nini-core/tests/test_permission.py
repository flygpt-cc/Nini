"""Permission policy: auto-allow, approval handshake, timeout deny, concurrency."""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import wait_until
from nini_core.permission import (
    UNATTENDED_REASON,
    PermissionManager,
    normalize_decision,
    normalize_scope,
)
from nini_protocol import PermissionResolvedData

pytestmark = pytest.mark.asyncio

AUTHOR = {"kind": "host"}


async def test_auto_allowed_tools_never_publish_or_wait():
    published = []

    async def publish(event_type, session, data):
        published.append((event_type, data))
        return 0

    manager = PermissionManager(publish=publish)
    for tool in ("read", "grep", "glob", "task"):
        outcome = await manager.request(session="ses_1", tool=tool, title=tool, author=AUTHOR)
        assert outcome.allowed and outcome.auto
        assert outcome.request_id is None
    assert published == []
    assert manager.needs_approval("write")
    assert manager.needs_approval("edit")
    assert manager.needs_approval("bash")


async def test_auto_allowed_task_does_not_widen_the_child():
    """`task` delegates; the child's own write/bash must still ask.

    Auto-allowing `task` is not a privilege grant — the child runs under this
    same manager, so widening the parent's list must not widen the child's.
    """
    published = []

    async def publish(event_type, session, data):
        published.append((event_type, data))
        return 0

    manager = PermissionManager(publish=publish)
    delegated = await manager.request(
        session="ses_parent", tool="task", title="task", author=AUTHOR
    )
    assert delegated.allowed and delegated.auto
    assert published == []

    for tool in ("write", "edit", "bash"):
        assert manager.needs_approval(tool)


async def test_approval_flow_publishes_request_and_resolution():
    published = []

    async def publish(event_type, session, data):
        published.append((event_type, data))
        return 0

    manager = PermissionManager(publish=publish)
    task = asyncio.create_task(
        manager.request(
            session="ses_1",
            tool="write",
            title="write: a.txt",
            payload={"path": "a.txt"},
            message_id="msg_1",
            author=AUTHOR,
        )
    )
    await wait_until(lambda: manager.pending_count == 1)
    request_id = manager.pending_ids[0]
    # T927: `resolve` returns the outcome it woke (None = nothing was woken),
    # so the caller can echo the scope that was actually stored.
    assert await manager.resolve(request_id, "allow", by="web") is not None
    outcome = await asyncio.wait_for(task, timeout=10.0)

    assert outcome.allowed and outcome.by == "web" and outcome.request_id == request_id
    assert [event for event, _ in published] == ["permission.requested", "permission.resolved"]
    request_payload = published[0][1]["request"]
    assert request_payload["tool"] == "write"
    assert request_payload["payload"] == {"path": "a.txt"}
    assert published[1][1]["decision"] == "allow"
    assert published[1][1]["by"] == "web"
    assert manager.pending_count == 0


async def test_timeout_denies_by_default():
    manager = PermissionManager(timeout=0.05)
    outcome = await manager.request(session="ses_1", tool="bash", title="bash: ls", author=AUTHOR)
    assert outcome.allowed is False
    assert outcome.decision == "deny"
    assert outcome.timed_out is True
    # Contract §21: nobody approved it, so it is not attributed to a client.
    assert outcome.by == "system"
    assert outcome.reason == "timeout"
    assert manager.pending_count == 0


async def test_timeout_wire_payload_is_system_and_reason(monkeypatch):
    """The event actually published on the bus must parse as the §21 shape."""
    published = []
    persisted = []

    async def publish(event_type, session, data):
        published.append((event_type, data))
        return 0

    async def persist(request_id, decision, by):
        persisted.append((request_id, decision, by))

    manager = PermissionManager(publish=publish, persist_resolved=persist, timeout=0.05)
    outcome = await manager.request(
        session="ses_1", tool="write", title="write: a.txt", author=AUTHOR
    )

    assert [event for event, _ in published] == ["permission.requested", "permission.resolved"]
    wire = published[1][1]
    assert wire == {
        "request_id": outcome.request_id,
        "decision": "deny",
        "by": "system",
        "reason": "timeout",
    }
    assert persisted == [(outcome.request_id, "deny", "system")]

    # and it survives the protocol model unchanged (the UI reads by+reason)
    parsed = PermissionResolvedData.model_validate(wire)
    assert (parsed.decision, parsed.by, parsed.reason) == ("deny", "system", "timeout")

    # an explicit decision stays a client decision: no reason, no system
    manager2 = PermissionManager(publish=publish, timeout=5.0)
    task = asyncio.create_task(
        manager2.request(session="ses_1", tool="write", title="w", author=AUTHOR)
    )
    await wait_until(lambda: manager2.pending_count == 1)
    await manager2.resolve(manager2.pending_ids[0], "allow", by="cli")
    await asyncio.wait_for(task, timeout=10.0)
    assert published[-1][1]["by"] == "cli"
    assert "reason" not in published[-1][1]


async def test_resolve_rejects_system_as_decider():
    """`system` is internal-only: a client must not be able to claim it (§21)."""
    manager = PermissionManager(timeout=0.05)
    task = asyncio.create_task(
        manager.request(session="ses_1", tool="write", title="w", author=AUTHOR)
    )
    await wait_until(lambda: manager.pending_count == 1)
    assert await manager.resolve(manager.pending_ids[0], "allow", by="system") is None
    outcome = await asyncio.wait_for(task, timeout=10.0)
    assert outcome.by == "system" and outcome.timed_out is True


async def test_concurrent_requests_are_independent():
    manager = PermissionManager(timeout=1.0)
    first = asyncio.create_task(
        manager.request(session="ses_1", tool="write", title="one", author=AUTHOR)
    )
    second = asyncio.create_task(
        manager.request(session="ses_1", tool="edit", title="two", author=AUTHOR)
    )
    await wait_until(lambda: manager.pending_count == 2)
    allow_id, deny_id = manager.pending_ids
    assert await manager.resolve(allow_id, "allow")
    assert await manager.resolve(deny_id, "deny")
    outcome_a, outcome_b = await asyncio.gather(first, second)
    decisions = {outcome.request_id: outcome.decision for outcome in (outcome_a, outcome_b)}
    assert decisions == {allow_id: "allow", deny_id: "deny"}
    assert manager.pending_count == 0


async def test_resolve_unknown_request_and_invalid_decision():
    manager = PermissionManager()
    assert await manager.resolve("perm_missing", "allow") is None
    with pytest.raises(ValueError):
        normalize_decision("maybe")
    assert await manager.resolve("perm_missing", "maybe") is None
    assert normalize_decision("ALLOW") == "allow"
    assert normalize_decision("deny") == "deny"


async def test_cancelled_waiter_is_cleaned_up():
    manager = PermissionManager(timeout=5.0)
    task = asyncio.create_task(
        manager.request(session="ses_1", tool="write", title="write", author=AUTHOR)
    )
    await wait_until(lambda: manager.pending_count == 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert manager.pending_count == 0


# ---------------------------------------------------------------------------
# Contract §23: approval scopes (batch approval)
# ---------------------------------------------------------------------------


def _manager(**kwargs):
    """Manager with a capture bus, so tests can assert the exact event stream."""
    published = []

    async def publish(event_type, session, data):
        published.append((event_type, data))
        return 0

    kwargs.setdefault("timeout", 5.0)
    return PermissionManager(publish=publish, **kwargs), published


def _types(published):
    return [event_type for event_type, _ in published]


async def _pending(manager, **kwargs):
    """Start a request that needs approval; returns (task, request_id)."""
    kwargs.setdefault("author", AUTHOR)
    task = asyncio.create_task(manager.request(**kwargs))
    await wait_until(lambda: manager.pending_count == 1)
    return task, manager.pending_ids[0]


async def test_session_scope_answers_later_requests_without_a_dialog():
    manager, published = _manager()
    task, request_id = await _pending(manager, session="ses_1", tool="write", title="w")
    assert await manager.resolve(request_id, "allow", by="cli", scope="session") is not None
    first = await asyncio.wait_for(task, timeout=10.0)
    assert first.allowed and first.scope == "session"

    # Second call for the same tool: no `permission.requested`, just a policy allow.
    second = await manager.request(session="ses_1", tool="write", title="w", author=AUTHOR)
    assert second.allowed and second.auto and second.by == "policy"
    assert second.scope == "session" and second.tool == "write"
    assert _types(published) == [
        "permission.requested",
        "permission.resolved",
        "permission.resolved",
    ]
    policy_event = published[-1][1]
    assert policy_event["by"] == "policy"
    assert policy_event["scope"] == "session"
    assert policy_event["tool"] == "write"
    assert manager.pending_count == 0

    # The wire payload is the §23 shape the UIs render.
    parsed = PermissionResolvedData.model_validate(published[1][1])
    assert (parsed.by, parsed.effective_scope, parsed.tool) == ("cli", "session", "write")


async def test_turn_scope_covers_the_named_tool_only():
    manager, published = _manager()
    task, request_id = await _pending(
        manager, session="ses_1", tool="write", title="w", turn="turn_1"
    )
    await manager.resolve(request_id, "allow", by="cli", scope="turn")
    await asyncio.wait_for(task, timeout=10.0)
    assert manager.turn_scopes("ses_1", "turn_1") == {"write"}

    allowed = await manager.request(
        session="ses_1", tool="write", title="w", turn="turn_1", author=AUTHOR
    )
    assert allowed.allowed and allowed.by == "policy" and allowed.scope == "turn"

    # A different tool still asks.
    assert manager.match_scope("ses_1", "bash", "turn_1") is None
    # …and so does the same tool for another session/turn.
    assert manager.match_scope("ses_2", "write", "turn_1") is None
    assert manager.match_scope("ses_1", "write", "turn_2") is None


async def test_turn_scope_star_allows_every_tool_of_the_turn():
    manager, _ = _manager()
    task, request_id = await _pending(
        manager, session="ses_1", tool="write", title="w", turn="turn_1"
    )
    await manager.resolve(request_id, "allow", by="web", scope="turn", tool="*")
    outcome = await asyncio.wait_for(task, timeout=10.0)
    assert outcome.allowed and outcome.scope == "turn"
    assert manager.turn_scopes("ses_1", "turn_1") == {"*"}

    for tool in ("write", "bash", "edit"):
        auto = await manager.request(
            session="ses_1", tool=tool, title=tool, turn="turn_1", author=AUTHOR
        )
        assert auto.allowed and auto.by == "policy" and auto.scope == "turn"
    # Another turn starts clean.
    assert manager.match_scope("ses_1", "write", "turn_2") is None


async def test_turn_scope_is_dropped_when_the_turn_ends():
    manager, published = _manager()
    task, request_id = await _pending(
        manager, session="ses_1", tool="write", title="w", turn="turn_1"
    )
    await manager.resolve(request_id, "allow", by="cli", scope="turn")
    await asyncio.wait_for(task, timeout=10.0)

    manager.end_turn("ses_1", "turn_1")
    assert manager.turn_scopes("ses_1", "turn_1") == set()
    before = len(published)
    again, second_id = await _pending(
        manager, session="ses_1", tool="write", title="w", turn="turn_1"
    )
    assert _types(published[before:]) == ["permission.requested"]
    await manager.resolve(second_id, "deny")
    await asyncio.wait_for(again, timeout=10.0)


async def test_session_scope_is_dropped_when_the_session_is_deleted():
    manager, _ = _manager()
    task, request_id = await _pending(manager, session="ses_1", tool="bash", title="b")
    await manager.resolve(request_id, "allow", by="cli", scope="session")
    await asyncio.wait_for(task, timeout=10.0)
    assert manager.session_scopes("ses_1") == {"bash"}

    manager.clear_session("ses_1")
    assert manager.session_scopes("ses_1") == set()
    task2, request_id2 = await _pending(manager, session="ses_1", tool="bash", title="b")
    await manager.resolve(request_id2, "deny")
    await asyncio.wait_for(task2, timeout=10.0)


async def test_deny_never_becomes_a_standing_grant():
    manager, published = _manager()
    task, request_id = await _pending(manager, session="ses_1", tool="write", title="w")
    await manager.resolve(request_id, "deny", by="cli", scope="session")
    outcome = await asyncio.wait_for(task, timeout=10.0)
    assert outcome.decision == "deny"
    assert manager.session_scopes("ses_1") == set()
    assert manager.match_scope("ses_1", "write") is None
    # The refusal is not echoed as a scope the UI could show as "allowed".
    assert published[-1][1] == {"request_id": request_id, "decision": "deny", "by": "cli"}


async def test_config_auto_allow_wins_over_the_scope_table():
    manager, published = _manager()
    manager.grant(session="ses_1", tool="read", scope="session")
    outcome = await manager.request(session="ses_1", tool="read", title="read", author=AUTHOR)
    assert outcome.allowed and outcome.auto and outcome.request_id is None
    assert outcome.by == "policy"
    # The config layer answers first: no policy event either.
    assert published == []


async def test_once_scope_is_not_persisted():
    manager, _ = _manager()
    task, request_id = await _pending(manager, session="ses_1", tool="write", title="w")
    await manager.resolve(request_id, "allow", by="cli")  # scope defaults to once
    outcome = await asyncio.wait_for(task, timeout=10.0)
    assert outcome.scope == "once"
    assert manager.session_scopes("ses_1") == set()
    assert manager.match_scope("ses_1", "write") is None

    again, second_id = await _pending(manager, session="ses_1", tool="write", title="w")
    await manager.resolve(second_id, "deny")
    await asyncio.wait_for(again, timeout=10.0)


async def test_session_wildcard_via_resolve_tool_star():
    manager, _ = _manager()
    task, request_id = await _pending(manager, session="ses_1", tool="write", title="w")
    await manager.resolve(request_id, "allow", by="cli", scope="session", tool="*")
    await asyncio.wait_for(task, timeout=10.0)
    assert manager.session_scopes("ses_1") == {"*"}
    for tool in ("write", "edit", "bash"):
        auto = await manager.request(session="ses_1", tool=tool, title=tool, author=AUTHOR)
        assert auto.allowed and auto.by == "policy" and auto.scope == "session"


async def test_turn_scope_without_an_active_turn_degrades_to_once():
    manager, published = _manager()
    task, request_id = await _pending(manager, session="ses_1", tool="write", title="w")
    # No `turn=` on the request (e.g. a caller that predates §23).
    assert await manager.resolve(request_id, "allow", by="cli", scope="turn") is not None
    outcome = await asyncio.wait_for(task, timeout=10.0)
    assert outcome.allowed
    assert outcome.scope == "once"  # not stored, so not advertised
    assert published[-1][1]["scope"] == "once"
    assert manager.match_scope("ses_1", "write") is None


async def test_resolve_ignores_a_tool_that_is_not_the_requested_one():
    manager, _ = _manager()
    task, request_id = await _pending(manager, session="ses_1", tool="write", title="w")
    await manager.resolve(request_id, "allow", by="cli", scope="session", tool="bash")
    await asyncio.wait_for(task, timeout=10.0)
    # Approving `write` must never whitelist `bash`…
    assert manager.session_scopes("ses_1") == {"write"}
    assert manager.match_scope("ses_1", "bash") is None


async def test_invalid_scope_is_rejected_by_normalize_and_ignored_by_resolve():
    with pytest.raises(ValueError):
        normalize_scope("forever")
    assert normalize_scope(None) == "once"
    assert normalize_scope("TURN") == "turn"

    manager, _ = _manager()
    task, request_id = await _pending(manager, session="ses_1", tool="write", title="w")
    assert await manager.resolve(request_id, "allow", by="cli", scope="forever") is not None
    outcome = await asyncio.wait_for(task, timeout=10.0)
    assert outcome.allowed and outcome.scope == "once"
    assert manager.match_scope("ses_1", "write") is None


async def test_concurrent_requests_apply_their_own_scope():
    manager, _ = _manager(timeout=2.0)
    write = asyncio.create_task(
        manager.request(session="ses_1", tool="write", title="one", turn="turn_1", author=AUTHOR)
    )
    edit = asyncio.create_task(
        manager.request(session="ses_1", tool="edit", title="two", turn="turn_1", author=AUTHOR)
    )
    await wait_until(lambda: manager.pending_count == 2)
    by_tool = {manager.pending_tool(rid): rid for rid in manager.pending_ids}
    write_id, edit_id = by_tool["write"], by_tool["edit"]
    await manager.resolve(write_id, "allow", by="cli", scope="session")
    await manager.resolve(edit_id, "deny", by="cli", scope="session")
    await asyncio.gather(write, edit)
    assert manager.session_scopes("ses_1") == {"write"}
    assert manager.turn_scopes("ses_1", "turn_1") == set()
    assert manager.match_scope("ses_1", "write") == "session"
    assert manager.match_scope("ses_1", "edit") is None


async def test_policy_allow_is_not_attributed_to_a_client():
    manager, published = _manager()
    manager.grant(session="ses_1", tool="write", scope="session")
    await manager.request(session="ses_1", tool="write", title="w", author=AUTHOR)
    event = published[-1][1]
    assert event["by"] == "policy"
    assert "reason" not in event
    parsed = PermissionResolvedData.model_validate(event)
    assert parsed.by == "policy" and parsed.effective_scope == "session"


# ---------------------------------------------------------------------------
# Subagents: a session grant reaches the delegated child
# ---------------------------------------------------------------------------


async def test_a_child_inherits_the_parents_session_grant_without_a_dialog():
    """A delegated child has no client, so it can never answer a dialog.

    Before inheritance every subagent write/edit/bash was denied outright
    (``unattended``) even when the user had already allowed that tool for the
    parent session — which is why delegation only worked for read-only work.
    """
    manager, published = _manager()
    manager.grant(session="ses_parent", tool="write", scope="session")
    manager.register_child("ses_parent", "ses_child")
    manager.mark_unattended("ses_child")

    outcome = await manager.request(
        session="ses_child", tool="write", title="write: a.txt", author=AUTHOR
    )

    assert outcome.allowed is True
    assert outcome.by == "policy" and outcome.scope == "session"
    assert outcome.reason is None
    assert manager.pending_count == 0
    assert _types(published) == ["permission.resolved"]
    assert published[-1][1]["by"] == "policy"
    # Inheritance is a lookup, not a new grant on the child.
    assert manager.session_scopes("ses_child") == set()


async def test_inherited_grant_reaches_grandchildren_and_no_further():
    """The walk is over lineage, so a child of a child inherits too — and a
    sibling session that merely shares a name prefix does not."""
    manager, _ = _manager()
    manager.grant(session="ses_root", tool="bash", scope="session")
    manager.register_child("ses_root", "ses_child")
    manager.register_child("ses_child", "ses_grandchild")

    assert manager.match_scope("ses_grandchild", "bash") == "session"
    # Unrelated sessions are untouched.
    assert manager.match_scope("ses_other", "bash") is None
    assert manager.match_scope("ses_root_2", "bash") is None
    # And only the granted tool travels.
    assert manager.match_scope("ses_child", "write") is None


async def test_inherited_wildcard_session_grant_covers_every_tool():
    manager, _ = _manager()
    manager.grant(session="ses_parent", tool="*", scope="session")
    manager.register_child("ses_parent", "ses_child")
    for tool in ("write", "edit", "bash"):
        assert manager.match_scope("ses_child", tool) == "session"
        # A turn-scoped lookup on the child still finds it (scope table order
        # is turn → own session → ancestors).
        assert manager.match_scope("ses_child", tool, "turn_9") == "session"


async def test_a_turn_grant_of_the_parent_does_not_reach_the_child():
    """A ``turn`` grant names the parent's turn id, which the child's turns
    never match; it must not be widened into a session grant by inheritance."""
    manager, _ = _manager()
    manager.grant(session="ses_parent", tool="write", scope="turn", turn="turn_1")
    manager.register_child("ses_parent", "ses_child")
    manager.mark_unattended("ses_child")

    assert manager.inherited_scope("ses_child", "write") is None
    outcome = await manager.request(
        session="ses_child", tool="write", title="write: a.txt", author=AUTHOR
    )
    assert outcome.allowed is False
    assert outcome.by == "system" and outcome.reason == UNATTENDED_REASON
    assert manager.pending_count == 0


async def test_a_child_without_any_parent_grant_is_still_denied_as_unattended():
    manager, _ = _manager()
    manager.register_child("ses_parent", "ses_child")
    manager.mark_unattended("ses_child")

    outcome = await manager.request(
        session="ses_child", tool="write", title="write: a.txt", author=AUTHOR
    )

    assert outcome.allowed is False
    assert outcome.by == "system" and outcome.timed_out is False
    assert outcome.reason == UNATTENDED_REASON
    assert manager.pending_count == 0
