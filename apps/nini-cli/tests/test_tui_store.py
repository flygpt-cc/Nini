"""Wire-semantics tests for the TUI reducer (no Textual, no terminal)."""

from __future__ import annotations

import time
from typing import Any

from nini_cli.tui.store import TuiStore


def event(seq: int, type_: str, data: dict[str, Any], session: str = "ses_1") -> dict[str, Any]:
    return {
        "v": 1,
        "seq": seq,
        "ts": "2026-12-02T10:00:00.000Z",
        "type": type_,
        "session": session,
        "data": data,
    }


def message(mid: str, role: str = "assistant", parts: list[dict] | None = None) -> dict[str, Any]:
    body: dict[str, Any] = {"id": mid, "session": "ses_1", "role": role}
    if parts is not None:
        body["parts"] = parts
    return body


def text_part(pid: str, mid: str, text: str = "") -> dict[str, Any]:
    return {"id": pid, "message_id": mid, "type": "text", "text": text}


def snapshot(messages: list[dict], last_seq: int = 0) -> dict[str, Any]:
    return {
        "session": {
            "id": "ses_1",
            "title": "Today",
            "status": "idle",
            "updated_at": "2026-12-02T10:00:00Z",
        },
        "messages": messages,
        "last_seq": last_seq,
    }


def opened_store(*, cache_size: int = 3, message_limit: int = 500) -> TuiStore:
    """A store with ``ses_1``'s transcript open — events only reach open sessions."""

    store = TuiStore(cache_size=cache_size, message_limit=message_limit)
    store.load_snapshot(snapshot([]), session_id="ses_1")
    return store


def test_duplicate_seq_never_duplicates_text() -> None:
    store = opened_store()
    created = event(1, "message.created", {"message": message("m1")})
    updated = event(2, "part.updated", {"message_id": "m1", "part": text_part("p1", "m1", "")})
    delta = event(3, "part.delta", {"message_id": "m1", "part_id": "p1", "delta": "hello"})

    store.apply([created, updated, delta])
    # A reconnect replays the same batch (at-least-once transport).
    store.apply([created, updated, delta])

    assert store.parts["p1"].text == "hello"
    assert store.last_seq == 3
    assert [p.text for p in store.parts_of(store.message_by_id["m1"])] == ["hello"]


def test_part_delta_accumulates_per_message_and_part() -> None:
    store = opened_store()
    store.apply(
        [
            event(1, "message.created", {"message": message("m1")}),
            event(2, "part.updated", {"message_id": "m1", "part": text_part("p1", "m1", "")}),
            event(3, "part.delta", {"message_id": "m1", "part_id": "p1", "delta": "he"}),
            event(4, "part.delta", {"message_id": "m1", "part_id": "p1", "delta": "llo"}),
        ]
    )
    assert store.parts["p1"].text == "hello"

    # A part id reused by a different message must not absorb this text.
    store.apply([event(5, "part.delta", {"message_id": "m2", "part_id": "p1", "delta": "!!"})])
    assert store.parts["p1"].text == "hello"


def test_shorter_part_snapshot_does_not_rewind_streamed_text() -> None:
    store = opened_store()
    store.apply(
        [
            event(1, "message.created", {"message": message("m1")}),
            event(2, "part.updated", {"message_id": "m1", "part": text_part("p1", "m1", "")}),
            event(3, "part.delta", {"message_id": "m1", "part_id": "p1", "delta": "full text"}),
        ]
    )
    store.apply(
        [event(4, "part.updated", {"message_id": "m1", "part": text_part("p1", "m1", "fu")})]
    )
    assert store.parts["p1"].text == "full text"

    store.apply(
        [
            event(
                5,
                "part.updated",
                {"message_id": "m1", "part": text_part("p1", "m1", "full text!")},
            )
        ]
    )
    assert store.parts["p1"].text == "full text!"


