"""T1124 — who may answer a decision card.

The reachable defect this closes, proven over the real guest door
(`rpc.handle_rpc` with a guest actor — the exact path a relayed client takes):

* the echo bucket is a **shared** visitor area (T803), so guest B can see a card
  guest A's turn asked — and used to settle it (`POST /api/questions/{id}`
  checked only `scope.may_see(session)`);
* the same held for a card the **host's** turn asked in a session both see.

The rule now: the card belongs to the initiator of the turn that asked
(`questions.author`, written from `permission.turn_author` — the same source as
`permissions.author`), and the host may answer anything. Nobody else.

What is pinned here:

1. the refusals, with their error code, and the card left *pending*;
2. the legitimate answers (the asker itself, the host);
3. the fail-closed branch: a card nobody can attribute is the host's;
4. the structural claim — the route's verdict **is** `approvals.may_answer_question`
   (patching that one function flips the route, and the route has no second copy
   of the identity comparison).
"""

from __future__ import annotations

import asyncio
import json
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from nini_service import approvals as approvals_mod
from nini_service import routes as routes_mod
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import ALLOW
from nini_service.relay import RelayClient
from nini_service.rpc import handle_rpc
from nini_service.runtime_stub import MemoryRuntime
from nini_service.scope import SessionScope

CODE_A = "AAAAA-BBBBB"
CODE_B = "CCCCC-DDDDD"

QUESTIONS = [
    {
        "question": "Which approach?",
        "header": "approach",
        "options": [
            {"label": "Option A", "description": "the first one"},
            {"label": "Option B", "description": "the second one"},
        ],
    }
]


# ------------------------------------------------------------------ harness
@asynccontextmanager
async def cards(workspace: Path, home: Path) -> Any:
    """A real relay client (so pairing ids exist) + two guests + one echo session.

    `remember_code` is what mints the pairing entry, exactly like `nini pair`
    does — the *stable id* on the entry is the identity both `message_authors`
    and the answer gate compare, so the fixture must go through it rather than
    inventing ids.
    """
    from test_relay import FakeConnector, relay_config

    connector = FakeConnector()
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    runtime = MemoryRuntime(workspace=workspace)
    client = RelayClient(
        settings,
        relay_config(),
        connect=connector,
        backoff=(0.01, 0.02),
        resume_grace=0.05,
        timeout=2.0,
    )
    entry_a = client.remember_code(CODE_A)
    entry_b = client.remember_code(CODE_B)
    app = create_app(settings=settings, runtime=runtime, relay=client)
    async with app.router.lifespan_context(app):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not client.connected:
            await asyncio.sleep(0.01)
        # The shipped default already allows a conversation; `sessions.create`
        # is what a visitor needs to open a *turn of its own* (T803 turned it
        # off by default — this fixture is not testing that bit).
        app.state.guest_policy.apply(default={"sessions.create": ALLOW})

        guest_a = {"kind": "guest", "code_id": entry_a.code_sha256, "channel": "ch-a"}
        guest_b = {"kind": "guest", "code_id": entry_b.code_sha256, "channel": "ch-b"}
        # Guest A's own session, filed in the shared echo bucket (visible to B).
        session = await runtime.create_session(
            "visitor A", project_marker="echo", owner_code_id=entry_a.code_sha256
        )
        yield {
            "app": app,
            "runtime": runtime,
            "session": session.id,
            "a": guest_a,
            "b": guest_b,
            "id_a": entry_a.id,
            "id_b": entry_b.id,
        }


async def rpc(
    state: dict[str, Any], actor: dict[str, Any] | None, method: str, path: str, body: Any = None
) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": "t1124", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return await handle_rpc(state["app"], frame, actor)


def _card(state: dict[str, Any], *, author: Any) -> Any:
    """A pending card in the shared session, asked by `author` (wire shape)."""
    return state["runtime"].create_question(
        state["session"], QUESTIONS, tool_call_id="call_q", author=author
    )


async def _pending(state: dict[str, Any], card: Any) -> bool:
    rows = await state["runtime"].list_questions(state["session"])
    return any(row["id"] == card.id for row in rows)


