"""Bridge-local session capabilities: rename (§35), pin (§32) and model (§35.5).

ACP has no rename or pin concept at all, so both are **bridge-local metadata**
persisted in ``sessions.json`` (the agent is never told). The model switch is
real ACP traffic (``session/set_config_option {configId:"model"}``) and is only
advertised when the agent actually offers a ``model`` config option — never
optimistically.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from acp_helpers import read_log, running_bridge
from nini_acp_bridge import bridge as bridge_module
from nini_protocol import Session

pytestmark = pytest.mark.asyncio

UTC_BASE = datetime(2026, 12, 7, 0, 0, 0, tzinfo=UTC)


async def _create(harness, cwd: Path, **params) -> dict:
    return await harness.result("sessions.create", {"cwd": str(cwd), **params})


# ---------------------------------------------------------------------------
# §35.5 model switching
# ---------------------------------------------------------------------------


async def test_set_session_model_sends_set_config_option_and_returns_effective_model(
    tmp_path: Path, fake
) -> None:
    command, log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        target = "deepseek-mainland/deepseek-flash"
        switched = await harness.result("sessions.model", {"id": session["id"], "model": target})

        assert switched["session"]["id"] == session["id"]
        assert switched["session"]["model"] == target
        # ACP really was asked, with the documented configId.
        calls = [row for row in read_log(log) if row.get("method") == "session/set_config_option"]
        assert calls[-1]["params"] == {
            "sessionId": session["id"],
            "configId": "model",
            "value": target,
        }

        # The local row (and a fresh get) now reports the effective model.
        fetched = await harness.result("sessions.get", {"id": session["id"]})
        assert fetched["model"] == target


async def test_agent_without_model_config_is_not_advertised_and_refuses(
    tmp_path: Path, fake
) -> None:
    command, _log = fake(no_model_config=True)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        init = await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)})
        assert init["capabilities"]["sessions.model"] is False

        session = await _create(harness, tmp_path)
        error = await harness.error("sessions.model", {"id": session["id"], "model": "a/b"})
        assert error["code"] == -32601
        # The row was not rewritten with a model the agent cannot serve.
        assert (await harness.result("sessions.get", {"id": session["id"]}))["model"] is None


# ---------------------------------------------------------------------------
# §32 pinning
# ---------------------------------------------------------------------------


async def test_pin_lists_newest_first_and_caps_at_fifty(tmp_path: Path, fake, monkeypatch) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (bridge, harness):
        sessions = [
            await _create(harness, tmp_path, title=f"session {index}") for index in range(3)
        ]
        clock = iter(UTC_BASE + timedelta(seconds=index) for index in range(3))
        monkeypatch.setattr(bridge_module, "utcnow", lambda: next(clock))
        for session in sessions:
            await bridge.set_pin(session["id"], pinned=True)

        # Newest pin first.
        pinned = await bridge.list_pinned_sessions()
        assert [row.id for row in pinned] == [row["id"] for row in reversed(sessions)]

        # Contract §32: the pinned window is not part of `items`.
        listing = await harness.result("sessions.list", {"limit": 10})
        assert listing["items"] == []
        assert [row["id"] for row in listing["pinned"]] == [row["id"] for row in reversed(sessions)]

    # Cap: 55 pinned rows → only the newest 50 come back. Seeded straight into
    # the durable index *and* faked into the agent's list: a row the agent does
    # not report no longer makes it into any list.
    async with running_bridge(tmp_path, fake()[0]) as (bridge2, _harness):
        agent_rows: list[dict] = []
        for index in range(55):
            stamp = UTC_BASE + timedelta(seconds=index)
            session_id = f"ses_pin_{index:02d}"
            bridge2.index.upsert(
                Session(
                    id=session_id,
                    title=f"pinned {index}",
                    pinned_at=stamp,
                    created_at=stamp,
                    updated_at=stamp,
                )
            )
            agent_rows.append(
                {
                    "sessionId": session_id,
                    "title": f"pinned {index}",
                    "cwd": str(tmp_path),
                    "updatedAt": stamp.isoformat(),
                }
            )

        async def _rows() -> list[dict]:
            return agent_rows

        bridge2._acp_session_rows = _rows  # type: ignore[method-assign]
        capped = await bridge2.list_pinned_sessions()
        assert len(capped) == 50
        assert capped[0].id == "ses_pin_54"
        assert capped[-1].id == "ses_pin_05"


async def test_pins_survive_a_bridge_restart(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=1)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        adopted = await harness.result("sessions.adopt", {"id": "ses_own_1"})
        pinned = await bridge.set_pin(adopted["session"]["id"], pinned=True)
        assert pinned.pinned_at is not None
        # `_iso` persists to the millisecond; compare at that precision.
        expected = pinned.pinned_at.replace(
            microsecond=(pinned.pinned_at.microsecond // 1000) * 1000
        )

    # A brand-new bridge over the same --state-dir: the pin is durable metadata,
    # and the row itself comes from the agent's own list.
    async with running_bridge(tmp_path, command) as (_bridge2, harness2):
        block = await harness2.result("sessions.pinned", {"limit": 10})
        assert [row["id"] for row in block["items"]] == ["ses_own_1"]
        restored = datetime.fromisoformat(block["items"][0]["pinned_at"].replace("Z", "+00:00"))
        assert restored == expected


async def test_deleting_a_session_removes_its_pin(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (bridge, harness):
        session = await _create(harness, tmp_path)
        await bridge.set_pin(session["id"], pinned=True)
        await harness.result("sessions.delete", {"id": session["id"]})
        assert await bridge.list_pinned_sessions() == []

    async with running_bridge(tmp_path, command) as (bridge2, harness2):
        block = await harness2.result("sessions.pinned", {"limit": 10})
        assert block["items"] == []
        assert await bridge2.list_pinned_sessions() == []


# ---------------------------------------------------------------------------
# §35 rename (local metadata)
# ---------------------------------------------------------------------------


async def test_rename_changes_the_title_and_persists_across_restart(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=1)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        adopted = await harness.result("sessions.adopt", {"id": "ses_own_1"})
        session = adopted["session"]
        renamed = await harness.result(
            "sessions.rename", {"id": session["id"], "title": "  after  "}
        )
        assert renamed["session"]["title"] == "after"
        # §35.1: an edit must not touch `updated_at` (it would reorder the list).
        assert renamed["session"]["updated_at"] == session["updated_at"]

    async with running_bridge(tmp_path, command) as (_bridge2, harness2):
        # The agent reports the session again; the user title override wins over
        # the agent's own title, because `sessions.json` still has it.
        fetched = await harness2.result("sessions.get", {"id": "ses_own_1"})
        assert fetched["title"] == "after"


# ---------------------------------------------------------------------------
# The capability matrix
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("flags", "expected"),
    [
        ({}, {"sessions.model": True, "sessions.rename": True, "sessions.pin": True}),
        (
            {"no_model_config": True},
            {"sessions.model": False, "sessions.rename": True, "sessions.pin": True},
        ),
    ],
)
async def test_capability_matrix_reports_only_what_the_agent_can_do(
    tmp_path: Path, fake, flags: dict, expected: dict
) -> None:
    command, _log = fake(**flags)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        caps = (await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)}))[
            "capabilities"
        ]
        # Turns are the bridge's own (§29) — always declared.
        assert caps["tools"] is True
        assert caps["pty"] is False
        assert caps["resume"] is True
        assert caps["turn.events"] is True
        for bit, value in expected.items():
            assert caps[bit] is value, bit
        # Agent history follows the ACP list ∧ load pair (both here).
        assert caps["sessions.remote"] is True
        assert caps["sessions.adopt"] is True
        # Honest negatives: ACP has no subagents and the bridge emits no checkpoints.
        assert "sessions.subagents" not in caps
        assert "turn.checkpoint" not in caps


@pytest.mark.parametrize(
    ("flags", "bit"),
    [
        ({"no_list": True}, "sessions.remote"),
        ({"no_load": True}, "sessions.remote"),
        ({"no_list": True}, "sessions.adopt"),
        ({"no_load": True}, "sessions.adopt"),
    ],
)
async def test_history_capabilities_follow_the_acp_pair(
    tmp_path: Path, fake, flags: dict, bit: str
) -> None:
    command, _log = fake(**flags)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        caps = (await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)}))[
            "capabilities"
        ]
        assert caps[bit] is False
