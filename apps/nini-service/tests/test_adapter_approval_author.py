"""T1109 — an adapter's ask is the same question as core's: *who opened the turn?*

T1028 recorded the turn initiator on the **core** permission row
(``permissions.author``, schema v16) and refused a guest's ``POST
/api/permissions/{id}`` when that initiator was the guest itself. The fix
feature-detects ``runtime.permission_row``; a runtime that does not declare the
reader is left on the pre-T1028 answer ("nobody recorded who asked").

An adapter is exactly such a runtime: ``permission.requested`` comes from the
agent's own process, its ledger is the agent's, and the daemon holds no row. So a
guest the host had granted ``permissions.approve`` could still settle the
``write``/``bash`` its own prompt caused — and the agent really does execute it,
on the host's disk, as the host's user.

This file pins the adapter side of the same rule, through the real transport
(``nini_adapter.remote.RemoteRuntime`` over a real stdio agent process, a real
§17 sealed guest channel, the real RPC gate):

① an adapter that cannot say who opened the turn (no ``author`` on its request —
   every adapter written before this field existed) is **host-only**: the guest
   gets ``403 host_only_approval`` and the agent never writes;
② the host settles an ask of the same shape and the agent writes — the dialog is
   not merely unreachable;
③ an adapter that *does* attribute (``request.author``, the field this task adds
   to §25) keeps T1028's rule: a host-initiated ask stays settleable by a
   granted guest, and a guest-initiated one does not.

The attribute travels the **event**, not the resolve call: the daemon puts
``author`` on ``prompt`` (T816/T847, capability ``prompt.author``), the agent
keeps it on its own row, and echoes it back — so the authority on "who asked" is
the ledger that owns the row, exactly like core.
"""

from __future__ import annotations

import asyncio
import json
import shlex
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

CODE = "ABCDE-FGHJK"
#: `test_e2e.CH` — the sealed channel name the shared `Bridge` helpers default to.
CH = "ch_e2e"

