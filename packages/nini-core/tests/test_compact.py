"""`/compact`: the older transcript becomes one summary (2026-12-08).

The contract these tests pin:

1. a compacted session sends the summary in its **system prompt** and no longer
   sends the folded messages;
2. compaction is **lossless on disk** — `GET …/messages` still returns every
   original message (only the request window changed);
3. `keep` really keeps the newest N request units verbatim, and the (N+1)-th
   from the end is the first one folded in;
4. a tool call is folded into one line (`[tool] name(args…)`) — never the full
   arguments JSON;
5. a second compaction feeds the previous summary back under `## 已有摘要`,
   increments `count` and **replaces** the summary instead of appending;
6. fewer than two summarisable units is a typed `NothingToCompact` and writes
   nothing;
7. a failed summarisation call is `CompactFailed` and leaves metadata/floor
   exactly as they were (all-or-nothing);
8. a live turn is `SessionBusy` (the transcript it would fold is still growing);
9. the floor + summary survive a restart (new runtime, same database);
10. a floor whose message was deleted is ignored with one warning — the summary
    is still injected and the turn does not crash.
"""

from __future__ import annotations

import logging

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.agent import COMPACTION_HEADER, SUMMARY_SYSTEM
from nini_core.errors import CompactFailed, NothingToCompact, SessionBusy
from nini_protocol import ContextCompactedData

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


async def make_runtime(tmp_path, provider=None, name="nini.db"):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    provider = provider or EchoProvider()
    runtime = SqliteRuntime(
        tmp_path / name,
        workspace=workspace,
        provider=provider,
        auto_allow=AUTO_ALL,
    )
    await runtime.start()
    return runtime, provider


async def store_message(
    store, session: str, role: str, content: str, *, index: int, prefix: str = "msg_hist"
) -> dict:
    """Persist one history message *and* its text part (both roles carry text)."""
    message = {
        "id": f"{prefix}_{index:04d}",
        "session": session,
        "role": role,
        "content": content,
        "data": {},
        "created_at": "2026-12-01T00:00:00+00:00",
    }
    await store.insert_message(message)
    await store.upsert_part(
        {
            "id": f"{message['id']}:0",
            "message_id": message["id"],
            "session": session,
            "idx": 0,
            "type": "text",
            "text": content,
            "tool": None,
            "state": None,
            "created_at": "2026-12-01T00:00:00+00:00",
        }
    )
    return message


async def seed(
    runtime,
    session_id: str,
    count: int,
    *,
    label: str = "history",
    prefix: str = "msg_hist",
) -> None:
    for index in range(count):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(
            runtime.store,
            session_id,
            role,
            f"{label} {index}",
            index=index,
            prefix=prefix,
        )


async def prompt_and_wait(runtime, session_id: str, text: str) -> None:
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id))


def system_of(call_messages: list[dict]) -> str:
    assert call_messages and call_messages[0]["role"] == "system"
    return str(call_messages[0]["content"])


def user_texts(call_messages: list[dict]) -> list[str]:
    return [str(m.get("content") or "") for m in call_messages if m.get("role") == "user"]


def summary_input(provider: EchoProvider, index: int = 0) -> tuple[str, str]:
    """`(system, user)` of the `index`-th summarisation request the provider saw."""
    request = provider.calls[index]
    assert request[0]["content"] == SUMMARY_SYSTEM
    return str(request[0]["content"]), str(request[1]["content"])


async def metadata_of(runtime, session_id: str) -> dict:
    row = await runtime.store.get_session(session_id)
    return row or {}


class FailingProvider:
    """Raises on `stream` before emitting anything (a dead gateway)."""

    name = "failing"
    model = "echo"

    async def stream(self, messages, tools=None, *, model=None):
        raise RuntimeError("gateway refused the summary")
        yield  # pragma: no cover - makes this an async generator


async def test_compacted_request_carries_the_summary_and_drops_old_messages(tmp_path):
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("compact")
    await seed(runtime, session.id, 20)

    provider.queue(text_turn("SUMMARY-ALPHA"))
    result = await runtime.compact(session.id, keep=6)
    assert result["floor"] == "msg_hist_0014"
    assert result["count"] == 1
    assert result["dropped_messages"] == 14
    assert result["kept_messages"] == 6
    assert result["summary_chars"] == len("SUMMARY-ALPHA")

    # The live notification is a typed protocol event (a client draws the
    # "earlier messages were summarized" divider from `floor`, not from text).
    events = await runtime.replay(0)
    compacted = [event for event in events if getattr(event, "type", "") == "context.compacted"]
    assert len(compacted) == 1
    payload = ContextCompactedData.model_validate(compacted[0]["data"])
    assert payload.floor == result["floor"]
    assert payload.count == 1
    assert payload.dropped_messages == 14

    provider.queue(text_turn("the answer"))
    await prompt_and_wait(runtime, session.id, "carry on")

    request = provider.calls[-1]
    system = system_of(request)
    assert COMPACTION_HEADER in system
    assert "SUMMARY-ALPHA" in system
    sent = "\n".join(str(m.get("content") or "") for m in request)
    # The folded messages are gone from the request …
    assert "history 0" not in sent
    assert "history 13" not in sent
    # … and the newest keep units plus the new prompt are still verbatim.
    assert "history 14" in sent
    assert "history 19" in sent
    assert "carry on" in user_texts(request)
    await runtime.stop()


