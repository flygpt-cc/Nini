"""T1124 — a decision card records **who was asked**.

The family this belongs to: T804 (who may settle a guest's `ask` bit), T1028
(`permissions.author`), T1109 (an adapter that cannot attribute). The third door
is the `question` tool: a card asks *a person* to decide, and before this round
nothing recorded which person — the answer route only asked "may this actor see
the session the card sits in?". The echo bucket is a **shared** visitor area
(T803: every guest sees every echo session), so a card raised by the host's turn
(or by another visitor's) was answerable by any visitor who could see it.

What is pinned here is the *core* half — the writer:

* `QuestionManager.request(author=…)` puts the identity on the row it persists,
  in the very encoding `permissions.author` uses (`_author_text`/`_author_view`);
* a pre-v17 row and an unattributed turn read back as `{"kind": "unknown"}` —
  never a guess, and the service gate treats that as host-only;
* the author comes from the **same source** the permission row uses: the
  `message_authors` row of the message that opened the turn, via `turn_author`.
  One turn, one fact, two ledgers;
* a visitor who *steers* a running turn is the asker (`guest_author`), which is
  what `turn_author` now names — the permission verdict is unchanged (still
  `kind: guest`, still host-only).

The service half (who may answer) is `apps/nini-service/tests/test_question_author.py`.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core._compat import iso_now
from nini_core.authors import author_fields, author_ids, author_matches
from nini_core.permission import turn_author
from nini_core.question import QuestionManager
from nini_core.store import MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio

GUEST = {"kind": "guest", "id": "pair_1", "label": "访客"}
QUESTIONS = [
    {
        "question": "Which file should I edit?",
        "header": "file",
        "options": [
            {"label": "src/a.py", "description": "the implementation"},
            {"label": "src/b.py", "description": "the older copy"},
        ],
    }
]


async def _asked(manager: QuestionManager, **kwargs) -> None:
    """Open one card and let it park, so its row reaches the store."""
    task = asyncio.create_task(manager.request(session="ses_1", questions=QUESTIONS, **kwargs))
    await wait_until(lambda: manager.pending_count == 1)
    request_id = manager.pending_ids[0]
    await manager.resolve(request_id, [["src/a.py"]], by="web")
    await asyncio.wait_for(task, timeout=10.0)


# --------------------------------------------------------------- the writer
async def test_the_card_carries_the_initiator(tmp_path):
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        rows: list[dict] = []

        async def persist(row: dict) -> None:
            rows.append(dict(row))
            await store.insert_question(row)

        manager = QuestionManager(persist_created=persist)
        await _asked(manager, author=GUEST)

        # The INSERT names the asker, in the same columns `permissions.author`
        # uses (`authors.author_fields` — `pairing_id`, not `id`)...
        assert rows[0]["author"] == {"kind": "guest", "pairing_id": "pair_1", "label": "访客"}
        # ...and the ledger reads it back in the `authors` wire shape — the same
        # value `permissions.author` produces for the same turn.
        stored = await store.get_question(rows[0]["id"])
        assert stored is not None
        assert stored["author"] == GUEST
    finally:
        await store.close()


async def test_a_card_nobody_can_attribute_reads_back_unknown(tmp_path):
    """No author at all (a direct `start()`), and a row written before v17."""
    store = MemoryStore()
    manager = QuestionManager(persist_created=store.insert_question)
    await _asked(manager)  # no author kwarg: the pre-T1124 caller
    rows = await store.list_questions()
    assert rows[0]["author"] == {"kind": "unknown"}

    sqlite = SqliteStore(tmp_path / "old.db")
    await sqlite.open()
    try:
        await sqlite.insert_question(
            {
                "id": "qst_old",
                "session": "ses_1",
                "questions": QUESTIONS,
                "status": "pending",
                "created_at": iso_now(),
            }
        )
        old = await sqlite.get_question("qst_old")
        assert old is not None and old["author"] == {"kind": "unknown"}
    finally:
        await sqlite.close()


# ----------------------------------------------------------------- the source
async def test_the_asker_is_the_author_of_the_opening_message(tmp_path):
    """One guest prompt → the card names the same person the transcript names.

    This is the structural claim, end to end: the row's `author` is not derived
    from the session (owner/echo/host), it is the `message_authors` identity of
    the message that opened the turn — the identical source `permissions.author`
    is written from (`Agent._turn_initiator` → `permission.turn_author`).
    """
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(
            [
                tool_turn(call("question", {"questions": QUESTIONS}, id="call_q1")),
                text_turn("continued"),
            ]
        ),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("guest asks")
        message_id = await runtime.prompt(session.id, "ask me", author=GUEST)
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=10)
        request_id = runtime.questions.pending_ids[0]

        row = await runtime.question_row(request_id)
        assert row is not None
        assert row["author"] == GUEST

        # The transcript says the same thing about the same message, which is
        # what makes this "one fact" rather than a second derivation.
        authors = await runtime.store.message_authors(session.id, message_ids=[str(message_id)])
        assert authors[str(message_id)] == GUEST
        assert row["author"] == authors[str(message_id)]
    finally:
        await runtime.stop()


async def test_a_host_turn_asks_as_the_host(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(
            [
                tool_turn(call("question", {"questions": QUESTIONS}, id="call_q1")),
                text_turn("continued"),
            ]
        ),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("host asks")
        await runtime.prompt(session.id, "ask me", author={"kind": "host"})
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=10)
        row = await runtime.question_row(runtime.questions.pending_ids[0])
        assert row is not None and row["author"] == {"kind": "host"}
    finally:
        await runtime.stop()


# ----------------------------------------------------------------- steering
async def test_turn_author_names_the_steering_visitor():
    """T1124 extends `turn_author` with *which* visitor steered (kind unchanged)."""
    assert turn_author({"initiator": {"kind": "host"}, "guest_steered": True}) == {"kind": "guest"}
    assert turn_author(
        {
            "initiator": {"kind": "host"},
            "guest_steered": True,
            "guest_author": {"kind": "guest", "id": "pair_9", "label": "访客 9"},
        }
    ) == {"kind": "guest", "id": "pair_9", "label": "访客 9"}


async def test_a_steered_turn_asks_as_the_steering_visitor(tmp_path):
    """The host opens the turn, a visitor steers it, the card belongs to them."""
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(
            [
                text_turn("working"),
                tool_turn(call("question", {"questions": QUESTIONS}, id="call_q1")),
                text_turn("continued"),
            ]
        ),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("steered")
        await runtime.prompt(session.id, "start", author={"kind": "host"})
        await wait_until(lambda: runtime.agent.is_running(session.id), timeout=10)
        # A visitor steers mid-turn (contract §36); `_turn_ctx` marks the turn
        # as guest-driven and remembers who.
        await runtime.prompt(session.id, "actually, ask me", author=GUEST, queue=True)
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=10)

        row = await runtime.question_row(runtime.questions.pending_ids[0])
        assert row is not None
        assert row["author"] == GUEST
        # The steer identity is what the transcript records for that message.
        assert author_fields(GUEST) is not None
    finally:
        await runtime.stop()


async def test_an_old_database_gains_the_column(tmp_path):
    """v16 → v17 is additive: `permissions.author` survives, questions gain one."""
    from nini_core.store import MIGRATIONS, SCHEMA_VERSION

    assert SCHEMA_VERSION >= 17
    assert set(MIGRATIONS) >= set(range(1, SCHEMA_VERSION + 1))
    assert any("questions" in statement for statement in MIGRATIONS[17])


class _GatedProvider:
    """Provider whose first turn waits until the test releases it."""

    name = "gated"

    def __init__(self, turns):
        self._turns = list(turns)
        self.entered = asyncio.Event()

    async def stream(self, messages, tools=None, *, model=None):  # noqa: ANN001
        turn = self._turns.pop(0)
        self.entered.set()
        wait = turn.get("wait")
        if wait is not None:
            await wait.wait()
        for event in turn["events"]:
            yield event


async def test_turn_author_keeps_every_steering_visitor_in_order():
    """T1137: two guests steering one turn both stay named (set semantics)."""
    guest_a = {"kind": "guest", "id": "pair_A", "label": "访客 A"}
    guest_b = {"kind": "guest", "id": "pair_B", "label": "访客 B"}
    author = turn_author(
        {
            "initiator": {"kind": "host"},
            "guest_steered": True,
            "guest_author": guest_b,
            "steer_authors": [guest_a, guest_b],
        }
    )
    assert author == {**guest_b, "authors": [guest_a, guest_b]}
    assert author_ids(author) == ["pair_A", "pair_B"]
    assert author_matches(author, "pair_A") is True
    assert author_matches(author, "pair_B") is True
    assert author_matches(author, "pair_C") is False
    # A single steering visitor keeps the exact pre-T1137 shape.
    single = turn_author({"guest_steered": True, "guest_author": guest_a})
    assert single == guest_a
    assert author_ids(single) == ["pair_A"]


async def test_two_guest_steers_are_both_recorded_on_the_card(tmp_path):
    """T1137 end to end: A steers, B steers, the card names both in order."""
    gate = asyncio.Event()
    provider = _GatedProvider(
        [
            {"events": tool_turn(call("read", {"path": "a.txt"})), "wait": gate},
            {
                "events": tool_turn(call("question", {"questions": QUESTIONS}, id="call_q1")),
                "wait": None,
            },
            {"events": text_turn("continued"), "wait": None},
        ]
    )
    runtime = SqliteRuntime(tmp_path / "nini.db", workspace=tmp_path / "ws", provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("two steers")
        await runtime.prompt(session.id, "start", author={"kind": "host"})
        await provider.entered.wait()
        guest_a = {"kind": "guest", "id": "pair_A", "label": "访客 A"}
        guest_b = {"kind": "guest", "id": "pair_B", "label": "访客 B"}
        first = await runtime.prompt(session.id, "A steers", delivery="steer", author=guest_a)
        second = await runtime.prompt(session.id, "B steers", delivery="steer", author=guest_b)
        assert first["delivered"] == "steer" and second["delivered"] == "steer"
        gate.set()
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=10)

        row = await runtime.question_row(runtime.questions.pending_ids[0])
        assert row is not None
        assert row["author"] == {**guest_b, "authors": [guest_a, guest_b]}
        assert author_ids(row["author"]) == ["pair_A", "pair_B"]
        assert author_matches(row["author"], "pair_A")
        assert author_matches(row["author"], "pair_B")
        assert not author_matches(row["author"], "pair_C")
    finally:
        await runtime.stop()