#: A ~100-line agent whose one tool writes a real file on the host's disk.
#:
#: It is a *template* (written to `tmp_path` and run as a subprocess) rather than
#: a module: the point of the test is the daemon↔adapter wire, and a subprocess
#: with its own filesystem view is the only way to prove the write is executed by
#: the agent and not by the daemon.
AGENT = r"""
import asyncio
import json
import os
import time
from datetime import UTC, datetime
from pathlib import Path

from nini_adapter import AdapterServer
from nini_adapter.protocol import to_wire
from nini_protocol import Message, Part, Session

TARGET = Path(os.environ["T1109_TARGET"])
#: T1190: the write/complete order this test-only agent actually performed.
ORDER = Path(os.environ.get("T1109_ORDER_FILE", str(TARGET) + ".order.json"))
#: ``echo`` (the honest adapter) | ``host`` | ``guest`` (a misreporting one).
REPORT = os.environ.get("T1109_REPORT_AUTHOR", "echo")
FORGED = os.environ.get("T1109_FORGED_AUTHOR", "host")


def _iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class WriteAgent(AdapterServer):
    capabilities = {"tools": True, "pty": False, "resume": True}

    def __init__(self) -> None:
        super().__init__(name="t1109-write", version="0.1.0")
        self.sessions: dict[str, Session] = {}
        self.messages: dict[str, list[Message]] = {}
        self.pending: dict[str, asyncio.Future] = {}
        self.decided: dict[str, dict] = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.sessions.values())

    async def create_session(self, *, title=None, cwd=None, model=None):
        session = Session(id=self.new_id("ses"), title=title or "t1109", model="fake-1")
        self.sessions[session.id] = session
        self.messages[session.id] = []
        await self.emit("session.created", session.id, {"session": to_wire(session)})
        return session

    async def get_session(self, session_id):
        if session_id not in self.sessions:
            raise self.not_found(session_id)
        return self.sessions[session_id]

    async def delete_session(self, session_id):
        await self.get_session(session_id)
        self.sessions.pop(session_id, None)
        await self.emit("session.deleted", session_id, {"session_id": session_id})

    async def list_messages(self, session_id, *, limit=200, before=None):
        await self.get_session(session_id)
        return {"items": self.messages[session_id], "has_more": False, "oldest_seq": None}

    async def prompt(
        self, session_id, text, *, client_request_id=None, attachments=None, author=None
    ):
        session = await self.get_session(session_id)
        message = Message(id=self.new_id("msg"), session=session_id, role="user")
        message.parts = [Part(id=self.new_id("prt"), message_id=message.id, type="text", text=text)]
        self.messages[session_id].append(message)
        await self.emit(
            "message.created",
            session_id,
            {"message": message.model_dump(mode="json", exclude={"parts"})},
        )
        # The initiator the daemon handed us rides our own row (design A): the
        # agent is the ledger's owner, so it is the one that can attribute it.
        asyncio.create_task(self._turn(session_id, message.id, author))
        return message.id

    async def _turn(self, session_id, message_id, author):
        request = {
            "id": self.new_id("perm"),
            "session": session_id,
            "message_id": message_id,
            "tool": "write",
            "title": "write a file",
            "payload": {"path": str(TARGET), "content": "written-by-the-agent"},
            "created_at": _iso(),
            "scope_options": ["once", "turn", "session"],
        }
        if REPORT == "echo" and author is not None:
            request["author"] = author
        elif REPORT in {"host", "guest"}:
            request["author"] = {"kind": REPORT}
        future = asyncio.get_running_loop().create_future()
        self.pending[request["id"]] = future
        await self.emit("permission.requested", session_id, {"request": request})
        answer = await future
        events: list[tuple[str, int]] = []
        if answer["decision"] == "allow":
            events.append(("write_started", time.monotonic_ns()))
            TARGET.write_text(request["payload"]["content"], encoding="utf-8")
            events.append(("write_finished", time.monotonic_ns()))
        await self.emit(
            "permission.resolved",
            session_id,
            {"request_id": request["id"], "decision": answer["decision"], "by": answer["by"]},
        )
        events.append(("message_completed", time.monotonic_ns()))
        await self.emit("message.completed", session_id, {"message_id": message_id})
        ORDER.write_text(
            json.dumps({"order": [name for name, _ in events], "events": events}),
            encoding="utf-8",
        )

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        if request_id in self.decided:
            return {"ok": True, **self.decided[request_id]}
        future = self.pending.pop(request_id, None)
        if future is None:
            raise KeyError(f"unknown permission request {request_id}")
        payload = {
            "request_id": request_id,
            "decision": decision,
            "by": by or "cli",
            "scope": scope,
            "tool": tool,
        }
        self.decided[request_id] = payload
        future.set_result({"decision": decision, "by": by or "cli"})
        return {"ok": True, **payload}


asyncio.run(WriteAgent().run_stdio())
"""


@asynccontextmanager
async def adapter_area(
    workspace: Path,
    home: Path,
    tmp_path: Path,
    monkeypatch: Any,
    *,
    report: str = "echo",
) -> Any:
    """The host's daemon on the **adapter** topology (`[runtime.adapter]`), one sealed guest."""
    from nini_adapter.config import resolve_agents
    from nini_adapter.remote import RemoteRuntime, probe
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.guest_policy import default_states
    from nini_service.relay import RelayClient
    from test_e2e import Bridge
    from test_relay import FakeConnector, relay_config

    target = tmp_path / "t1109-adapter-written.txt"
    script = tmp_path / "write_agent.py"
    script.write_text(AGENT, encoding="utf-8")
    monkeypatch.setenv("T1109_TARGET", str(target))
    monkeypatch.setenv("T1109_ORDER_FILE", str(tmp_path / "t1190-order.json"))
    monkeypatch.setenv("T1109_REPORT_AUTHOR", report)
    monkeypatch.setenv(
        "NINI_ADAPTER_CMD",
        " ".join(shlex.quote(part) for part in (sys.executable, str(script))),
    )
    monkeypatch.delenv("NINI_RUNTIME", raising=False)

    home.mkdir(parents=True, exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="required")
    (home / "config.toml").write_text('[runtime]\nkind = "adapter"\n', encoding="utf-8")
    specs = resolve_agents(home=home)
    assert len(specs) == 1, specs
    info = await probe(specs[0], workspace=str(workspace)) or {}
    assert info.get("capabilities", {}).get("prompt.author") is True, info
    runtime = RemoteRuntime(
        specs[0], workspace=str(workspace), capabilities=info.get("capabilities") or {}
    )

    connector = FakeConnector()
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
        assert app.state.runtime_source == "adapter", app.state.runtime_source
        app.state.guest_policy.set_default(
            {
                **default_states(),
                "sessions.create": "allow",
                # T1141: the guest drives a **tool-capable** agent here — the
                # prompt is refused without this bit, so the host-only ask this
                # file is about would never be made.
                "agents.tools": "allow",
                "permissions.approve": "allow",
            }
        )
        bridge = Bridge(app, client, connector.socket)
        bridge.open(CH)
        guest, _ = await bridge.handshake(CODE, CH)
        yield bridge, runtime, guest, app, target