def test_tool_call_and_result_render_state() -> None:
    store = opened_store()
    store.apply(
        [
            event(1, "message.created", {"message": message("m1")}),
            event(
                2,
                "tool.call",
                {
                    "message_id": "m1",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": "ls -la"},
                },
            ),
        ]
    )
    part = store.parts["t1"]
    assert part.type == "tool"
    assert part.tool_name == "bash"
    assert part.tool_input == {"command": "ls -la"}
    assert part.status == "running"

    store.apply(
        [
            event(
                3,
                "tool.result",
                {
                    "message_id": "m1",
                    "part_id": "t1",
                    "status": "completed",
                    "output": "README.md\nsrc",
                    "duration_ms": 42,
                },
            )
        ]
    )
    assert part.status == "completed"
    assert part.output == "README.md\nsrc"
    assert part.duration_ms == 42

    # A part.updated carrying the same tool object must not clear the result.
    store.apply(
        [
            event(
                4,
                "part.updated",
                {
                    "message_id": "m1",
                    "part": {
                        "id": "t1",
                        "message_id": "m1",
                        "type": "tool",
                        "tool": {"name": "bash", "input": {"command": "ls -la"}},
                        "state": {"status": "error", "error": "boom", "duration_ms": 7},
                    },
                },
            )
        ]
    )
    assert part.status == "error"
    assert part.error == "boom"
    assert part.tool_name == "bash"


def test_tool_result_without_call_still_creates_a_card() -> None:
    store = opened_store()
    store.apply(
        [
            event(1, "message.created", {"message": message("m1")}),
            event(
                2,
                "tool.result",
                {"message_id": "m1", "part_id": "t9", "status": "denied", "output": ""},
            ),
        ]
    )
    part = store.parts["t9"]
    assert part.type == "tool"
    assert part.status == "denied"
    assert "t9" in store.message_by_id["m1"].parts


def test_permission_request_and_resolution_are_idempotent() -> None:
    store = TuiStore()
    request = {
        "id": "perm_1",
        "session": "ses_1",
        "tool": "bash",
        "title": "Run ls",
        "payload": {"command": "ls"},
    }
    store.apply([event(1, "permission.requested", {"request": request})])
    store.apply([event(2, "permission.requested", {"request": request})])
    assert len(store.permissions) == 1
    assert store.pending_permission() is not None

    store.apply(
        [
            event(
                3,
                "permission.resolved",
                {"request_id": "perm_1", "decision": "allow", "by": "cli"},
            )
        ]
    )
    assert store.pending_permission() is None
    assert store.permissions[0].decision == "allow"
    assert store.permissions[0].by == "cli"

    # Unknown resolution is ignored (never crashes).
    store.apply([event(4, "permission.resolved", {"request_id": "nope", "decision": "deny"})])


def test_resync_required_is_honoured_even_with_a_stale_cursor() -> None:
    store = TuiStore()
    store.apply([event(10, "message.created", {"message": message("m1")})])
    change = store.apply([event(5, "resync.required", {"since": 1, "latest": 10})])
    assert change.resync is True


def test_snapshot_replaces_transcript_and_cursor() -> None:
    store = opened_store()
    store.apply(
        [
            event(1, "message.created", {"message": message("old")}),
            event(2, "part.updated", {"message_id": "old", "part": text_part("p_old", "old", "")}),
            event(3, "part.delta", {"message_id": "old", "part_id": "p_old", "delta": "stale"}),
        ]
    )
    change = store.load_snapshot(
        snapshot(
            [
                {
                    "id": "new",
                    "session": "ses_1",
                    "role": "assistant",
                    "parts": [text_part("p_new", "new", "fresh")],
                }
            ],
            last_seq=2,
        ),
        reset_cursor=True,
    )
    assert change.structural is True
    store.active_session = "ses_1"
    assert [m.id for m in store.active_messages()] == ["new"]
    assert store.last_seq == 2
    assert "old" not in store.message_by_id
    assert store.parts["p_new"].text == "fresh"

    # A replayed event at/below the new cursor is dropped.
    store.apply([event(2, "part.delta", {"message_id": "new", "part_id": "p_new", "delta": "x"})])
    assert store.parts["p_new"].text == "fresh"


