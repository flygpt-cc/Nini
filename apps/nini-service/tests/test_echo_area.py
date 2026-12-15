"""T828 — the shared visitor area is seeded once, and only while the relay is on.

Why a daemon-side seed at all: `POST /api/sessions` refuses `agent="echo"` and
`project="echo"` with a 400 (echo is the server-side fallback, T812), so after
T803/T812 a fresh install had a guest-visible bucket with **nothing in it**.
The row therefore has to be created by the daemon itself, at boot.

What this file pins, in order:

1. an empty home + relay on ⇒ exactly **one** root session, stored as
   `agent="echo"` / `project_id="echo"` (`engine="echo"`), host-owned
   (`owner_code_id is NULL`), titled `访客区`, not pinned;
2. a second boot does not add a second row;
3. the host deleting it is final: a reboot must **not** resurrect it;
4. relay off ⇒ nothing at all (no row, no marker);
5. the relay turned on later (in this daemon: a restart) ⇒ seeded then;
6. the echo row really is the "留言板": `prompt()` stores the question, calls
   the provider **zero** times and settles the turn with `reason="echo"`;
7. a paired guest sees it through `SessionScope` (the T803 rule, not a copy of it);
8. the host's escape hatch works: `PATCH {agent:"nini"}` makes the very next
   prompt a **real** model call, and the row stays inside the echo bucket so
   guests still see the answer.

The stub runtime covers the shape (it is what `conftest.make_app` boots); the
real `nini_core` runtime covers the durable cases (restart / delete / provider
calls), because a fresh `MemoryRuntime` forgets its sessions by design.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import stat
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
import pytest_asyncio
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.echo_area import ECHO_AREA_TITLE, marker_path
from nini_service.models import ECHO_ENGINE, ECHO_PROJECT_ID
from nini_service.runtime_stub import MemoryRuntime
from nini_service.scope import SessionScope

pytestmark = pytest.mark.asyncio

GUEST_A = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}


# --------------------------------------------------------------------- helpers
class RelayProbe:
    """The relay surface the seed needs (`enabled`), with no socket at all.

    `create_app` only ever calls `bind`/`start`/`stop` on an injected relay, and
    the seeder only reads `enabled`. Tests that care about the real config
    resolution live in `test_relay.py`; here the question is "does an enabled
    relay seed, and a disabled one not". `enable()`/`disable()` simulate the
    restart path's new `machine.json` without touching the network.
    """

    def __init__(self, *, enabled: bool = True, relay_url: str | None = "ws://relay.test") -> None:
        self._intent = enabled
        self._url = relay_url
        self.starts = 0

    @property
    def enabled(self) -> bool:
        return bool(self._intent and self._url)

    def enable(self) -> None:
        self._intent = True

    def disable(self) -> None:
        self._intent = False

    def bind(self, app: Any) -> RelayProbe:
        self.app = app
        return self

    async def start(self) -> None:
        self.starts += 1

    async def stop(self) -> None:
        return None

    def status(self) -> dict[str, Any]:
        return {"enabled": self.enabled, "connected": False}


def core_runtime(home: Path, workspace: Path, provider: Any | None = None) -> Any:
    """A real `SqliteRuntime` whose echo root is this test's `home` (not ~/.nini)."""
    core_api = pytest.importorskip("nini_core.api")
    if provider is None:
        from nini_core import EchoProvider

        provider = EchoProvider()
    return core_api.SqliteRuntime(
        db_path=home / "nini.db",
        workspace=workspace,
        provider=provider,
        identity_home=home,
    )


@contextlib.asynccontextmanager
async def boot(
    home: Path,
    workspace: Path,
    *,
    runtime: Any | None = None,
    relay: RelayProbe | None = None,
) -> AsyncIterator[Any]:
    """One daemon lifetime: real lifespan, injected relay, no port bound."""
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    runtime = runtime if runtime is not None else MemoryRuntime(workspace=workspace)
    probe = relay if relay is not None else RelayProbe()
    app = create_app(settings=settings, runtime=runtime, relay=probe)
    async with app.router.lifespan_context(app):
        yield app