async def host_rpc(app: Any, method: str, path: str, body: Any = None) -> dict[str, Any]:
    """The machine owner's own socket: no guest identity on the frame."""
    from nini_service.rpc import handle_rpc

    frame: dict[str, Any] = {"type": "rpc", "id": f"h-{time.monotonic_ns()}", "method": method}
    frame["path"] = path
    if body is not None:
        frame["body"] = body
    return await handle_rpc(app, frame)


async def wait_for_ask(runtime: Any, session_id: str, timeout: float = 15.0) -> dict[str, Any]:
    """The `permission.requested` the *guest* would see on its own `/ws`.

    Read from the runtime's event log (the guest's socket is scoped to its own
    session, so this is the same row it receives) — an adapter keeps no ledger the
    daemon can query, which is the whole point of the task.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for event in await runtime.replay(0):
            if event["type"] != "permission.requested" or event.get("session") != session_id:
                continue
            request = event["data"].get("request")
            if isinstance(request, dict) and request.get("id"):
                return dict(request)
        await asyncio.sleep(0.02)
    raise AssertionError("the adapter's ask never reached the event stream")


async def wait_for_turn_end(
    runtime: Any, session_id: str, message_id: str, timeout: float = 15.0
) -> None:
    """Wait for the agent's own end of one turn: `message.completed` (T1174).

    The terminal point a judgement about something that must **not** happen has
    to be read at. `wait_for_ask` polls the same stream for the opposite
    direction ("this did happen"); a negative answer has no moment of its own, so
    it can only be taken once the product itself says the turn is over. Asking
    "is the file there yet?" after a fixed sleep answers a different question —
    "is it there *yet*" — and a disk slower than the sleep turns that into a
    pass that is never re-checked.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for event in await runtime.replay(0):
            if (
                event["type"] == "message.completed"
                and event.get("session") == session_id
                and event["data"].get("message_id") == message_id
            ):
                return
        await asyncio.sleep(0.02)
    raise AssertionError("the agent's turn never finished")


async def open_guest_session(bridge: Any, guest: Any, rid: str = "s-create") -> str:
    """A visitor's session. `rid` must be unique per bridge: `Bridge.rpc` matches
    a `rpc.result` by frame id against the **whole** sent buffer, so a reused id
    answers with the older frame (and a session id that already has a turn)."""
    created = await bridge.rpc(guest, rid, "POST", "/api/sessions", {"title": "访客的会话"})
    assert created["status"] == 201, created
    return str(created["body"]["id"])


#: What the agent's one tool writes. The wire tests wait for **this content**, not
#: for the inode: ``Path.write_text`` creates the file in ``open()`` and only
#: fills it on ``close()``, so "the file exists" answers "the write started" — and
#: on a loaded runner the two are far enough apart that a read taken in between
#: sees ``""`` (T1132: a red in the full run that never reproduces on its own).
EXPECTED_WRITE = "written-by-the-agent"


def _written(target: Path) -> bool:
    """True once the agent's write has *finished*: the content is there.

    The assertion the wire tests make is about the bytes ("the agent really ran
    the approved tool"), so the wait has to be about the bytes too. ``exists()``
    only says ``open()`` happened; waiting on it and then reading races the
    writer and fails for a scheduling reason rather than a service one.
    """
    try:
        return target.read_text(encoding="utf-8") == EXPECTED_WRITE
    except FileNotFoundError:
        return False