def test_session_lifecycle_and_unknown_events_are_tolerated() -> None:
    store = TuiStore()
    store.apply(
        [
            event(
                1,
                "session.created",
                {"session": {"id": "ses_2", "title": "Second", "status": "idle"}},
            ),
            event(
                2,
                "session.updated",
                {"session": {"id": "ses_2", "title": "Renamed", "status": "running"}},
            ),
            event(3, "session.deleted", {"session_id": "ses_2"}),
            event(4, "totally.unknown", {"anything": 1}),
        ]
    )
    assert "ses_2" not in store.sessions
    assert store.last_seq == 4


def test_message_completed_sets_usage_and_idle_session() -> None:
    store = TuiStore()
    store.set_sessions([{"id": "ses_1", "title": "T", "status": "running"}])
    store.active_session = "ses_1"
    store.apply(
        [
            event(1, "message.created", {"message": message("m1")}),
            event(
                2,
                "message.completed",
                {"message_id": "m1", "usage": {"input_tokens": 12, "output_tokens": 34}},
            ),
        ]
    )
    assert store.message_by_id["m1"].status == "completed"
    assert store.tokens == {"input_tokens": 12, "output_tokens": 34}
    assert store.sessions["ses_1"].status == "idle"
    assert store.turn_running is False


def test_toggle_last_card_flips_the_newest_collapsible_part() -> None:
    store = TuiStore()
    store.set_sessions([{"id": "ses_1", "title": "T", "status": "idle"}])
    store.active_session = "ses_1"
    store.apply(
        [
            event(1, "message.created", {"message": message("m1")}),
            event(
                2,
                "tool.call",
                {"message_id": "m1", "part_id": "t1", "tool": "bash", "input": {}},
            ),
        ]
    )
    assert store.parts["t1"].expanded is False
    change = store.toggle_last_card()
    assert change.touched_messages == {"m1"}
    assert store.parts["t1"].expanded is True


def test_prompt_queue_events_track_rows_in_order() -> None:
    store = opened_store()
    change = store.apply(
        [
            event(1, "prompt.queued", {"queue_id": "q1", "position": 1, "text": "one"}),
            event(2, "prompt.queued", {"queue_id": "q2", "position": 2, "text": "two"}),
        ]
    )
    assert change.queue_changed is True
    assert [(item.queue_id, item.position) for item in store.queue_items("ses_1")] == [
        ("q1", 1),
        ("q2", 2),
    ]

    # A replay of the same receipt is idempotent (the 202 body + the event).
    store.apply([event(3, "prompt.queued", {"queue_id": "q1", "position": 1, "text": "one"})])
    assert store.queue_count("ses_1") == 2

    change = store.apply([event(4, "prompt.dequeued", {"queue_id": "q1", "message_id": "m1"})])
    assert change.queue_changed is True
    assert [item.queue_id for item in store.queue_items("ses_1")] == ["q2"]

    change = store.apply(
        [
            event(
                5,
                "queue.cleared",
                {"reason": "abort", "items": [{"queue_id": "q2", "text": "two"}]},
            )
        ]
    )
    assert change.queue_changed is True
    assert store.queue_items("ses_1") == []


def test_set_queue_restores_from_get_and_drops_with_the_transcript() -> None:
    store = opened_store()
    change = store.set_queue(
        "ses_1",
        [
            {"queue_id": "q2", "position": 2, "text": "two"},
            {"queue_id": "q1", "position": 1, "text": "one"},
        ],
    )
    assert change.queue_changed is True
    assert [item.queue_id for item in store.queue_items("ses_1")] == ["q1", "q2"]

    # Same payload again is a no-op (no repaint).
    assert store.set_queue(
        "ses_1",
        [
            {"queue_id": "q1", "position": 1, "text": "one"},
            {"queue_id": "q2", "position": 2, "text": "two"},
        ],
    ).empty

    store._drop_transcript("ses_1")
    assert store.queue_items("ses_1") == []


