"""Permission policy: auto-allow, approval handshake, timeout deny, concurrency."""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import wait_until
from nini_core.permission import PermissionManager, normalize_decision

pytestmark = pytest.mark.asyncio


async def test_auto_allowed_tools_never_publish_or_wait():
    published = []

    async def publish(event_type, session, data):
        published.append((event_type, data))
        return 0

    manager = PermissionManager(publish=publish)
    for tool in ("read", "grep", "glob"):
        outcome = await manager.request(session="ses_1", tool=tool, title=tool)
        assert outcome.allowed and outcome.auto
        assert outcome.request_id is None
    assert published == []
    assert manager.needs_approval("write")
    assert manager.needs_approval("edit")
    assert manager.needs_approval("bash")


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
        )
    )
    await wait_until(lambda: manager.pending_count == 1)
    request_id = manager.pending_ids[0]
    assert manager.resolve(request_id, "allow", by="web") is True
    outcome = await asyncio.wait_for(task, timeout=2)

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
    outcome = await manager.request(session="ses_1", tool="bash", title="bash: ls")
    assert outcome.allowed is False
    assert outcome.decision == "deny"
    assert outcome.timed_out is True
    assert manager.pending_count == 0


async def test_concurrent_requests_are_independent():
    manager = PermissionManager(timeout=1.0)
    first = asyncio.create_task(manager.request(session="ses_1", tool="write", title="one"))
    second = asyncio.create_task(manager.request(session="ses_1", tool="edit", title="two"))
    await wait_until(lambda: manager.pending_count == 2)
    allow_id, deny_id = manager.pending_ids
    assert manager.resolve(allow_id, "allow")
    assert manager.resolve(deny_id, "deny")
    outcome_a, outcome_b = await asyncio.gather(first, second)
    decisions = {outcome.request_id: outcome.decision for outcome in (outcome_a, outcome_b)}
    assert decisions == {allow_id: "allow", deny_id: "deny"}
    assert manager.pending_count == 0


async def test_resolve_unknown_request_and_invalid_decision():
    manager = PermissionManager()
    assert manager.resolve("perm_missing", "allow") is False
    with pytest.raises(ValueError):
        normalize_decision("maybe")
    assert manager.resolve("perm_missing", "maybe") is False
    assert normalize_decision("ALLOW") == "allow"
    assert normalize_decision("deny") == "deny"


async def test_cancelled_waiter_is_cleaned_up():
    manager = PermissionManager(timeout=5.0)
    task = asyncio.create_task(manager.request(session="ses_1", tool="write", title="write"))
    await wait_until(lambda: manager.pending_count == 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert manager.pending_count == 0