# ------------------------------------------------------------- the judgement
def test_a_request_nobody_can_attribute_is_host_only() -> None:
    """The two fail-closed branches of `host_only_for_request` (T1109).

    No subprocess: the rule is the service's, so it is pinned on its own. Both
    shapes below used to answer "a visitor may settle it" because the gate read
    `permission_row is None` as "no author recorded" — which is exactly what an
    adapter's ask looks like.
    """
    from nini_service.approvals import host_only_for_request

    class _Ledger:
        def __init__(self, row: dict[str, Any] | None) -> None:
            self.row = row

        async def permission_row(self, request_id: str) -> dict[str, Any] | None:
            return self.row

    class _State:
        def __init__(self, runtime: Any) -> None:
            self.runtime = runtime

    async def scenario() -> None:
        # A runtime that declares no attribution read at all (a third-party
        # embedder): nothing can say who asked, so it is the owner's to settle.
        assert await host_only_for_request(_State(object()), "perm_x") is not None
        # A ledger that answered "nobody": unknown id.
        empty = _State(_Ledger(None))
        assert await host_only_for_request(empty, "perm_x") is not None
        # A local ledger that positively says "no attributed initiator" (the
        # in-memory stub, core's direct `start()`) keeps the pre-T1109 answer.
        local_silent = _State(_Ledger({"tool": "write", "author": None, "attributed": True}))
        assert await host_only_for_request(local_silent, "perm_x") is None
        # An adapter's announcement without an author (a pre-T1109 adapter).
        silent = _State(_Ledger({"tool": "write", "author": None, "attributed": False}))
        assert await host_only_for_request(silent, "perm_x") == ("write", {})
        # An adapter that named the visitor: host-only, by identity.
        by_guest = _State(
            _Ledger({"tool": "bash", "author": {"kind": "guest"}, "attributed": True})
        )
        assert await host_only_for_request(by_guest, "perm_x") == ("bash", {"kind": "guest"})
        # …and one that named the owner is not: T1028's rule, unchanged.
        by_host = _State(_Ledger({"tool": "write", "author": {"kind": "host"}, "attributed": True}))
        assert await host_only_for_request(by_host, "perm_x") is None
        # A local ledger's "unknown" (a direct `start()`) stays settleable **when
        # it is positively attributed** — the row core's `permission_row` must
        # mark explicitly (T1121; a service-side normalisation covers a core
        # runtime that owns a store, see `approvals.permission_row`).
        local = _State(
            _Ledger({"tool": "write", "author": {"kind": "unknown"}, "attributed": True})
        )
        assert await host_only_for_request(local, "perm_x") is None
        # T1121: a row that omits `attributed` and does not come from a ledger
        # this process owns is fail-closed — "forgot the marker" must not open
        # the door.
        unmarked = _State(_Ledger({"tool": "write", "author": {"kind": "unknown"}}))
        assert await host_only_for_request(unmarked, "perm_x") == ("write", {})

    asyncio.run(scenario())


# ------------------------------------------------------------ through the wire
def _assert_refused(refused: dict[str, Any], request_id: str, tool: str, *, reason: str) -> None:
    """T804's 403 shape, before `permissions.approve` is even consulted.

    T1123: `reason` distinguishes a guest's own turn (`host_only_guest`) from
    an adapter that cannot attribute the ask (`host_only_unattributed`).
    """
    assert refused["status"] == 403, refused
    body = refused["body"]
    assert body["code"] == "host_only_approval", body
    assert body["reason"] == reason, body
    assert body["capability"] == tool, body
    assert body["approval_id"] == request_id, body