@contextlib.asynccontextmanager
async def api_of(app: Any) -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://nini.test",
        headers={"Authorization": f"Bearer {app.state.token}"},
    ) as client:
        yield client


async def echo_rows(runtime: Any) -> list[dict[str, Any]]:
    """Every root row the store files under the echo bucket (unmasked)."""
    store = getattr(runtime, "store", None)
    pager = getattr(store, "list_sessions_page", None)
    if callable(pager):
        rows, _ = await pager(50, None, include_all=True, project_id=ECHO_PROJECT_ID)
        return [dict(row) for row in rows]
    sessions = await runtime.list_sessions(limit=50)
    return [
        session.model_dump()
        for session in sessions
        if getattr(session, "project_id", None) == ECHO_PROJECT_ID
        or getattr(session, "engine", None) == ECHO_ENGINE
    ]


def message_text(message: Any) -> str:
    """The message's text, for both the protocol model and the service one."""
    helper = getattr(message, "text", None)
    if callable(helper):
        return str(helper())
    return "".join(
        str(part.text or "")
        for part in getattr(message, "parts", None) or []
        if str(getattr(part, "type", "")) == "text"
    )


async def stored(runtime: Any, session_id: str) -> dict[str, Any]:
    """The **stored** row (core) or model fields (stub), normalised to one dict.

    Stored, not wire: `build_session` masks an echo row's `agent`/`project_id`
    on the way out (T812), so only the storage layer can answer "is this really
    `agent="echo"` / `project_id="echo"`?".
    """
    store = getattr(runtime, "store", None)
    if store is not None:
        row = await store.get_session(session_id)
        assert row is not None
        return dict(row)
    session = await runtime.get_session(session_id)
    return {
        "id": session.id,
        "title": session.title,
        "agent": session.agent,
        "engine": session.engine,
        "project_id": session.project_id,
        "owner_code_id": session.owner_code_id,
        "kind": session.kind,
        "pinned_at": session.pinned_at,
        "cwd": session.cwd,
    }


async def wait_idle(runtime: Any, session_id: str, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while runtime.agent.is_running(session_id):
        if time.monotonic() > deadline:  # pragma: no cover - a hung turn
            raise AssertionError(f"turn for {session_id} never finished")
        await asyncio.sleep(0.02)


@pytest_asyncio.fixture
async def workspace(tmp_path: Path) -> AsyncIterator[Path]:
    root = tmp_path / "workspace"
    root.mkdir()
    (root / "hello.txt").write_text("hello\n", encoding="utf-8")
    yield root


# ------------------------------------------------------- 1. what boot creates
async def test_relay_on_boot_seeds_one_echo_area(workspace: Path, tmp_path: Path) -> None:
    """Empty home + relay on ⇒ exactly one host-owned echo row, fixed title."""
    home = tmp_path / "home"
    async with boot(home, workspace) as app:
        rows = await echo_rows(app.state.runtime)
        assert len(rows) == 1, rows
        row = await stored(app.state.runtime, rows[0]["id"])
        assert row["title"] == ECHO_AREA_TITLE == "访客区"
        assert row["agent"] == "echo", "stored as the echo engine marker (T812)"
        assert row["project_id"] == "echo", "filed in the guest-visible bucket (T803)"
        assert row["engine"] == "echo", "the wire `engine` clients switch on"
        assert row["owner_code_id"] is None, "the host owns the visitor area"
        assert row["kind"] == "root"
        assert row["pinned_at"] is None, "the card asks for no pin"

        # The wire keeps the T812 masking: no agent/model/project name leaks.
        async with api_of(app) as api:
            listed = (await api.get("/api/sessions")).json()["items"]
        assert len(listed) == 1
        assert listed[0]["engine"] == "echo"
        assert listed[0]["agent"] is None
        assert listed[0]["project_id"] is None

    marker = marker_path(home)
    assert marker.exists(), "the durable 'seeded' flag must exist"
    assert stat.S_IMODE(marker.stat().st_mode) == 0o600


# --------------------------------------------------------- 2. seeded only once
async def test_a_second_boot_does_not_seed_again(workspace: Path, tmp_path: Path) -> None:
    home = tmp_path / "home"
    runtime = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=runtime) as app:
        rows = await echo_rows(runtime)
        assert len(rows) == 1
        first = rows[0]["id"]
        # Landed under `$NINI_HOME/echo` (the only place the echo bucket lives).
        assert Path(rows[0]["cwd"]).resolve() == (home / "echo").resolve()

    # Same home, same database, a fresh app + runtime: the marker is the gate.
    again = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=again) as app:
        rows = await echo_rows(again)
        assert [row["id"] for row in rows] == [first], "no duplicate, same row"
        assert app.state.echo_area.seeded() is True


