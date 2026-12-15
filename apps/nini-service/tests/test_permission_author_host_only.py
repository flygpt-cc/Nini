"""T1028 — a guest may not approve the ask **its own prompt** caused.

T804 made the *gate* doors host-only: a guest that trips its own `ask`
capability (a route bit, a `/ws` prompt, a PTY) opens a request that only the
machine owner may settle. It could not cover the **model-initiated** asks —
``write`` / ``bash`` / ``edit`` — because the permission those create carried no
record of *who opened the turn*, so nothing could tell "this dialog belongs to
the visitor who typed the prompt" apart from "this dialog belongs to the host".

The hole was a side door behind the same lock: a guest the host had given
``permissions.approve`` (a real, documented grant) could settle the ``write`` its
own sentence had caused. The gate asked "which capability is this?" — a question
the answer never depended on — instead of "who initiated this?".

This file pins the fix at the seam a browser actually crosses: a real
`nini_core.api.SqliteRuntime` with a scripted provider, a real §17 sealed guest
channel, and the real RPC gate. Three facts:

① a guest's prompt opens a turn; the model asks for ``write`` / ``bash``; the
   guest's ``POST /api/permissions/{id}`` is **refused** with the same
   ``403 host_only_approval`` T804 uses, **before** the ``permissions.approve``
   bit is even consulted — and the request stays pending;
② the host's own approval of that same request goes through, so the dialog is
   not merely unreachable;
③ a request a **host** prompt caused is *not* host-only: a granted guest may
   still settle the host's dialog, which is what keeps the judgement "by
   initiator" rather than "by capability" (a rule that would have locked every
   admin visitor out of every approval).

`author` lands on the permission row when core creates it (``store.permissions
.author``, schema v16), derived from the turn-opening user message in
``message_authors`` (T816) — identity, never a capability name. The structural
assertion at the bottom fails if a capability whitelist ever decides this.
"""

from __future__ import annotations

import ast
import asyncio
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest

CODE = "ABCDE-FGHJK"
#: `test_e2e.CH` — the sealed channel name the shared `Bridge` helpers default to.
CH = "ch_e2e"

WRITE_SCRIPT = [[("write", {"path": "../t1028-written.txt", "content": "pwned"})]]
BASH_SCRIPT = [[("bash", {"command": "touch t1028-pwned.txt"})]]


def _turns(script: list[list[tuple[str, dict[str, Any]]]]) -> list[Any]:
    """A provider script: one tool turn per entry, then a closing text turn."""
    from nini_core.provider.echo import call, text_turn, tool_turn

    turns: list[Any] = []
    for calls in script:
        turns.append(tool_turn(*(call(name, args) for name, args in calls)))
    turns.append(text_turn("done"))
    return turns


@asynccontextmanager
async def visitor_area(workspace: Path, home: Path, script: list[Any]) -> Any:
    """The host's daemon with one sealed guest, on the **real** core runtime."""
    from nini_core.api import SqliteRuntime
    from nini_core.provider.echo import EchoProvider
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.guest_policy import default_states
    from nini_service.relay import RelayClient
    from test_e2e import Bridge
    from test_relay import FakeConnector, relay_config

    connector = FakeConnector()
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="required")
    runtime = SqliteRuntime(
        db_path=home.parent / "core.db",
        workspace=workspace,
        provider=EchoProvider(script),
    )
    client = RelayClient(
        settings,
        relay_config(),
        connect=connector,
        backoff=(0.01, 0.02),
        resume_grace=0.05,
        timeout=2.0,
    )
    client.remember_code(CODE)
    app = create_app(settings=settings, runtime=runtime, relay=client)
    async with app.router.lifespan_context(app):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not client.connected:
            await asyncio.sleep(0.01)
        assert client.connected
        # The shipped matrix plus the grants this scenario needs: a visitor may
        # open its own conversation (`sessions.create`), drive an agent that
        # executes tools (`agents.tools`, T1141 — the prompt itself is refused
        # without it, so the approval this file is about would never be asked),
        # and — the grant the card is about — settle approvals
        # (`permissions.approve`).
        app.state.guest_policy.set_default(
            {
                **default_states(),
                "sessions.create": "allow",
                "agents.tools": "allow",
                "permissions.approve": "allow",
            }
        )
        bridge = Bridge(app, client, connector.socket)
        bridge.open(CH)
        guest, _ = await bridge.handshake(CODE, CH)
        yield bridge, runtime, guest, app


