"""T1361 — OpenCode HTTP adapter decision cards (forms → `question.requested`).

opencode 2.4.5 implements its ``question`` tool via **forms**: SSE
``form.created`` / ``form.replied`` / ``form.cancelled`` and the
``/api/session/{sid}/form*`` HTTP endpoints. This file pins the mapping end to
end against a fake HTTP service (no live opencode needed):

* ``form.created`` (``metadata.kind == "question"``) emits a synthetic assistant
  tool part (``tool === "question"`` + ``call_id``) BEFORE ``question.requested``
  so Web/Mobile can render/scroll the card inline;
* the request echoes the turn's ``prompt.author`` when known and **omits** the
  key when unknown (fail-closed, never ``{"kind":"unknown"}``);
* ``resolve_question`` maps Nini labels back to original option values and
  sends scalar strings for ``type:"string"`` / arrays for ``type:"multiselect"``
  (live probe: an array for a string field is HTTP 400);
* external ``form.replied`` / ``form.cancelled`` close the card once; local
  echoes are consumed; 404 / 409 / unknown ids behave as the contract says;
* ``list_questions`` reads pending forms, hydrates meta (resolve after restart)
  and falls back to local pending rows when HTTP fails;
* historical ``message_of`` keeps the ``call_id``-based part id/tool link.
"""

from __future__ import annotations

import asyncio
from typing import Any

from nini_acp_bridge.live import Service
from nini_acp_bridge.opencode_http import (
    OpenCodeHttpAdapter,
    _form_question,
    _nini_answers,
    _opencode_form_answer,
    message_of,
)

GUEST = {"kind": "guest", "id": "pair-a", "label": "甲"}
HOST = {"kind": "host"}

FORM = {
    "id": "frm_1",
    "sessionID": "ses_1",
    "title": "Questions",
    "metadata": {"kind": "question", "tool": {"messageID": "msg_q", "id": "call_q"}},
    "fields": [
        {
            "key": "q0",
            "title": "file",
            "description": "Which file should I edit?",
            "type": "string",
            "options": [
                {"value": "v_a", "label": "Alpha", "description": "the first"},
                {"value": "v_b", "label": "Beta", "description": "the second"},
            ],
            "custom": True,
        },
        {
            "key": "q1",
            "title": "extras",
            "description": "Pick extras",
            "type": "multiselect",
            "options": [
                {"value": "t1", "label": "Tests", "description": "add tests"},
                {"value": "t2", "label": "Docs", "description": "update docs"},
            ],
            "custom": True,
        },
    ],
}

NON_QUESTION_FORM = {
    **FORM,
    "id": "frm_elicitation",
    "title": "Elicit",
    "metadata": {"kind": "elicitation", "server": "mcp"},
}

CREATED = 1_796_000_000_000


class _Stub:
    """An adapter whose HTTP and emit hooks are recorded in memory."""

    def __init__(self) -> None:
        self.adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
        self.calls: list[tuple[str, str, Any]] = []
        self.events: list[tuple[str, str | None, Any]] = []
        self.handler: Any = None
        self._seq = 0

    async def request(self, method: str, path: str, body: Any = None) -> Any:
        self.calls.append((method, path, body))
        if self.handler is not None:
            result = self.handler(method, path, body)
            if asyncio.iscoroutine(result):
                result = await result
            return result
        if path.endswith("/prompt"):
            self._seq += 1
            return {"data": {"id": f"msg_{self._seq}"}}
        return {"ok": True}

    async def emit(self, type_: str, session: str | None = None, data: Any = None) -> int:
        self.events.append((type_, session, data))
        return len(self.events)


def _stub(monkeypatch: Any) -> _Stub:
    import nini_acp_bridge.opencode_http as module

    monkeypatch.setattr(module, "latest_user_message", lambda *_a, **_k: None)
    stub = _Stub()
    stub.adapter._request = stub.request  # type: ignore[method-assign]
    stub.adapter.emit = stub.emit  # type: ignore[method-assign]
    return stub