def test_thousand_message_snapshot_is_fast() -> None:
    messages = [
        {
            "id": f"m{index}",
            "session": "ses_1",
            "role": "user" if index % 2 == 0 else "assistant",
            "parts": [text_part(f"p{index}", f"m{index}", f"message {index}")],
        }
        for index in range(1000)
    ]
    store = TuiStore()
    started = time.monotonic()
    change = store.load_snapshot(snapshot(messages, last_seq=7))
    elapsed = time.monotonic() - started
    # A non-paged snapshot bigger than the cap keeps the newest messages only.
    assert len(store.message_by_id) == store.message_limit
    assert store.window("ses_1") is not None
    assert store.window("ses_1").capped is True
    assert store.window("ses_1").dropped == 1000 - store.message_limit
    assert change.notices, "the cap must be visible, not silent"
    assert elapsed < 1.0, f"snapshot ingest took {elapsed:.2f}s"


def test_pointer_frames_survive_a_caught_up_cursor() -> None:
    """`error`/`heartbeat` carry the live max seq, so `seq == last_seq` is normal.

    A caught-up client used to drop them (`0 < seq <= last_seq`), which silenced a
    failed turn: no notice, and the TUI stayed on 「停止」 because `finish_turn`
    never ran (contract §4/§7).
    """

    store = opened_store()
    store.load_snapshot(snapshot([], last_seq=7), session_id="ses_1", reset_cursor=True)
    assert store.last_seq == 7

    failed = store.apply_event(event(7, "error", {"code": "http_503", "message": "boom"}))
    assert failed.notices, "an error at the cursor is a live frame, not a replay"
    assert "boom" in failed.notices[0]

    heartbeat = store.apply_event(event(7, "server.heartbeat", {"uptime_s": 1}))
    assert heartbeat.notices == []

    # A pointer frame must never move the cursor: a later replay has to still work.
    assert store.last_seq == 7
    assert (
        store.apply_event(
            event(8, "part.delta", {"message_id": "m1", "part_id": "p1", "delta": "x"})
        ).resync
        is False
    )
    assert store.last_seq == 8


def test_duplicate_durable_events_are_still_dropped() -> None:
    store = opened_store()
    created = event(1, "message.created", {"message": message("m1")})
    delta = event(2, "part.delta", {"message_id": "m1", "part_id": "p1", "delta": "hi"})
    store.apply(
        [
            created,
            event(1, "part.updated", {"message_id": "m1", "part": text_part("p1", "m1", "")}),
            delta,
        ]
    )
    assert store.last_seq == 2
    # Replaying the same durable frames changes nothing.
    store.apply([created, delta])
    assert store.last_seq == 2


def test_permission_host_only_is_preserved_for_the_waiting_state() -> None:
    store = TuiStore()
    request = {
        "id": "perm_host",
        "session": "ses_1",
        "tool": "write",
        "title": "Write a.py",
        "payload": {},
        "created_at": "2026-12-15T10:00:00.000Z",
        "message_id": None,
    }
    store.apply(
        [
            event(
                1,
                "permission.requested",
                {"host_only": True, "request": request},
            )
        ]
    )
    assert store.permissions[0].host_only is True
    assert store.permissions[0].id == "perm_host"

    store2 = TuiStore()
    store2.apply(
        [
            event(
                2,
                "permission.requested",
                {"request": {**request, "id": "perm_queue", "host_only": True}},
            )
        ]
    )
    assert store2.permissions[0].host_only is True

    store3 = TuiStore()
    store3.apply([event(3, "permission.requested", {"request": {**request, "id": "perm_plain"}})])
    assert store3.permissions[0].host_only is False