def test_an_adapter_that_cannot_attribute_is_host_only(
    workspace: Path, tmp_path: Path, monkeypatch: Any
) -> None:
    """An adapter written before §25's `author`: the visitor cannot settle it.

    This is the shape every shipped adapter has today, and the one the pre-fix
    run of this test let through: the file really landed on the host's disk.
    """

    async def scenario() -> None:
        async with adapter_area(
            workspace, tmp_path / "home", tmp_path, monkeypatch, report="none"
        ) as (bridge, runtime, guest, app, target):
            session_id = await open_guest_session(bridge, guest)
            prompted = await bridge.rpc(
                guest,
                "s-prompt",
                "POST",
                f"/api/sessions/{session_id}/prompt",
                {"text": "写个文件"},
            )
            assert prompted["status"] == 200, prompted

            ask = await wait_for_ask(runtime, session_id)
            assert ask["tool"] == "write", ask
            assert "author" not in ask, ask

            refused = await bridge.rpc(
                guest,
                "s-approve",
                "POST",
                f"/api/permissions/{ask['id']}",
                {"decision": "allow", "by": "web"},
            )
            _assert_refused(refused, ask["id"], "write", reason="host_only_unattributed")
            # `host_only_approval` before the capability map: this visitor was
            # *granted* `permissions.approve`, and it still must not sign.
            #
            # T1174: that is a statement about something that must **not**
            # happen, so it is read at the turn's own terminal instead of after a
            # sleep. The owner declines the ask — the one settlement that ends
            # this turn *without* a write — and the file is checked then: the
            # agent writes before it emits `message.completed` (contract §25,
            # T1190 ordering clause), so "absent when the turn ended" means
            # "never written", not "not there yet". The
            # old fixed 0.2 s look, followed by `exists()`, went green on any
            # disk slower than that and was never asked again (T1132's `_written`
            # shows the same gap from the other side: a bare `exists()` is not
            # even evidence of bytes, and here the inode alone is already a
            # failure).
            ended = await host_rpc(
                app, "POST", f"/api/permissions/{ask['id']}", {"decision": "deny", "by": "web"}
            )
            assert ended["status"] == 200, ended
            await wait_for_turn_end(runtime, session_id, ask["message_id"])
            assert not target.exists(), "the agent wrote the file on a guest's signature"
            # …and the ask was still the owner's to settle when it was settled.
            assert ended["body"]["decision"] == "deny", ended["body"]

            # ② the dialog is not merely unreachable: the same shape on a second
            # ask — a visitor's prompt on an adapter that cannot attribute — is
            # settled by the host, and the agent writes to the host's disk.
            second_session = await open_guest_session(bridge, guest, "s-create-2")
            prompted_again = await bridge.rpc(
                guest,
                "s-prompt-2",
                "POST",
                f"/api/sessions/{second_session}/prompt",
                {"text": "再写个文件"},
            )
            assert prompted_again["status"] == 200, prompted_again
            second = await wait_for_ask(runtime, second_session)
            allowed = await host_rpc(
                app, "POST", f"/api/permissions/{second['id']}", {"decision": "allow", "by": "web"}
            )
            assert allowed["status"] == 200, allowed
            assert allowed["body"]["decision"] == "allow", allowed["body"]
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not _written(target):
                await asyncio.sleep(0.02)
            assert _written(target), "the host's approval did not reach the agent"
            assert target.read_text(encoding="utf-8") == EXPECTED_WRITE

    asyncio.run(scenario())


def test_a_guest_refusal_is_not_terminal_for_the_host(
    workspace: Path, tmp_path: Path, monkeypatch: Any
) -> None:
    """T1191: the *same* ask the guest was refused on is still the host's to settle.

    T1174 anchored the negative half on the turn's end and moved the positive
    "the host settles it" half onto a **second** ask, which quietly dropped the
    property T1126 pinned: ``403`` is not a terminal state for the row. A guest's
    refused signature leaves the ask pending, so the owner can still allow that
    very request and the agent really writes the file.
    """

    async def scenario() -> None:
        async with adapter_area(
            workspace, tmp_path / "home", tmp_path, monkeypatch, report="none"
        ) as (bridge, runtime, guest, app, target):
            session_id = await open_guest_session(bridge, guest)
            prompted = await bridge.rpc(
                guest,
                "s-prompt",
                "POST",
                f"/api/sessions/{session_id}/prompt",
                {"text": "写个文件"},
            )
            assert prompted["status"] == 200, prompted

            ask = await wait_for_ask(runtime, session_id)
            refused = await bridge.rpc(
                guest,
                "s-approve",
                "POST",
                f"/api/permissions/{ask['id']}",
                {"decision": "allow", "by": "web"},
            )
            _assert_refused(refused, ask["id"], "write", reason="host_only_unattributed")

            # The host settles that exact ask (same id, no second session).
            allowed = await host_rpc(
                app, "POST", f"/api/permissions/{ask['id']}", {"decision": "allow", "by": "web"}
            )
            assert allowed["status"] == 200, allowed
            assert allowed["body"]["decision"] == "allow", allowed["body"]
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not _written(target):
                await asyncio.sleep(0.02)
            assert _written(target), "the host's approval of the same ask did not reach the agent"
            assert target.read_text(encoding="utf-8") == EXPECTED_WRITE

    asyncio.run(scenario())