def _of(stub: _Stub, type_: str) -> list[Any]:
    return [data for kind, _session, data in stub.events if kind == type_]


def _form_event(form: dict[str, Any] | None = None, *, created: Any = CREATED) -> dict[str, Any]:
    return {"type": "form.created", "created": created, "data": {"form": form or FORM}}


def _open_card(stub: _Stub, author: dict[str, Any] | None = None) -> None:
    if author is not None:
        asyncio.run(stub.adapter.prompt("ses_1", "go", author=author))
    asyncio.run(stub.adapter.on_event(_form_event()))
    stub.events.clear()


# ------------------------------------------------------------- mapping / create
def test_form_created_emits_synthetic_tool_part_then_question_requested(
    monkeypatch: Any,
) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "go", author=GUEST))
    stub.events.clear()

    asyncio.run(stub.adapter.on_event(_form_event()))

    kinds = [kind for kind, _session, _data in stub.events]
    assert kinds == ["message.created", "part.updated", "tool.call", "question.requested"]

    message = _of(stub, "message.created")[0]["message"]
    assert message == {"id": "msg_q", "session": "ses_1", "role": "assistant"}

    part_event = _of(stub, "part.updated")[0]
    assert part_event["message_id"] == "msg_q"
    part = part_event["part"]
    assert part["id"] == "msg_q:tool:call_q"
    assert part["type"] == "tool"
    assert part["tool"] == {"name": "question", "call_id": "call_q"}
    assert part["state"]["status"] == "pending"
    assert len(part["state"]["input"]["questions"]) == 2

    call = _of(stub, "tool.call")[0]
    assert call == {
        "message_id": "msg_q",
        "part_id": "msg_q:tool:call_q",
        "tool": "question",
        "input": part["state"]["input"],
        "call_id": "call_q",
    }

    request = _of(stub, "question.requested")[0]["request"]
    assert request["id"] == "frm_1"
    assert request["session"] == "ses_1"
    assert request["tool_call_id"] == "call_q"
    assert request["expires_at"] is None
    assert request["created_at"].endswith("Z")
    assert request["author"] == GUEST
    first, second = request["questions"]
    assert first == {
        "question": "Which file should I edit?",
        "header": "file",
        "options": [
            {"label": "Alpha", "description": "the first"},
            {"label": "Beta", "description": "the second"},
        ],
        "multiple": False,
    }
    assert second["multiple"] is True
    assert [option["label"] for option in second["options"]] == ["Tests", "Docs"]


def test_form_created_omits_author_when_the_turn_is_unattributed(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "go"))  # no author -> FIFO head None
    stub.events.clear()
    asyncio.run(stub.adapter.on_event(_form_event()))
    request = _of(stub, "question.requested")[0]["request"]
    assert "author" not in request


def test_form_created_echoes_host_author_verbatim(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "go", author=HOST))
    stub.events.clear()
    asyncio.run(stub.adapter.on_event(_form_event()))
    assert _of(stub, "question.requested")[0]["request"]["author"] == {"kind": "host"}


def test_non_question_forms_are_ignored_silently(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.on_event(_form_event(NON_QUESTION_FORM)))
    assert stub.events == []


