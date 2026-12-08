"""The agent's browse list hides **subagent** sessions by default.

opencode returns its delegated child sessions in the same global ``session/list``
as the user's own chats: 83 of 100 rows on a working machine are children, each
tagged ``_meta["opencode/child-session"] = {id, parentID, title}``. Browsing "the
agent's sessions" means the user's own 17, so the bridge filters the children
out and keeps an explicit ``include_subagents`` switch for debugging.

What must stay true:

* only ``sessions.remote`` filters — ``sessions.list`` (Nini's own) and
  ``sessions.adopt`` (one explicit id) never lose a row because of it;
* the judgement is lenient: any ``*/child-session`` meta key, a parent id in the
  row or in its ``_meta``, or a ``parent``-named meta key with a value;
* a row whose ``_meta`` says nothing parent-shaped is kept.
"""

from __future__ import annotations

import sys
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from acp_helpers import Harness, fake_command, running_bridge
from nini_acp_bridge.bridge import AcpBridge

pytestmark = pytest.mark.asyncio


WORKSPACE = "<workspace>"
"""Marker cwd: :func:`_bridge_with_rows` resolves it to the bridge's workspace."""


def _row(session_id: str, *, updated_at: str, **extra: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "sessionId": session_id,
        "title": session_id,
        "cwd": WORKSPACE,
        "updatedAt": updated_at,
    }
    row.update(extra)
    return row


@asynccontextmanager
async def _bridge_with_rows(
    tmp_path: Path,
    rows: Sequence[Mapping[str, Any]],
    *,
    list_remote: bool = False,
) -> AsyncIterator[tuple[AcpBridge, Harness]]:
    """An ``AcpBridge`` whose ``session/list`` is *rows* — no agent process."""
    # Every row sits inside the bridge workspace, so the default (workspace)
    # scope never decides these assertions — only the subagent filter does.
    resolved = [
        {**row, "cwd": str(tmp_path) if row.get("cwd") == WORKSPACE else row.get("cwd")}
        for row in rows
    ]
    bridge = AcpBridge(
        command=[sys.executable, "-c", "pass"],
        state_dir=tmp_path / "state",
        cwd=str(tmp_path),
        list_remote=list_remote,
    )

    async def _ensure_agent() -> None:  # the fake has nothing to hand-shake
        return None

    async def _acp_session_rows() -> list[Mapping[str, Any]]:
        return [dict(row) for row in resolved]

    bridge._ensure_agent = _ensure_agent  # type: ignore[method-assign]
    bridge._acp_session_rows = _acp_session_rows  # type: ignore[method-assign]
    bridge.capabilities = {
        **bridge.capabilities,
        "sessions.remote": True,
        "sessions.adopt": True,
    }
    harness = Harness(bridge)
    try:
        yield bridge, harness
    finally:
        await bridge.on_shutdown()


def _ids(items: Sequence[Mapping[str, Any]]) -> list[str]:
    return [str(item["id"]) for item in items]


def _child(session_id: str, *, updated_at: str) -> dict[str, Any]:
    """One opencode child row: the exact ``_meta`` shape seen in the wild."""
    return _row(
        session_id,
        updated_at=updated_at,
        _meta={
            "opencode/child-session": {
                "id": session_id,
                "parentID": "ses_dcafc35e",
                "title": f"task {session_id}",
            }
        },
    )


async def test_child_sessions_with_opencode_child_session_meta_are_hidden_by_default(
    tmp_path: Path,
) -> None:
    rows = [
        _child("ses_child_1", updated_at="2026-12-10T00:00:00.000Z"),
        _row("ses_top_1", updated_at="2026-12-05T00:00:00.000Z"),
        _child("ses_child_2", updated_at="2026-12-09T00:00:00.000Z"),
        _row("ses_top_2", updated_at="2026-12-04T00:00:00.000Z"),
    ]
    async with _bridge_with_rows(tmp_path, rows) as (_bridge, harness):
        page = await harness.result("sessions.remote", {"limit": 50})
        # Newest first; the two children (which are newer) are gone.
        assert _ids(page["items"]) == ["ses_top_1", "ses_top_2"]
        assert page["has_more"] is False
        assert page["next_before"] is None


async def test_a_row_with_parentid_in_meta_is_hidden(tmp_path: Path) -> None:
    rows = [
        _row(
            "ses_meta_parent",
            updated_at="2026-12-09T00:00:00.000Z",
            _meta={"parentID": "ses_parent"},
        ),
        _row(
            "ses_meta_parent_snake",
            updated_at="2026-12-08T00:00:00.000Z",
            _meta={"parent_id": "ses_parent"},
        ),
        # A renamed meta key that still says "parent" is the future-proof net.
        _row(
            "ses_meta_parent_loose",
            updated_at="2026-12-07T00:00:00.000Z",
            _meta={"vendor/parentSession": {"id": "ses_parent"}},
        ),
        _row("ses_plain", updated_at="2026-12-06T00:00:00.000Z"),
    ]
    async with _bridge_with_rows(tmp_path, rows) as (_bridge, harness):
        page = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(page["items"]) == ["ses_plain"]