async def test_compaction_never_deletes_stored_messages(tmp_path):
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("lossless")
    await seed(runtime, session.id, 20)

    provider.queue(text_turn("SUMMARY-ALPHA"))
    await runtime.compact(session.id, keep=6)

    rows = await runtime.list_messages(session.id, limit=200)
    ids = [str(getattr(row, "id", "")) for row in rows]
    for index in range(20):
        assert f"msg_hist_{index:04d}" in ids, "compaction must not delete a stored message"
    assert len(ids) == 20
    await runtime.stop()


async def test_keep_decides_where_the_summary_starts(tmp_path):
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("keep")
    await seed(runtime, session.id, 20)

    provider.queue(text_turn("SUMMARY-ALPHA"))
    result = await runtime.compact(session.id, keep=4)
    assert result["floor"] == "msg_hist_0016"

    _, segment = summary_input(provider)
    assert "[user] history 0" in segment
    assert "history 15" in segment
    assert "history 16" not in segment, "the kept tail must not be summarised"

    provider.queue(text_turn("ok"))
    await prompt_and_wait(runtime, session.id, "next")
    sent = "\n".join(str(m.get("content") or "") for m in provider.calls[-1])
    assert "history 16" in sent
    assert "history 15" not in sent
    await runtime.stop()


async def test_tool_calls_are_folded_into_one_line(tmp_path):
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("tools")
    await store_message(runtime.store, session.id, "user", "please read it", index=0)
    assistant = {
        "id": "msg_hist_0001",
        "session": session.id,
        "role": "assistant",
        "content": "reading",
        "data": {},
        "created_at": "2026-12-01T00:00:00+00:00",
    }
    await runtime.store.insert_message(assistant)
    await runtime.store.upsert_part(
        {
            "id": "msg_hist_0001:0",
            "message_id": "msg_hist_0001",
            "session": session.id,
            "idx": 0,
            "type": "text",
            "text": "reading",
            "tool": None,
            "state": None,
            "created_at": "2026-12-01T00:00:00+00:00",
        }
    )
    await runtime.store.upsert_part(
        {
            "id": "msg_hist_0001:1",
            "message_id": "msg_hist_0001",
            "session": session.id,
            "idx": 1,
            "type": "tool",
            "text": "",
            "tool": {
                "name": "read",
                "call_id": "call_1",
                # A realistic call: the JSON is far longer than the 120-char cap,
                # which is exactly what the fold must trim (it is the biggest
                # avoidable part of a summary request).
                "input": {"path": "note.txt", "blob": "x" * 300},
            },
            "state": {"status": "ok", "output": "file body"},
            "created_at": "2026-12-01T00:00:00+00:00",
        }
    )
    await store_message(runtime.store, session.id, "user", "keep this one", index=2)
    await store_message(runtime.store, session.id, "assistant", "and this", index=3)

    provider.queue(text_turn("SUMMARY-ALPHA"))
    await runtime.compact(session.id, keep=2)

    _, segment = summary_input(provider)
    tool_lines = [line for line in segment.splitlines() if line.startswith("[tool] ")]
    assert len(tool_lines) == 1, "one tool call is exactly one line"
    assert tool_lines[0].startswith("[tool] read(")
    assert "note.txt" in tool_lines[0]
    assert len(tool_lines[0]) <= len("[tool] read()") + 120, "arguments are cut at 120 chars"
    assert "x" * 300 not in segment, "the full arguments JSON is never sent"
    assert "[tool result] ok: file body" in segment
    await runtime.stop()


async def test_second_compaction_extends_and_replaces_the_summary(tmp_path):
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("twice")
    await seed(runtime, session.id, 20)

    provider.queue(text_turn("SUMMARY-ALPHA"))
    first = await runtime.compact(session.id, keep=6)
    assert first["count"] == 1

    # A real session keeps talking between compactions; those messages are the
    # *new* segment the second call folds in.
    await seed(runtime, session.id, 4, label="later", prefix="msg_later")
    provider.queue(text_turn("SUMMARY-BETA"))
    second = await runtime.compact(session.id, keep=4)
    assert second["count"] == 2
    assert second["summary_chars"] == len("SUMMARY-BETA")
    assert second["dropped_messages"] >= 2

    _, prompt = summary_input(provider, index=1)
    assert "## 已有摘要" in prompt
    assert "SUMMARY-ALPHA" in prompt

    provider.queue(text_turn("ok"))
    await prompt_and_wait(runtime, session.id, "again")
    system = system_of(provider.calls[-1])
    assert "SUMMARY-BETA" in system
    assert "SUMMARY-ALPHA" not in system, "the old summary is replaced, not appended"
    await runtime.stop()