# ------------------------------------------------- 3. the host's delete is final
async def test_a_deleted_area_is_not_resurrected(workspace: Path, tmp_path: Path) -> None:
    home = tmp_path / "home"
    runtime = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=runtime) as app:
        rows = await echo_rows(runtime)
        assert len(rows) == 1
        area_id = rows[0]["id"]
        async with api_of(app) as api:
            deleted = await api.delete(f"/api/sessions/{area_id}")
            assert deleted.status_code in (200, 204), deleted.text
        assert await echo_rows(runtime) == []
        # The marker is what remembers the seed — it outlives the row.
        assert marker_path(home).exists()

    rebuilt = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=rebuilt):
        assert await echo_rows(rebuilt) == [], "a deleted visitor area stays deleted"


# ------------------------------------------------ 3b. the marker is the gate
async def test_a_missing_marker_adopts_the_existing_row(workspace: Path, tmp_path: Path) -> None:
    """Marker lost, row still there ⇒ adopted, never duplicated (the guard)."""
    home = tmp_path / "home"
    runtime = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=runtime):
        rows = await echo_rows(runtime)
        assert len(rows) == 1
        area_id = rows[0]["id"]

    marker_path(home).unlink()
    rebuilt = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=rebuilt):
        rows = await echo_rows(rebuilt)
        assert [row["id"] for row in rows] == [area_id], "adopted, not duplicated"
    assert marker_path(home).exists(), "the marker is rewritten with the adopted id"


async def test_marker_and_row_both_gone_is_a_fresh_install(workspace: Path, tmp_path: Path) -> None:
    """The *marker* is what stops a revival — not "does an echo row exist?"."""
    home = tmp_path / "home"
    runtime = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=runtime):
        rows = await echo_rows(runtime)
        await runtime.delete_session(rows[0]["id"])

    marker_path(home).unlink()
    rebuilt = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=rebuilt):
        assert len(await echo_rows(rebuilt)) == 1, "nothing remembers the seed any more"


async def test_a_claim_left_behind_by_a_crash_is_finished_next_boot(
    workspace: Path, tmp_path: Path
) -> None:
    """A `state="creating"` marker without its row must not mean "seeded"."""
    home = tmp_path / "home"
    home.mkdir(parents=True)
    marker_path(home).write_text(
        json.dumps({"seeded": True, "state": "creating"}), encoding="utf-8"
    )
    runtime = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=runtime) as app:
        assert len(await echo_rows(runtime)) == 1, "the unfinished claim is completed"
        assert app.state.echo_area.seeded() is True
    receipt = json.loads(marker_path(home).read_text(encoding="utf-8"))
    assert receipt["session_id"].startswith("ses_"), "the claim is replaced by a receipt"
    assert receipt["adopted"] is False