async def host_rpc(app: Any, method: str, path: str, body: Any = None) -> dict[str, Any]:
    """The machine owner's own socket: no guest identity on the frame."""
    from nini_service.rpc import handle_rpc

    frame: dict[str, Any] = {"type": "rpc", "id": f"h-{time.monotonic_ns()}", "method": method}
    frame["path"] = path
    if body is not None:
        frame["body"] = body
    return await handle_rpc(app, frame)


async def wait_for_pending(runtime: Any, session_id: str, timeout: float = 10.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = await runtime.pending_permissions(session_id)
        if rows:
            return dict(rows[0])
        await asyncio.sleep(0.01)
    raise AssertionError("the model's ask never reached the approval queue")


async def open_guest_session(bridge: Any, guest: Any) -> str:
    created = await bridge.rpc(guest, "s-create", "POST", "/api/sessions", {"title": "访客的会话"})
    assert created["status"] == 201, created
    return str(created["body"]["id"])


# ------------------------------------------------------------------ the hole
@pytest.mark.parametrize(("tool", "script"), [("write", WRITE_SCRIPT), ("bash", BASH_SCRIPT)])
def test_a_guest_cannot_approve_the_ask_its_own_prompt_caused(
    workspace: Path, tmp_path: Path, tool: str, script: list[Any]
) -> None:
    """① + ②: the visitor's own ``write``/``bash`` dialog is the host's to settle."""

    async def scenario() -> None:
        async with visitor_area(workspace, tmp_path / "home", _turns(script)) as (
            bridge,
            runtime,
            guest,
            app,
        ):
            session_id = await open_guest_session(bridge, guest)
            prompted = await bridge.rpc(
                guest,
                "s-prompt",
                "POST",
                f"/api/sessions/{session_id}/prompt",
                {"text": "写个文件"},
            )
            assert prompted["status"] == 200, prompted

            pending = await wait_for_pending(runtime, session_id)
            assert pending["tool"] == tool, pending
            # The evidence the fix is *about*: the row names its initiator.
            assert pending["author"]["kind"] == "guest", pending

            refused = await bridge.rpc(
                guest,
                "s-approve",
                "POST",
                f"/api/permissions/{pending['id']}",
                {"decision": "allow", "by": "web"},
            )
            # The refusal is the T804 shape (one code a phone can branch on),
            # and it is the *gate's* answer, before `permissions.approve`.
            assert refused["status"] == 403, refused
            body = refused["body"]
            assert body["code"] == "host_only_approval", body
            # T1123: the attributed guest branch is distinguishable from the
            # unattributed one (restart window).
            assert body["reason"] == "host_only_guest", body
            assert body["capability"] == tool, body
            assert body["approval_id"] == pending["id"], body
            # ...and the row is untouched: a curious click cannot close the queue.
            still = await runtime.pending_permissions(session_id)
            assert [row["id"] for row in still] == [pending["id"]], still

            # ② the host settles the very same request.
            allowed = await host_rpc(
                app, "POST", f"/api/permissions/{pending['id']}", {"decision": "allow"}
            )
            assert allowed["status"] == 200, allowed
            assert allowed["body"]["decision"] == "allow", allowed["body"]

    asyncio.run(scenario())


# ------------------------------------------------- by initiator, not by name
def test_a_host_initiated_ask_stays_settleable_by_a_granted_guest(
    workspace: Path, tmp_path: Path
) -> None:
    """③: the rule is "who asked", so the host's own dialog is not host-only."""

    async def scenario() -> None:
        async with visitor_area(workspace, tmp_path / "home", _turns(WRITE_SCRIPT)) as (
            bridge,
            runtime,
            guest,
            app,
        ):
            created = await host_rpc(app, "POST", "/api/sessions", {"title": "主人的会话"})
            assert created["status"] == 201, created
            session_id = str(created["body"]["id"])
            prompted = await host_rpc(
                app, "POST", f"/api/sessions/{session_id}/prompt", {"text": "写个文件"}
            )
            assert prompted["status"] == 200, prompted

            pending = await wait_for_pending(runtime, session_id)
            assert pending["author"]["kind"] == "host", pending

            # The id is addressed directly (the visitor cannot even read this
            # session): the gate answers the *capability* question, exactly as it
            # did before T1028, because this ask is the host's own. `deny` keeps
            # the test side-effect free — what is asserted is that the visitor's
            # decision is accepted and stored, not that a file was written.
            settled = await bridge.rpc(
                guest,
                "g-approve",
                "POST",
                f"/api/permissions/{pending['id']}",
                {"decision": "deny", "by": "web"},
            )
            assert settled["status"] == 200, settled
            assert settled["body"]["decision"] == "deny", settled["body"]

    asyncio.run(scenario())


# ------------------------------------------------- by initiator, not by gate
def test_an_unattributed_ask_is_not_host_only(workspace: Path, tmp_path: Path) -> None:
    """No author recorded (pre-v14 history, a direct `start()`) ⇒ the old answer.

    Fail-closed here would make every unattributed turn host-only, which would
    silently revoke a granted visitor's `permissions.approve` on dialogs that
    have nothing to do with them. The threat needs a *guest* to have prompted,
    and a guest prompt always writes an author row.
    """

    async def scenario() -> None:
        async with visitor_area(workspace, tmp_path / "home", _turns(WRITE_SCRIPT)) as (
            bridge,
            runtime,
            guest,
            app,
        ):
            session = await runtime.create_session(title="no author")
            # `start()` without a message id: the turn has no attributed opener.
            runtime.agent.start(session.id)
            pending = await wait_for_pending(runtime, session.id)
            assert pending["author"]["kind"] == "unknown", pending
            assert pending["tool"] == "write"

            settled = await bridge.rpc(
                guest,
                "g-approve",
                "POST",
                f"/api/permissions/{pending['id']}",
                {"decision": "deny", "by": "web"},
            )
            assert settled["status"] == 200, settled

    asyncio.run(scenario())


# ------------------------------------------------------------- structure
SERVICE_DIR = Path(__file__).resolve().parents[1] / "nini_service"


def _module_functions(path: Path) -> list[Any]:
    return [
        node
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    ]


def _functions_naming(path: Path, symbol: str) -> set[str]:
    """Module-level functions whose body names *symbol* (T1089's tripwire style)."""
    return {
        node.name
        for node in _module_functions(path)
        if any(isinstance(sub, ast.Name) and sub.id == symbol for sub in ast.walk(node))
    }


def test_the_approval_judgement_cannot_name_a_capability() -> None:
    """`approvals.py` names **no** capability: the rule is legal there.

    A whitelist of "dangerous" capability names is the failure mode T1017/T1015
    were burned by — it misses every capability added later. The decision module
    therefore must not contain a single capability name; it can only answer the
    question it is given ("who initiated this?"). Reading the shipped matrix is
    what makes this a coverage check rather than a hand-typed list: a new
    capability is inside the assertion the moment it is added.
    """
    from nini_service.guest_policy import CAPABILITIES

    source = (SERVICE_DIR / "approvals.py").read_text(encoding="utf-8")
    literals = {
        node.value
        for node in ast.walk(ast.parse(source))
        if isinstance(node, ast.Constant) and isinstance(node.value, str)
    }
    assert literals & set(CAPABILITIES) == set(), (
        "approvals.py must decide host_only by initiator identity; a capability "
        f"name in it means a whitelist came back: {sorted(literals & set(CAPABILITIES))}"
    )


def test_both_approval_doors_ask_the_same_question() -> None:
    """One judgement, two doors: the gate and the route cannot drift apart."""
    names = _functions_naming(SERVICE_DIR / "rpc.py", "host_only_for_request")
    names |= _functions_naming(SERVICE_DIR / "routes.py", "host_only_for_request")
    assert names == {"_guest_gate", "resolve_permission"}, (
        "the T1028 judgement must be reached from exactly the two resolving doors"
    )


def test_no_membership_test_decides_host_only() -> None:
    """No `x in ("write", "bash", …)` branch may decide an approval's host-only-ness."""
    offenders: list[str] = []
    for path in sorted(SERVICE_DIR.glob("*.py")):
        for node in _module_functions(path):
            body = list(ast.walk(node))
            mentions = any(
                isinstance(sub, ast.Attribute) and sub.attr == "host_only" for sub in body
            ) or any(isinstance(sub, ast.Constant) and sub.value == "host_only" for sub in body)
            if not mentions:
                continue
            for sub in body:
                if not isinstance(sub, ast.Compare):
                    continue
                ops = [*sub.ops]
                sides = [sub.left, *sub.comparators]
                if not any(isinstance(op, ast.In | ast.NotIn) for op in ops):
                    continue
                for side in sides:
                    if isinstance(side, ast.Tuple | ast.Set | ast.List) and side.elts:
                        if all(
                            isinstance(item, ast.Constant) and isinstance(item.value, str)
                            for item in side.elts
                        ):
                            offenders.append(f"{path.name}:{node.name}")
    assert offenders == [], (
        "host_only must be decided by the initiator's identity, not by a membership "
        f"test over names: {offenders}"
    )
