"""T1081 — measured, not inferred: a real recorder on the prompt path.

``_NullRecorder`` exists because ``_ensure_acp_loaded`` replays a cold session
only to make the *agent* accept a prompt, and T1067 reasoned (from
``insert_message``'s id-keyed idempotency) that keeping those frames "would add
a second copy of every message next to the ones the turn mints". That was an
inference. This test replaces the null recorder with a real ``ReplayRecorder``
wired to the same ``TranscriptCache`` (no production behaviour changed — the
swap is injected here), runs a turn that carries a tool call, and counts rows
by message id.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from acp_helpers import running_bridge

pytestmark = pytest.mark.asyncio


async def test_real_recorder_on_prompt_path_does_not_duplicate_a_tool_call_turn(
    tmp_path: Path, fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Process 1: agent-owned session, so process 2 must `session/load` it.
    command, _log = fake(own_sessions=1, own_cwd=str(tmp_path))
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        start = len(harness.sent)
        await harness.result("prompt", {"session": "ses_own_1", "text": "hi"})
        await harness.wait_type("turn.finished", start=start)

    # Process 2: same state dir, a fresh agent that replays 3 frames on load
    # and answers a turn with reasoning + a tool call.
    command, _log = fake(
        mode="reasoning", own_sessions=1, own_cwd=str(tmp_path), load_any=True, load_frames=3
    )
    async with running_bridge(tmp_path, command) as (bridge, harness):
        import nini_acp_bridge.bridge as bridge_module
        from nini_acp_bridge.history import ReplayRecorder

        holder: dict[str, str | None] = {"session": None}
        real_ensure = bridge._ensure_acp_loaded

        async def ensure_with_session(session_id: str) -> None:
            holder["session"] = session_id
            await real_ensure(session_id)

        bridge._ensure_acp_loaded = ensure_with_session  # type: ignore[method-assign]

        class RealRecorder(ReplayRecorder):
            def __init__(self) -> None:  # noqa: D401 - factory shape _NullRecorder has
                assert holder["session"] is not None
                super().__init__(bridge.history, holder["session"])

        monkeypatch.setattr(bridge_module, "_NullRecorder", RealRecorder)

        session_id = "ses_own_1"
        start = len(harness.sent)
        await harness.result("prompt", {"session": session_id, "text": "run a tool"})
        events = await harness.wait_type("turn.finished", start=start)
        assert events[-1]["data"]["reason"] == "completed"

        messages, _has_more, _oldest = bridge.history.page_messages(session_id, 1000)
        ids = [message.id for message in messages]
        print("T1081 MESSAGE IDS:", ids)
        print("T1081 COUNT:", len(ids), "DISTINCT:", len(set(ids)))
        assert len(ids) == len(set(ids)), f"duplicate message rows: {ids}"
        assert bridge.history.count_messages(session_id) == len(ids)
        # Idempotency proof: re-inserting every row (what a second replay of the
        # same frames does) leaves the row count unchanged — one row per id.
        before = bridge.history.count_messages(session_id)
        for message in messages:
            bridge.history.insert_message(message)
        assert bridge.history.count_messages(session_id) == before
        # Measured ids: the 3 replayed frames + the turn's own user/assistant
        # messages (distinct — the replay is history, not a copy of the turn).
        assert [i for i in ids if i.startswith("msg_replay_")] == [
            "msg_replay_0",
            "msg_replay_1",
            "msg_replay_2",
        ]
        # The tool call from the turn is present (the turn really ran).
        tool_parts = [
            part
            for message in messages
            for part in bridge.history.message_parts(message.id)
            if part.type.value == "tool"
        ]
        assert tool_parts, "the reasoning-mode turn should have minted a tool call"
