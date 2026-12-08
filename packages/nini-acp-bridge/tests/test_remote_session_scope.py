"""``scope`` decides whether ``sessions.remote`` filters by working directory.

``cwd=None`` used to be ambiguous: it meant both "the caller did not name a
directory" and "the caller wants everything", and the bridge resolved it to "use
my own workspace". ``?scope=all`` therefore still answered a workspace-scoped
page. The two facts are now separate:

* ``scope="workspace"`` (default) — filter to ``cwd``, or the bridge workspace
  when ``cwd`` is omitted;
* ``scope="all"`` — no cwd filtering at all (``cwd`` is ignored);
* anything else — ``-32602``, never a silent fallback to the default.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from acp_helpers import IN_WORKSPACE, bridge_with_rows, history_row, item_ids

pytestmark = pytest.mark.asyncio


def _row(session_id: str, *, updated_at: str, cwd: str | None = IN_WORKSPACE):
    return history_row(session_id, updated_at=updated_at, cwd=cwd)


OUTSIDE = "/tmp/another-project"


async def test_scope_all_returns_rows_from_outside_the_workspace(tmp_path: Path) -> None:
    rows = [
        _row("ses_in_2", updated_at="2026-12-04T00:00:00.000Z"),
        _row("ses_out_1", updated_at="2026-12-03T00:00:00.000Z", cwd=OUTSIDE),
        _row("ses_in_1", updated_at="2026-12-02T00:00:00.000Z"),
        _row("ses_out_2", updated_at="2026-12-01T00:00:00.000Z", cwd=f"{OUTSIDE}/sub"),
    ]
    async with bridge_with_rows(tmp_path, rows) as (bridge, harness):
        # `scope="all"` is what `?scope=all` sends: no cwd filter, anywhere.
        page = await harness.result("sessions.remote", {"limit": 50, "scope": "all"})
        assert item_ids(page["items"]) == [
            "ses_in_2",
            "ses_out_1",
            "ses_in_1",
            "ses_out_2",
        ]
        assert page["has_more"] is False

        # `cwd` cannot narrow it back down: "all" wins over a stray directory.
        both = await harness.result(
            "sessions.remote", {"limit": 50, "scope": "all", "cwd": str(tmp_path)}
        )
        assert item_ids(both["items"]) == item_ids(page["items"])

        # The hook itself answers the same way for an in-process caller.
        direct = await bridge.remote_sessions(50, scope="all")
        assert item_ids(direct["items"]) == item_ids(page["items"])


async def test_scope_workspace_without_a_cwd_uses_the_bridge_workspace(
    tmp_path: Path,
) -> None:
    rows = [
        _row("ses_in_1", updated_at="2026-12-02T00:00:00.000Z"),
        _row("ses_out_1", updated_at="2026-12-01T00:00:00.000Z", cwd=OUTSIDE),
    ]
    async with bridge_with_rows(tmp_path, rows) as (_bridge, harness):
        # The default request (no scope) is a workspace browse.
        default = await harness.result("sessions.remote", {"limit": 50})
        assert item_ids(default["items"]) == ["ses_in_1"]

        explicit = await harness.result("sessions.remote", {"limit": 50, "scope": "workspace"})
        assert item_ids(explicit["items"]) == ["ses_in_1"]

        # An omitted cwd is not an opt-out — this is the regression that made
        # `scope=all` behave like the default.
        missing_cwd = await harness.result("sessions.remote", {"limit": 50, "cwd": None})
        assert item_ids(missing_cwd["items"]) == ["ses_in_1"]


async def test_scope_workspace_uses_an_explicit_cwd(tmp_path: Path) -> None:
    sub = tmp_path / "packages" / "api"
    rows = [
        _row("ses_root", updated_at="2026-12-03T00:00:00.000Z"),
        _row("ses_sub", updated_at="2026-12-02T00:00:00.000Z", cwd=str(sub)),
        _row("ses_out", updated_at="2026-12-01T00:00:00.000Z", cwd=OUTSIDE),
    ]
    async with bridge_with_rows(tmp_path, rows) as (_bridge, harness):
        narrowed = await harness.result(
            "sessions.remote", {"limit": 50, "scope": "workspace", "cwd": str(sub)}
        )
        assert item_ids(narrowed["items"]) == ["ses_sub"]

        # Without `cwd` the bridge workspace is the root, so the subdirectory row
        # is inside it and the outside one is not.
        root = await harness.result("sessions.remote", {"limit": 50, "scope": "workspace"})
        assert item_ids(root["items"]) == ["ses_root", "ses_sub"]


async def test_an_invalid_scope_is_a_parameter_error(tmp_path: Path) -> None:
    rows = [_row("ses_in_1", updated_at="2026-12-02T00:00:00.000Z")]
    async with bridge_with_rows(tmp_path, rows) as (bridge, harness):
        for bad in ("everything", "all/yes", "yes", 7, ["all"]):
            error = await harness.error("sessions.remote", {"limit": 50, "scope": bad})
            assert error["code"] == -32602, bad
            assert error["data"]["code"] == "invalid_params"

        # Case and whitespace are forgiven, and an empty value is "not given"
        # (the host normalises it the same way); unknown words are not.
        for default in (" All ", "", None):
            page = await harness.result("sessions.remote", {"limit": 50, "scope": default})
            assert item_ids(page["items"]) == ["ses_in_1"], default
        assert item_ids((await bridge.remote_sessions(50, scope="all"))["items"]) == ["ses_in_1"]


async def test_paging_counts_the_rows_the_scope_kept(tmp_path: Path) -> None:
    inside = [
        _row(f"ses_in_{index}", updated_at=f"2026-12-0{index}T00:00:00.000Z")
        for index in range(2, 0, -1)
    ]
    outside = [
        _row(f"ses_out_{index}", updated_at=f"2026-11-0{index}T00:00:00.000Z", cwd=OUTSIDE)
        for index in range(4, 0, -1)
    ]
    async with bridge_with_rows(tmp_path, inside + outside) as (_bridge, harness):
        # scope=all pages over all six rows, two at a time.
        seen: list[str] = []
        first = await harness.result("sessions.remote", {"limit": 2, "scope": "all"})
        seen += item_ids(first["items"])
        assert first["has_more"] is True
        assert item_ids(first["items"]) == ["ses_in_2", "ses_in_1"]

        page = first
        while page["has_more"]:
            page = await harness.result(
                "sessions.remote",
                {"limit": 2, "scope": "all", "before": page["next_before"]},
            )
            seen += item_ids(page["items"])
        # Newest first across both groups: the outside rows sit in November.
        assert seen == [
            "ses_in_2",
            "ses_in_1",
            "ses_out_4",
            "ses_out_3",
            "ses_out_2",
            "ses_out_1",
        ]
        assert page["next_before"] is None

        # The workspace scope pages over the two rows it kept, not the six it saw.
        narrow = await harness.result("sessions.remote", {"limit": 1, "scope": "workspace"})
        assert item_ids(narrow["items"]) == ["ses_in_2"]
        assert narrow["has_more"] is True
        rest = await harness.result(
            "sessions.remote",
            {"limit": 1, "scope": "workspace", "before": narrow["next_before"]},
        )
        assert item_ids(rest["items"]) == ["ses_in_1"]
        assert rest["has_more"] is False