# ------------------------------------------------------------------ refusals
def test_another_visitor_cannot_answer_a_visitors_card(workspace: Path, tmp_path: Path) -> None:
    """Guest B sees the shared session — that is not permission to decide for A."""

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(
                state, author={"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            )
            # B really can see it (the echo bucket is shared) — the leak was
            # *answering*, not listing.
            listed = await rpc(
                state, state["b"], "GET", f"/api/questions?session={state['session']}"
            )
            assert listed["status"] == 200, listed
            assert [item["id"] for item in listed["body"]["questions"]] == [card.id]

            refused = await rpc(
                state,
                state["b"],
                "POST",
                f"/api/questions/{card.id}",
                {"answers": [["Option B"]], "by": "web"},
            )
            assert refused["status"] == 403, refused
            assert refused["body"]["code"] == "question_not_yours", refused
            assert refused["body"]["request_id"] == card.id, refused
            # A refusal must not have answered anything.
            assert await _pending(state, card)

    asyncio.run(scenario())


def test_a_visitor_cannot_answer_the_hosts_card_in_a_shared_session(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(state, author={"kind": "host"})
            refused = await rpc(
                state,
                state["a"],
                "POST",
                f"/api/questions/{card.id}",
                {"answers": [["Option A"]], "by": "web"},
            )
            assert refused["status"] == 403, refused
            assert refused["body"]["code"] == "question_not_yours"
            assert await _pending(state, card)

    asyncio.run(scenario())


def test_a_card_nobody_can_attribute_is_the_hosts(workspace: Path, tmp_path: Path) -> None:
    """A pre-v17 row / an adapter with no ledger: fail closed, never "any visitor"."""

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(state, author=None)
            for actor in (state["a"], state["b"]):
                refused = await rpc(
                    state,
                    actor,
                    "POST",
                    f"/api/questions/{card.id}",
                    {"answers": [["Option A"]], "by": "web"},
                )
                assert refused["status"] == 403, refused
                assert refused["body"]["code"] == "question_not_yours"
            assert await _pending(state, card)

    asyncio.run(scenario())


def test_the_answer_gates_before_the_no_channel_reason(workspace: Path, tmp_path: Path) -> None:
    """`reason=no_channel` is still an answer — it may not skip the gate."""

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(
                state, author={"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            )
            refused = await rpc(
                state,
                state["b"],
                "POST",
                f"/api/questions/{card.id}",
                {"answers": [[]], "by": "cli", "reason": "no_channel"},
            )
            assert refused["status"] == 403, refused
            assert refused["body"]["code"] == "question_not_yours"
            assert await _pending(state, card)

    asyncio.run(scenario())


# ------------------------------------------------------------------- allows
def test_the_asker_answers_its_own_card(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(
                state, author={"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            )
            answered = await rpc(
                state,
                state["a"],
                "POST",
                f"/api/questions/{card.id}",
                {"answers": [["Option A"]], "by": "web"},
            )
            assert answered["status"] == 200, answered
            assert answered["body"]["status"] == "resolved"
            assert answered["body"]["answers"] == [["Option A"]]
            assert not await _pending(state, card)

    asyncio.run(scenario())


def test_the_host_answers_anything(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            for author in (
                {"kind": "host"},
                {"kind": "guest", "id": state["id_a"], "label": "访客 A"},
                None,
            ):
                card = await _card(state, author=author)
                answered = await rpc(
                    state,
                    None,
                    "POST",
                    f"/api/questions/{card.id}",
                    {"answers": [["x"]], "by": "web"},
                )
                assert answered["status"] == 200, (author, answered)

    asyncio.run(scenario())


# --------------------------------------------------------------- structure
def test_the_route_has_no_second_copy_of_the_rule(workspace: Path, tmp_path: Path) -> None:
    """The structural assertion: one definition, used by the route.

    Two things are checked. (1) `routes` holds the *same function object* the
    module defines — not a re-implementation. (2) Replacing that one function
    with `False` flips the route even for the asker's own card, which can only
    happen if the route's verdict comes from it.
    """

    async def scenario() -> None:
        assert routes_mod.approvals_mod is approvals_mod
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(
                state, author={"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            )
            original = approvals_mod.may_answer_question
            approvals_mod.may_answer_question = lambda *a, **k: False
            try:
                refused = await rpc(
                    state,
                    state["a"],
                    "POST",
                    f"/api/questions/{card.id}",
                    {"answers": [["Option A"]], "by": "web"},
                )
            finally:
                approvals_mod.may_answer_question = original
            assert refused["status"] == 403, refused
            assert refused["body"]["code"] == "question_not_yours"
            # ...and with the real function back, the same call succeeds.
            answered = await rpc(
                state,
                state["a"],
                "POST",
                f"/api/questions/{card.id}",
                {"answers": [["Option A"]], "by": "web"},
            )
            assert answered["status"] == 200, answered

    asyncio.run(scenario())


def test_the_gate_reads_the_row_not_the_actor(workspace: Path, tmp_path: Path) -> None:
    """Flip the *row's* author and the verdict follows — the ledger is the input."""

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(
                state, author={"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            )
            row = await state["runtime"].question_row(card.id)
            assert row is not None
            assert row["author"] == {"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            # Now the same caller is judged against a row that names B.
            assert not approvals_mod.may_answer_question(
                {**row, "author": {"kind": "guest", "id": state["id_b"]}},
                state["a"],
                identity=state["id_a"],
            )
            assert approvals_mod.may_answer_question(row, state["a"], identity=state["id_a"])
            assert approvals_mod.may_answer_question(row, None, identity=None)

    asyncio.run(scenario())


def test_the_wire_never_carries_the_author(workspace: Path, tmp_path: Path) -> None:
    """`questions.author` is a gate input, not session data — `_question_payload`
    still whitelists the six §40 keys, so no visitor learns another's pairing id."""

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(
                state, author={"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            )
            listed = await rpc(
                state, state["b"], "GET", f"/api/questions?session={state['session']}"
            )
            assert listed["status"] == 200, listed
            item = listed["body"]["questions"][0]
            assert set(item) == {
                "id",
                "session",
                "tool_call_id",
                "created_at",
                "expires_at",
                "questions",
            }
            assert state["id_a"] not in json.dumps(item)
            assert card.id == item["id"]

    asyncio.run(scenario())


# ------------------------------------------------------------------ T1361
def test_question_requested_events_strip_author_at_the_service_boundary(
    workspace: Path, tmp_path: Path
) -> None:
    """The adapter echoes `author` for the answer gate, never for clients.

    The durable bus event keeps `QuestionRequest.author` so the service can
    attribute the card, but every `/ws` copy (host and guest) must have the
    field removed — otherwise a visitor would learn another's pairing id even
    though `GET /api/questions` already whitelists the six §40 keys.
    """

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            author = {"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            card = await _card(state, author=author)
            raw = {
                "type": "question.requested",
                "session": state["session"],
                "data": {
                    "request": {
                        "id": card.id,
                        "session": state["session"],
                        "tool_call_id": "call_1",
                        "created_at": "2026-12-22T00:00:00.000Z",
                        "expires_at": None,
                        "questions": QUESTIONS,
                        "author": author,
                    }
                },
            }
            for scope in (
                SessionScope(state["app"].state, None),
                SessionScope(state["app"].state, state["a"]),
            ):
                shaped = await scope.prepare(raw)
                assert shaped is not None
                assert "author" not in shaped["data"]["request"]
                assert shaped["data"]["request"]["id"] == card.id
                assert shaped["data"]["request"]["questions"] == QUESTIONS
            # The bus copy is untouched; only the per-connection copy is shaped.
            assert raw["data"]["request"]["author"] == author

    asyncio.run(scenario())


# ------------------------------------------------------------------ T1255
def test_a_multi_steer_card_is_answerable_by_every_steering_visitor(
    workspace: Path, tmp_path: Path
) -> None:
    """T1137: `authors` is a set for permission — the primary id is only last."""

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(
                state,
                author={
                    "kind": "guest",
                    "id": state["id_b"],
                    "label": "访客 B",
                    "authors": [
                        {"kind": "guest", "id": state["id_a"], "label": "访客 A"},
                        {"kind": "guest", "id": state["id_b"], "label": "访客 B"},
                    ],
                },
            )
            answered = await rpc(
                state,
                state["a"],
                "POST",
                f"/api/questions/{card.id}",
                {"answers": [["Option A"]], "by": "web"},
            )
            assert answered["status"] == 200, answered
            assert answered["body"]["status"] == "resolved", answered

    asyncio.run(scenario())


def test_question_events_are_delivered_only_to_the_asking_visitor(
    workspace: Path, tmp_path: Path
) -> None:
    """T1136: the echo bucket is shared, but a card nobody else can answer is
    not pushed to every guest's socket (no modal that can only 403)."""

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            card = await _card(
                state, author={"kind": "guest", "id": state["id_a"], "label": "访客 A"}
            )
            requested = {
                "type": "question.requested",
                "session": state["session"],
                "data": {"request": {"id": card.id}},
            }
            resolved = {
                "type": "question.resolved",
                "session": state["session"],
                "data": {"request_id": card.id},
            }
            scope_a = SessionScope(state["app"].state, state["a"])
            scope_b = SessionScope(state["app"].state, state["b"])
            host = SessionScope(state["app"].state, None)
            assert await scope_a.delivers(requested) is True
            assert await scope_a.delivers(resolved) is True
            assert await scope_b.delivers(requested) is False
            assert await scope_b.delivers(resolved) is False
            assert await scope_b.prepare(requested) is None
            assert await host.delivers(requested) is True

            # A host-asked card is never delivered to a visitor (they may not
            # answer it — T1124 — so pushing it is the same dead modal).
            host_card = await _card(state, author={"kind": "host"})
            host_event = {
                "type": "question.requested",
                "session": state["session"],
                "data": {"request": {"id": host_card.id}},
            }
            assert await scope_a.delivers(host_event) is False

            # Unattributed cards are host-only (fail closed).
            orphan = await _card(state, author=None)
            orphan_event = {
                "type": "question.requested",
                "session": state["session"],
                "data": {"request": {"id": orphan.id}},
            }
            assert await scope_a.delivers(orphan_event) is False

            # Multi-steer card: every steering visitor receives it.
            multi = await _card(
                state,
                author={
                    "kind": "guest",
                    "id": state["id_b"],
                    "label": "访客 B",
                    "authors": [
                        {"kind": "guest", "id": state["id_a"], "label": "访客 A"},
                        {"kind": "guest", "id": state["id_b"], "label": "访客 B"},
                    ],
                },
            )
            multi_event = {
                "type": "question.requested",
                "session": state["session"],
                "data": {"request": {"id": multi.id}},
            }
            assert await scope_a.delivers(multi_event) is True
            assert await scope_b.delivers(multi_event) is True

    asyncio.run(scenario())