# ------------------------------------------------------------- 4./5. relay gate
async def test_relay_off_seeds_nothing(workspace: Path, tmp_path: Path) -> None:
    home = tmp_path / "home"
    async with boot(home, workspace, relay=RelayProbe(enabled=False)) as app:
        assert await echo_rows(app.state.runtime) == []
    assert not marker_path(home).exists(), "nothing was seeded, so nothing is recorded"


async def test_enabling_the_relay_later_seeds_once(workspace: Path, tmp_path: Path) -> None:
    """A restart with the relay on is the catch-up path (nini-cli: 重启生效)."""
    home = tmp_path / "home"
    off = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=off, relay=RelayProbe(enabled=False)):
        assert await echo_rows(off) == []
    assert not marker_path(home).exists()

    on = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=on, relay=RelayProbe(enabled=True)):
        rows = await echo_rows(on)
        assert len(rows) == 1
        assert rows[0]["project_id"] == ECHO_PROJECT_ID


async def test_ensure_can_be_rechecked_without_a_restart(workspace: Path, tmp_path: Path) -> None:
    """`ensure()` is not a one-shot memo: a relay enabled in-process still seeds."""
    home = tmp_path / "home"
    probe = RelayProbe(enabled=False)
    async with boot(home, workspace, relay=probe) as app:
        seeder = app.state.echo_area
        assert await seeder.ensure() is None
        assert await echo_rows(app.state.runtime) == []

        probe.enable()
        created = await seeder.ensure()
        assert created is not None, "the relay is on now, so the area is due"
        assert await seeder.ensure() is None, "still exactly one row"
        assert len(await echo_rows(app.state.runtime)) == 1


async def test_a_runtime_that_cannot_file_echo_is_skipped(workspace: Path, tmp_path: Path) -> None:
    """A router-style `create_session` (no `project_marker`) seeds nothing, ever."""

    class Routerish(MemoryRuntime):
        """The `nini_adapter.AgentRouter` signature: no agent/project marker."""

        async def create_session(self, title=None, cwd=None, model=None, *, agent=None):  # noqa: ANN001
            return await super().create_session(title=title, cwd=cwd, model=model)

    home = tmp_path / "home"
    runtime = Routerish(workspace=workspace)
    async with boot(home, workspace, runtime=runtime) as app:
        assert await echo_rows(runtime) == [], "no half-filed 'visitor area'"
        assert await app.state.echo_area.ensure() is None
        assert await echo_rows(runtime) == []
    assert not marker_path(home).exists(), "nothing was seeded, so nothing is recorded"


# --------------------------------------------- 6. zero model calls, user only
async def test_prompt_on_the_area_stores_and_never_calls_a_provider(
    workspace: Path, tmp_path: Path
) -> None:
    home = tmp_path / "home"
    runtime = core_runtime(home, workspace)
    provider = runtime.provider
    async with boot(home, workspace, runtime=runtime):
        rows = await echo_rows(runtime)
        area_id = rows[0]["id"]
        sent = await runtime.prompt(area_id, "有人在吗")
        assert sent, sent

        assert provider.calls == [], "echo stores the question; no model is asked"
        messages = await runtime.list_messages(area_id)
        assert [message.role for message in messages] == ["user"]
        assert message_text(messages[0]) == "有人在吗"

        events = await runtime.replay(0)
        finished = [
            event
            for event in events
            if getattr(event, "type", "") == "turn.finished"
            and (getattr(event, "session", None) or getattr(event, "session_id", None)) == area_id
        ]
        assert finished, "the turn must settle, or the client spins forever"
        final = getattr(finished[-1], "data", None) or {}
        assert final["reason"] == "echo"