async def test_too_short_a_transcript_is_nothing_to_compact(tmp_path):
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("short")
    await seed(runtime, session.id, 3)

    with pytest.raises(NothingToCompact):
        await runtime.compact(session.id, keep=6)

    row = await metadata_of(runtime, session.id)
    assert "compaction" not in (row.get("metadata") or "")
    assert runtime.agent.compaction_info(session.id) is None
    assert not provider.calls, "no model call may be spent on nothing"
    await runtime.stop()


async def test_a_failed_summary_changes_nothing(tmp_path, monkeypatch):
    # 2026-12-31: summary retries would sleep 1 s + 2 s by default; keep the
    # all-or-nothing test fast (the retries themselves are tested elsewhere).
    monkeypatch.setenv("NINI_COMPACT_RETRY_DELAY_S", "0")
    runtime, provider = await make_runtime(tmp_path, FailingProvider())
    session = await runtime.create_session("failing")
    await seed(runtime, session.id, 20)

    with pytest.raises(CompactFailed):
        await runtime.compact(session.id, keep=6)

    row = await metadata_of(runtime, session.id)
    assert "compaction" not in (row.get("metadata") or "")
    assert runtime.agent.compaction_info(session.id) is None


async def test_a_running_turn_refuses_with_session_busy(tmp_path):
    runtime, provider = await make_runtime(tmp_path, EchoProvider(delay=0.2))
    session = await runtime.create_session("busy")
    await seed(runtime, session.id, 20)

    await runtime.prompt(session.id, "long turn")
    with pytest.raises(SessionBusy):
        await runtime.compact(session.id, keep=6)
    assert runtime.agent.compaction_info(session.id) is None
    await runtime.agent.abort(session.id, wait=True)
    await runtime.stop()


async def test_floor_and_summary_survive_a_restart(tmp_path):
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("restart")
    await seed(runtime, session.id, 20)
    provider.queue(text_turn("SUMMARY-ALPHA"))
    await runtime.compact(session.id, keep=6)
    await runtime.stop()

    # A brand-new runtime on the same database: the summary and the floor are
    # facts about the *store*, not about one process.
    restarted, provider2 = await make_runtime(tmp_path)
    provider2.queue(text_turn("after restart"))
    await prompt_and_wait(restarted, session.id, "still here?")
    request = provider2.calls[-1]
    system = system_of(request)
    assert COMPACTION_HEADER in system and "SUMMARY-ALPHA" in system
    sent = "\n".join(str(m.get("content") or "") for m in request)
    assert "history 13" not in sent
    assert "history 14" in sent
    assert "still here?" in user_texts(request)
    await restarted.stop()


async def test_a_deleted_floor_is_ignored_and_the_summary_still_applies(tmp_path, caplog):
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("deleted floor")
    await seed(runtime, session.id, 20)
    provider.queue(text_turn("SUMMARY-ALPHA"))
    result = await runtime.compact(session.id, keep=6)
    floor = result["floor"]
    await runtime.store.db.execute("DELETE FROM messages WHERE id=?", (floor,))

    caplog.set_level(logging.WARNING, logger="nini_core.agent")
    provider.queue(text_turn("ok"))
    await prompt_and_wait(runtime, session.id, "after delete")

    request = provider.calls[-1]
    assert COMPACTION_HEADER in system_of(request), "the summary survives a lost floor"
    assert any(
        "no longer exists" in record.getMessage() and floor in record.getMessage()
        for record in caplog.records
    ), "a deleted floor is warned about once"
    await runtime.stop()


async def test_a_huge_segment_is_trimmed_from_the_low_value_side(tmp_path, caplog):
    """The summary request never exceeds 60k chars; tool/assistant lines go first.

    T808 changed the eviction order: the oldest *assistant* prose is dropped
    before the user's own lines (tool output is dropped before either). The
    ledger's facts / dead ends are appended outside this cap and are never part
    of the dropped set (covered by ``test_autocompact``).
    """
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("huge")
    # One message renders at the 800-char cap, so 120 rows x ~806 chars is ~97k of
    # rendered text — well over the 60k a single summary request may carry.
    for index in range(120):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(
            runtime.store, session.id, role, f"huge {index} " + "z" * 3000, index=index
        )

    caplog.set_level(logging.INFO, logger="nini_core.agent")
    provider.queue(text_turn("SUMMARY-ALPHA"))
    await runtime.compact(session.id, keep=6)

    _, prompt = summary_input(provider)
    assert len(prompt) <= 60_000, "the rendered segment is capped at 60k characters"
    assert "huge 119" not in prompt, "the kept tail is not part of the segment"
    assert "huge 113" in prompt, "the newest folded message stays in the segment"
    # The oldest user line survives because assistant prose is evicted first.
    assert "[assistant] huge 1 " not in prompt, "oldest assistant text goes first"
    assert "[user] huge 0 " in prompt, "user text is the last thing dropped"
    assert any("oldest rendered line(s)" in record.getMessage() for record in caplog.records), (
        "the engine says how much of the segment it dropped"
    )
    await runtime.stop()