def test_malformed_forms_never_crash_the_event_loop(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    for form in (
        {"id": "f1", "sessionID": "ses_1", "metadata": {"kind": "question"}, "fields": []},
        {"id": "f2", "sessionID": "ses_1", "metadata": {"kind": "question"}, "fields": "x"},
        {
            "id": "f3",
            "sessionID": "ses_1",
            "metadata": {"kind": "question"},
            "fields": [{"key": "q0", "description": "", "type": "string", "options": []}],
        },
        None,
    ):
        asyncio.run(stub.adapter.on_event({"type": "form.created", "data": {"form": form}}))
    assert stub.events == []


def test_duplicate_form_created_is_not_announced_twice(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.on_event(_form_event()))
    assert len(_of(stub, "question.requested")) == 1
    asyncio.run(stub.adapter.on_event(_form_event()))
    assert len(_of(stub, "question.requested")) == 1


def test_form_without_tool_metadata_still_gets_a_part_and_null_call_id(
    monkeypatch: Any,
) -> None:
    stub = _stub(monkeypatch)
    form = {
        **FORM,
        "id": "frm_bare",
        "metadata": {"kind": "question"},
    }
    asyncio.run(stub.adapter.on_event(_form_event(form)))
    request = _of(stub, "question.requested")[0]["request"]
    assert request["tool_call_id"] is None
    assert "author" not in request
    part = _of(stub, "part.updated")[0]["part"]
    assert part["id"] == "msg_question_frm_bare:tool:question"
    assert part["tool"] == "question"
    call = _of(stub, "tool.call")[0]
    assert "call_id" not in call


def test_delta_message_created_is_not_duplicated_by_the_form_part(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(
        stub.adapter.on_event(
            {
                "type": "session.text.delta",
                "data": {
                    "sessionID": "ses_1",
                    "assistantMessageID": "msg_q",
                    "ordinal": 0,
                    "delta": "hi",
                },
            }
        )
    )
    asyncio.run(stub.adapter.on_event(_form_event()))
    created = [
        data["message"]["id"]
        for kind, _session, data in stub.events
        if kind == "message.created" and data["message"]["role"] == "assistant"
    ]
    assert created.count("msg_q") == 1


def test_frozen_limits_are_clamped_in_the_normalizer() -> None:
    form = {
        "id": "frm_big",
        "sessionID": "ses_1",
        "metadata": {"kind": "question"},
        "fields": [
            {
                "key": f"q{i}",
                "title": "x" * 100,
                "description": "y" * 900,
                "type": "string",
                "options": [
                    {"value": f"v{j}", "label": "l" * 200, "description": "d" * 500}
                    for j in range(30)
                ],
            }
            for i in range(12)
        ],
    }
    item = _form_question(form, created=CREATED)
    assert item is not None
    questions = item["request"]["questions"]
    assert len(questions) == 8
    first = questions[0]
    assert len(first["header"]) == 30
    assert len(first["question"]) == 500
    assert len(first["options"]) == 20
    assert len(first["options"][0]["label"]) == 120
    assert len(first["options"][0]["description"]) == 300


# --------------------------------------------------------------- answer mapping
def test_answer_mapping_scalar_and_multiselect_use_original_values() -> None:
    item = _form_question(FORM, created=CREATED)
    assert item is not None
    fields = item["fields"]
    mapped, normalized = _opencode_form_answer(fields, [["Alpha"], ["Tests", "Docs"]])
    assert mapped == {"q0": "v_a", "q1": ["t1", "t2"]}
    assert normalized == [["Alpha"], ["Tests", "Docs"]]

    # Custom text stays as typed; an unanswered single-select is the empty string.
    mapped, normalized = _opencode_form_answer(fields, [["custom.py"], []])
    assert mapped == {"q0": "custom.py", "q1": []}
    assert normalized == [["custom.py"], []]
    # A string field never becomes an array (live probe: HTTP 400 FormInvalidAnswerError).
    assert isinstance(mapped["q0"], str)

    # Reverse: stored option values become Nini labels (custom text stays raw).
    assert _nini_answers(fields, {"q0": "v_b", "q1": ["t2"]}) == [["Beta"], ["Docs"]]
    assert _nini_answers(fields, {"q0": "typed", "q1": "t1"}) == [["typed"], ["Tests"]]
    assert _nini_answers(fields, {}) == [[], []]


# -------------------------------------------------------------------- resolve
def test_resolve_posts_scalar_array_reply_and_emits_resolved(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub, GUEST)

    row = asyncio.run(
        stub.adapter.resolve_question("frm_1", [["Alpha"], ["Tests", "Docs"]], by="web")
    )

    assert (
        "POST",
        "/api/session/ses_1/form/frm_1/reply",
        {"answer": {"q0": "v_a", "q1": ["t1", "t2"]}},
    ) in stub.calls
    resolved = _of(stub, "question.resolved")[0]
    assert resolved == {
        "request_id": "frm_1",
        "answers": [["Alpha"], ["Tests", "Docs"]],
        "by": "web",
        "tool_call_id": "call_q",
        "reason": None,
    }
    assert row["id"] == "frm_1"
    assert row["status"] == "resolved"
    assert row["answers"] == [["Alpha"], ["Tests", "Docs"]]
    assert row["by"] == "web"
    assert row["tool_call_id"] == "call_q"
    assert _of(stub, "tool.result")[0]["status"] == "completed"

    # A second submission is idempotent: stored row, no second POST / event.
    calls_before = len(stub.calls)
    again = asyncio.run(stub.adapter.resolve_question("frm_1", [["Beta"], []], by="cli"))
    assert again["answers"] == [["Alpha"], ["Tests", "Docs"]]
    assert again["by"] == "web"
    assert len(stub.calls) == calls_before
    assert len(_of(stub, "question.resolved")) == 1


def test_resolve_unknown_form_raises_key_error(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)

    async def handler(method: str, path: str, _body: Any) -> Any:
        if method == "GET" and path == "/api/form":
            return {"location": {}, "data": []}
        return {"ok": True}

    stub.handler = handler
    try:
        asyncio.run(stub.adapter.resolve_question("frm_missing", [["a"]], by="cli"))
    except KeyError as exc:
        assert exc.args[0] == "frm_missing"
    else:  # pragma: no cover
        raise AssertionError("unknown form must raise KeyError")


def test_resolve_hydrates_from_http_when_the_sse_frame_was_missed(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)

    async def handler(method: str, path: str, _body: Any) -> Any:
        if method == "GET" and path == "/api/form":
            return {"location": {}, "data": [FORM]}
        return {"ok": True}

    stub.handler = handler
    row = asyncio.run(stub.adapter.resolve_question("frm_1", [["Beta"], []], by="cli"))
    assert row["status"] == "resolved"
    assert ("POST", "/api/session/ses_1/form/frm_1/reply", {"answer": {"q0": "v_b", "q1": []}}) in (
        stub.calls
    )


def test_resolve_404_form_not_found_maps_to_key_error(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub)

    async def handler(method: str, path: str, _body: Any) -> Any:
        if method == "POST" and "/form/frm_1/reply" in path:
            raise RuntimeError(
                "opencode POST /api/session/ses_1/form/frm_1/reply -> HTTP 404: "
                '{"_tag":"FormNotFoundError","id":"frm_1"}'
            )
        return {"ok": True}

    stub.handler = handler
    try:
        asyncio.run(stub.adapter.resolve_question("frm_1", [["Alpha"], []], by="cli"))
    except KeyError:
        pass
    else:  # pragma: no cover
        raise AssertionError("404 FormNotFoundError must be KeyError")
    assert "frm_1" not in stub.adapter._questions
    assert _of(stub, "question.resolved") == []


def test_resolve_409_already_settled_reports_the_stored_answer_without_echo(
    monkeypatch: Any,
) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub)

    async def handler(method: str, path: str, _body: Any) -> Any:
        if method == "POST" and "/form/frm_1/reply" in path:
            raise RuntimeError(
                "opencode POST /api/session/ses_1/form/frm_1/reply -> HTTP 409: "
                '{"_tag":"FormAlreadySettledError","id":"frm_1"}'
            )
        if method == "GET" and path == "/api/session/ses_1/form/frm_1":
            return {
                "data": {
                    "id": "frm_1",
                    "state": {"status": "completed", "answer": {"q0": "v_b", "q1": ["t2"]}},
                }
            }
        return {"ok": True}

    stub.handler = handler
    row = asyncio.run(stub.adapter.resolve_question("frm_1", [["Alpha"], []], by="web"))
    assert row["status"] == "resolved"
    assert row["answers"] == [["Beta"], ["Docs"]]
    assert _of(stub, "question.resolved") == []  # already settled: no duplicate event


def test_resolve_with_no_channel_withdraws_the_form_and_expires(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub)

    row = asyncio.run(stub.adapter.resolve_question("frm_1", [[]], "cli", reason="no_channel"))
    assert ("DELETE", "/api/session/ses_1/form/frm_1?message=no_channel", None) in stub.calls
    assert row["status"] == "expired" and row["reason"] == "no_channel"
    resolved = _of(stub, "question.resolved")[0]
    assert resolved["reason"] == "no_channel"
    assert resolved["answers"] == [[], []]
    assert resolved["by"] == "cli"


# ------------------------------------------------------------- external events
def test_external_form_replied_closes_the_card_once(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub, GUEST)

    event = {
        "type": "form.replied",
        "data": {"id": "frm_1", "sessionID": "ses_1", "answer": {"q0": "v_b", "q1": ["t1"]}},
    }
    asyncio.run(stub.adapter.on_event(event))
    resolved = _of(stub, "question.resolved")
    assert resolved == [
        {
            "request_id": "frm_1",
            "answers": [["Beta"], ["Tests"]],
            "by": "cli",
            "tool_call_id": "call_q",
            "reason": None,
        }
    ]
    asyncio.run(stub.adapter.on_event(event))
    assert len(_of(stub, "question.resolved")) == 1
    # A late click after the external answer is idempotent (no stale POST).
    calls_before = len(stub.calls)
    row = asyncio.run(stub.adapter.resolve_question("frm_1", [["Alpha"], []], by="web"))
    assert row["answers"] == [["Beta"], ["Tests"]]
    assert len(stub.calls) == calls_before


def test_our_own_reply_echo_is_not_rebroadcast(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub, GUEST)
    asyncio.run(stub.adapter.resolve_question("frm_1", [["Alpha"], ["Tests"]], by="web"))
    assert len(_of(stub, "question.resolved")) == 1

    asyncio.run(
        stub.adapter.on_event(
            {
                "type": "form.replied",
                "data": {
                    "id": "frm_1",
                    "sessionID": "ses_1",
                    "answer": {"q0": "v_a", "q1": ["t1"]},
                },
            }
        )
    )
    assert len(_of(stub, "question.resolved")) == 1


def test_form_cancelled_closes_as_system_aborted(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub, GUEST)
    event = {"type": "form.cancelled", "data": {"id": "frm_1", "sessionID": "ses_1"}}
    asyncio.run(stub.adapter.on_event(event))
    assert _of(stub, "question.resolved") == [
        {
            "request_id": "frm_1",
            "answers": [[], []],
            "by": "system",
            "tool_call_id": "call_q",
            "reason": "aborted",
        }
    ]
    asyncio.run(stub.adapter.on_event(event))
    assert len(_of(stub, "question.resolved")) == 1


def test_unknown_form_reply_or_cancel_is_ignored(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(
        stub.adapter.on_event(
            {"type": "form.replied", "data": {"id": "frm_x", "sessionID": "ses_1", "answer": {}}}
        )
    )
    asyncio.run(
        stub.adapter.on_event(
            {"type": "form.cancelled", "data": {"id": "frm_x", "sessionID": "ses_1"}}
        )
    )
    assert stub.events == []


# ----------------------------------------------------------------- list_questions
def test_list_questions_reads_pending_forms_and_reuses_local_meta(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub, GUEST)

    async def handler(method: str, path: str, _body: Any) -> Any:
        if method == "GET" and path == "/api/session/ses_1/form":
            return {"data": [FORM, NON_QUESTION_FORM]}
        return {"ok": True}

    stub.handler = handler
    rows = asyncio.run(stub.adapter.list_questions("ses_1"))
    assert [row["id"] for row in rows] == ["frm_1"]
    row = rows[0]
    assert row["session"] == "ses_1"
    assert row["tool_call_id"] == "call_q"
    assert row["author"] == GUEST  # reused from the SSE pending card
    assert [q["header"] for q in row["questions"]] == ["file", "extras"]

    # No pending card (fresh adapter after restart): HTTP list still returns the
    # card without inventing an author, and hydrates meta so resolve works.
    fresh = _stub(monkeypatch)
    fresh.handler = handler
    after_restart = asyncio.run(fresh.adapter.list_questions("ses_1"))
    assert [row["id"] for row in after_restart] == ["frm_1"]
    assert "author" not in after_restart[0]
    assert "frm_1" in fresh.adapter._questions


def test_list_questions_without_session_uses_the_global_form_endpoint(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)

    async def handler(method: str, path: str, _body: Any) -> Any:
        assert (method, path) == ("GET", "/api/form")
        return {"location": {"directory": "/work"}, "data": [FORM]}

    stub.handler = handler
    rows = asyncio.run(stub.adapter.list_questions(None))
    assert [row["id"] for row in rows] == ["frm_1"]
    assert ("GET", "/api/form", None) in stub.calls


def test_list_questions_falls_back_to_local_pending_on_http_error(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    _open_card(stub, GUEST)

    async def handler(method: str, path: str, _body: Any) -> Any:
        raise RuntimeError("opencode GET /api/session/ses_1/form -> HTTP 500: boom")

    stub.handler = handler
    rows = asyncio.run(stub.adapter.list_questions("ses_1"))
    assert [row["id"] for row in rows] == ["frm_1"]
    assert rows[0]["author"] == GUEST


def test_list_questions_sorts_oldest_first(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    later = {
        **FORM,
        "id": "frm_2",
        "created": CREATED + 2000,
        "metadata": {**FORM["metadata"], "tool": {"messageID": "m2", "id": "call_2"}},
    }
    earlier = {
        **FORM,
        "id": "frm_0",
        "created": CREATED,
        "metadata": {**FORM["metadata"], "tool": {"messageID": "m0", "id": "call_0"}},
    }

    async def handler(method: str, path: str, _body: Any) -> Any:
        return {"data": [later, earlier]}

    stub.handler = handler
    rows = asyncio.run(stub.adapter.list_questions("ses_1"))
    assert [row["id"] for row in rows] == ["frm_0", "frm_2"]


def test_handshake_advertises_the_questions_capability() -> None:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    assert adapter.capabilities_for_wire().get("questions") is True


# ----------------------------------------------------------- history mapping
def test_message_of_keeps_call_id_part_link_and_state_for_history() -> None:
    raw = {
        "id": "msg_hist",
        "type": "assistant",
        "time": {"created": 5},
        "content": [
            {
                "type": "tool",
                "id": "call_q",
                "name": "question",
                "state": {
                    "status": "completed",
                    "input": {"questions": [{"question": "Q?", "header": "h"}]},
                    "output": "answered",
                },
                "content": [{"type": "text", "text": "done"}],
                "metadata": {"answers": [["Alpha"]]},
            },
            {"type": "tool", "name": "bash", "state": {"status": "done"}},
        ],
    }
    message = message_of(raw, "ses_1")
    assert message is not None
    first, second = message.parts or []
    assert first.id == "msg_hist:tool:call_q"
    assert first.tool == {"name": "question", "call_id": "call_q"}
    assert first.state == {
        "status": "completed",
        "input": {"questions": [{"question": "Q?", "header": "h"}]},
        "output": "answered",
    }
    # A pre-call-id item keeps the old index part id and bare tool name.
    assert second.id == "msg_hist:tool:1"
    assert second.tool == "bash"


def test_event_session_resolves_form_created_session() -> None:
    from nini_acp_bridge.opencode_http import _event_session

    assert _event_session({"form": {"id": "f", "sessionID": "ses_9"}}) == "ses_9"
    assert _event_session({"sessionID": "ses_1", "form": {"sessionID": "ses_9"}}) == "ses_1"
    assert _event_session({"form": {}}) is None