async def test_a_row_with_a_top_level_parentid_is_hidden(tmp_path: Path) -> None:
    rows = [
        _row("ses_row_parent", updated_at="2026-12-09T00:00:00.000Z", parentId="ses_parent"),
        _row("ses_row_parent_snake", updated_at="2026-12-08T00:00:00.000Z", parent_id="ses_parent"),
        # An empty parent is not a parent: some agents spell "none" as ""/null.
        _row("ses_row_no_parent", updated_at="2026-12-07T00:00:00.000Z", parentId=""),
        _row("ses_plain", updated_at="2026-12-06T00:00:00.000Z"),
    ]
    async with _bridge_with_rows(tmp_path, rows) as (_bridge, harness):
        page = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(page["items"]) == ["ses_row_no_parent", "ses_plain"]


async def test_top_level_rows_are_all_returned(tmp_path: Path) -> None:
    rows = [
        _row(f"ses_top_{index}", updated_at=f"2026-12-0{index}T00:00:00.000Z")
        for index in range(5, 0, -1)
    ]
    async with _bridge_with_rows(tmp_path, rows) as (_bridge, harness):
        page = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(page["items"]) == [f"ses_top_{index}" for index in range(5, 0, -1)]
        assert page["has_more"] is False


async def test_include_subagents_true_returns_them_again(tmp_path: Path) -> None:
    rows = [
        _child("ses_child_1", updated_at="2026-12-10T00:00:00.000Z"),
        _row("ses_top_1", updated_at="2026-12-05T00:00:00.000Z"),
    ]
    async with _bridge_with_rows(tmp_path, rows) as (bridge, harness):
        hidden = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(hidden["items"]) == ["ses_top_1"]

        shown = await harness.result("sessions.remote", {"limit": 50, "include_subagents": True})
        assert _ids(shown["items"]) == ["ses_child_1", "ses_top_1"]
        assert shown["has_more"] is False

        # The same switch exists on the hook, for a caller that skips the RPC.
        direct = await bridge.remote_sessions(50, include_subagents=True)
        assert _ids(direct["items"]) == ["ses_child_1", "ses_top_1"]

        # Anything but a boolean is a parameter error, not a silent "false".
        error = await harness.error("sessions.remote", {"limit": 50, "include_subagents": "yes"})
        assert error["code"] == -32602


async def test_the_filter_never_drops_a_row_that_only_has_unrelated_meta(
    tmp_path: Path,
) -> None:
    rows = [
        _row("ses_meta_foo", updated_at="2026-12-09T00:00:00.000Z", _meta={"foo": 1}),
        _row(
            "ses_meta_vendor",
            updated_at="2026-12-08T00:00:00.000Z",
            _meta={"opencode/model": "anthropic/claude"},
        ),
        # A "parent"-named key that carries nothing is not a parent marker.
        _row(
            "ses_meta_flag", updated_at="2026-12-07T00:00:00.000Z", _meta={"parent_visible": False}
        ),
        _row("ses_no_meta", updated_at="2026-12-06T00:00:00.000Z"),
    ]
    async with _bridge_with_rows(tmp_path, rows) as (_bridge, harness):
        page = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(page["items"]) == [
            "ses_meta_foo",
            "ses_meta_vendor",
            "ses_meta_flag",
            "ses_no_meta",
        ]


async def test_sessions_list_nini_s_own_list_is_unaffected_by_the_filter(
    tmp_path: Path,
) -> None:
    rows = [
        _child("ses_child_1", updated_at="2026-12-10T00:00:00.000Z"),
        _row("ses_top_1", updated_at="2026-12-05T00:00:00.000Z"),
    ]
    # `list_remote=True` is the debug switch that merges ACP rows into
    # `sessions.list`; the subagent filter is about browsing, not about that view.
    async with _bridge_with_rows(tmp_path, rows, list_remote=True) as (_bridge, harness):
        listed = await harness.result("sessions.list", {"limit": 50})
        assert _ids(listed["items"]) == ["ses_child_1", "ses_top_1"]

        # Adopting a child id is explicit (one id, already known), so it works.
        adopted = await harness.result("sessions.adopt", {"id": "ses_child_1"})
        assert adopted["already"] is False
        assert adopted["session"]["id"] == "ses_child_1"

        # Now it is a Nini session: in `sessions.list`, gone from the browse list.
        listed = await harness.result("sessions.list", {"limit": 50})
        assert _ids(listed["items"]) == ["ses_child_1", "ses_top_1"]
        remote = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(remote["items"]) == ["ses_top_1"]


async def test_child_sessions_from_a_real_acp_list_are_hidden(tmp_path: Path) -> None:
    """End to end: the same filter over a real ``session/list`` round-trip."""
    command = fake_command(tmp_path / "fake-log.jsonl", own_sessions=2, child_sessions=3)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        raw = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(raw["items"]) == ["ses_own_2", "ses_own_1"]

        shown = await harness.result("sessions.remote", {"limit": 50, "include_subagents": True})
        assert _ids(shown["items"]) == [
            "ses_child_3",
            "ses_child_2",
            "ses_child_1",
            "ses_own_2",
            "ses_own_1",
        ]

        # Paging counts the filtered rows, not the raw ACP rows.
        first = await harness.result("sessions.remote", {"limit": 1})
        assert _ids(first["items"]) == ["ses_own_2"]
        assert first["has_more"] is True
        second = await harness.result(
            "sessions.remote", {"limit": 1, "before": first["next_before"]}
        )
        assert _ids(second["items"]) == ["ses_own_1"]
        assert second["has_more"] is False