# ------------------------------------------------------- 7. a guest can see it
async def test_a_guest_sees_the_area_through_the_scope(workspace: Path, tmp_path: Path) -> None:
    home = tmp_path / "home"
    runtime = core_runtime(home, workspace)
    async with boot(home, workspace, runtime=runtime) as app:
        rows = await echo_rows(runtime)
        area_id = rows[0]["id"]
        # A host-only session, to prove the scope is actually deciding.
        private = await runtime.create_session(title="host work")

        guest = SessionScope(app.state, GUEST_A)
        assert await guest.may_see(area_id) is True, "project_id=='echo' is the guest rule"
        kept = await guest.filter([private, await runtime.get_session(area_id)])
        assert [row.id for row in kept] == [area_id]
        # And the same answer the client gets from the list route.
        from nini_service.rpc import handle_rpc

        listed = await handle_rpc(
            app, {"type": "rpc", "id": "r", "method": "GET", "path": "/api/sessions"}, GUEST_A
        )
        assert [item["id"] for item in listed["body"]["items"]] == [area_id]


# ------------------------------------------------ 8. the host's escape hatch
async def test_switching_the_area_to_nini_really_calls_the_model(
    workspace: Path, tmp_path: Path
) -> None:
    """`PATCH {agent:"nini"}` is how the host answers a guest: the next turn runs."""
    home = tmp_path / "home"
    runtime = core_runtime(home, workspace)
    provider = runtime.provider
    async with boot(home, workspace, runtime=runtime) as app:
        rows = await echo_rows(runtime)
        area_id = rows[0]["id"]
        async with api_of(app) as api:
            patched = await api.patch(f"/api/sessions/{area_id}", json={"agent": "nini"})
            assert patched.status_code == 200, patched.text
            assert patched.json()["session"]["engine"] == "nini"

            sent = await api.post(f"/api/sessions/{area_id}/prompt", json={"text": "回复访客"})
            assert sent.status_code == 200, sent.text
            await wait_idle(runtime, area_id)

        assert len(provider.calls) == 1, "the escape hatch must reach the model"
        messages = await runtime.list_messages(area_id)
        assert [message.role for message in messages] == ["user", "assistant"]
        assert message_text(messages[-1]).strip(), "the host's answer is visible to the guest"

        # Switching the engine must not move the row out of the guest's view.
        row = await stored(runtime, area_id)
        assert row["project_id"] == ECHO_PROJECT_ID, "still the shared bucket"
        guest = SessionScope(app.state, GUEST_A)
        assert await guest.may_see(area_id) is True


async def test_t848_a_stale_claim_with_two_concurrent_seeders_inserts_one_row(
    workspace: Path, tmp_path: Path
) -> None:
    """T848: crash-left `creating` + two concurrent ensure() -> exactly one row.

    The stale claim may be taken over by exactly one seeder (exclusive lock);
    the other must not insert a second echo row.
    """
    home = tmp_path / "home"
    home.mkdir(parents=True)
    marker_path(home).write_text(
        json.dumps({"seeded": True, "state": "creating"}), encoding="utf-8"
    )
    runtime = core_runtime(home, workspace)
    # Slow down the actual insert so both seeders overlap in the window.
    # `functools.wraps` keeps the original signature so `echo_host()` still sees
    # `agent` + `project_marker`.
    import functools

    original = runtime.create_session

    @functools.wraps(original)
    async def slow_create(*args: Any, **kwargs: Any) -> Any:
        await asyncio.sleep(0.05)
        return await original(*args, **kwargs)

    runtime.create_session = slow_create
    from nini_service.echo_area import EchoAreaSeeder

    seeder_a = EchoAreaSeeder(runtime, home, relay_enabled=lambda: True)
    seeder_b = EchoAreaSeeder(runtime, home, relay_enabled=lambda: True)
    await runtime.start()
    try:
        await asyncio.gather(seeder_a.ensure(), seeder_b.ensure())
        rows = await echo_rows(runtime)
        assert len(rows) == 1, rows
        assert seeder_a.seeded() or seeder_b.seeded()
    finally:
        await runtime.stop()