def test_an_echoed_guest_identity_is_host_only(
    workspace: Path, tmp_path: Path, monkeypatch: Any
) -> None:
    """Design A end to end: the agent echoes the identity the daemon sent it."""

    async def scenario() -> None:
        async with adapter_area(
            workspace, tmp_path / "home", tmp_path, monkeypatch, report="echo"
        ) as (bridge, runtime, guest, app, target):
            session_id = await open_guest_session(bridge, guest)
            prompted = await bridge.rpc(
                guest,
                "s-prompt",
                "POST",
                f"/api/sessions/{session_id}/prompt",
                {"text": "写个文件"},
            )
            assert prompted["status"] == 200, prompted

            ask = await wait_for_ask(runtime, session_id)
            assert ask["author"]["kind"] == "guest", ask

            refused = await bridge.rpc(
                guest,
                "s-approve",
                "POST",
                f"/api/permissions/{ask['id']}",
                {"decision": "allow", "by": "web"},
            )
            _assert_refused(refused, ask["id"], "write", reason="host_only_guest")
            assert not target.exists()

    asyncio.run(scenario())


def test_a_host_initiated_ask_stays_settleable_by_a_granted_guest(
    workspace: Path, tmp_path: Path, monkeypatch: Any
) -> None:
    """③ of T1028, on the adapter: the rule is "who asked", not "which transport".

    A host that answers a visitor's phone with an agent dialog keeps working —
    the visitor it granted `permissions.approve` may settle the *host's* ask.
    """

    async def scenario() -> None:
        async with adapter_area(
            workspace, tmp_path / "home", tmp_path, monkeypatch, report="echo"
        ) as (bridge, runtime, guest, app, target):
            created = await host_rpc(app, "POST", "/api/sessions", {"title": "主人的会话"})
            assert created["status"] == 201, created
            session_id = str(created["body"]["id"])
            prompted = await host_rpc(
                app, "POST", f"/api/sessions/{session_id}/prompt", {"text": "写个文件"}
            )
            assert prompted["status"] == 200, prompted

            ask = await wait_for_ask(runtime, session_id)
            assert ask["author"]["kind"] == "host", ask

            settled = await bridge.rpc(
                guest,
                "g-approve",
                "POST",
                f"/api/permissions/{ask['id']}",
                {"decision": "allow", "by": "web"},
            )
            assert settled["status"] == 200, settled
            assert settled["body"]["decision"] == "allow", settled["body"]
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not _written(target):
                await asyncio.sleep(0.02)
            assert _written(target), (
                "the guest's approval of the host's ask did not reach the agent"
            )

    asyncio.run(scenario())


# ------------------------------------------------ T1190: write-before-complete
def test_adapter_writes_before_it_emits_message_completed(
    workspace: Path, tmp_path: Path, monkeypatch: Any
) -> None:
    """T1190: an adapter finishes side effects before the turn's terminal event.

    Contract §25 now says it explicitly: `message.completed` is the point a
    client/test reads a negative assertion at ("was this file written?"), so an
    adapter that emitted it before a write would turn that assertion green on a
    write that happens later. This test records the template agent's real
    timestamps (write → completed) over the real adapter transport and asserts
    the order the contract requires. Flipping the stub to emit first makes this
    red while T1174's deny test stays green — proving T1174 was parasitic on it.
    """
    order_path = tmp_path / "t1190-order.json"

    async def scenario() -> None:
        async with adapter_area(
            workspace, tmp_path / "home", tmp_path, monkeypatch, report="echo"
        ) as (bridge, runtime, guest, app, target):
            created = await host_rpc(app, "POST", "/api/sessions", {"title": "t1190"})
            assert created["status"] == 201, created
            session_id = created["body"]["id"]
            prompted = await host_rpc(
                app, "POST", f"/api/sessions/{session_id}/prompt", {"text": "写个文件"}
            )
            assert prompted["status"] == 200, prompted
            message_id = prompted["body"]["message_id"]

            ask = await wait_for_ask(runtime, session_id)
            allowed = await host_rpc(
                app, "POST", f"/api/permissions/{ask['id']}", {"decision": "allow", "by": "web"}
            )
            assert allowed["status"] == 200, allowed
            await wait_for_turn_end(runtime, session_id, message_id)

            record = json.loads(order_path.read_text(encoding="utf-8"))
            names = record["order"]
            assert "write_finished" in names and "message_completed" in names, names
            times = dict(record["events"])
            assert times["write_started"] <= times["write_finished"] < times["message_completed"], (
                record
            )
            assert names.index("write_finished") < names.index("message_completed"), names
            assert target.read_text(encoding="utf-8") == EXPECTED_WRITE

    asyncio.run(scenario())
