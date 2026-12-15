"""Keymap + opencode-compatible interaction tests (Textual ``run_test`` + pilot).

The point of these tests is behaviour, not internals: every case presses the
*real* chord from the table (``ctrl+x n`` for ``<leader>n``), so a regression in
the leader state machine, the config overlay or a widget's key routing shows up
here rather than in a screenshot.
"""

from __future__ import annotations

import asyncio
import re
import stat
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import (
    ACTIONS,
    DEFAULT_LEADER,
    DEFAULT_LEADER_TIMEOUT_MS,
    KeybindError,
    Keymap,
    normalize_key,
    parse_key_value,
)
from nini_cli.tui.widgets import (
    CommandPaletteScreen,
    ConfirmScreen,
    HelpScreen,
    ModelsScreen,
    RenameScreen,
    SessionsScreen,
)

REPO = Path(__file__).resolve().parents[3]
"""Repo root: the doc-sync test reads `docs/TUI.md` from here."""

pytestmark = pytest.mark.asyncio

SESSION_A: dict[str, Any] = {
    "id": "ses_1",
    "title": "Today",
    "status": "idle",
    "model": "echo",
    "cwd": "/tmp/nini-ws",
    "created_at": "2026-12-02T09:00:00Z",
    "updated_at": "2026-12-02T10:00:00Z",
}
SESSION_B: dict[str, Any] = {
    "id": "ses_2",
    "title": "Yesterday",
    "status": "idle",
    "model": "gpt-mini",
    "cwd": "/tmp/nini-ws",
    "created_at": "2026-12-01T09:00:00Z",
    "updated_at": "2026-12-01T10:00:00Z",
}


def text_part(pid: str, mid: str, text: str) -> dict[str, Any]:
    return {"id": pid, "message_id": mid, "type": "text", "text": text}


def history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_user",
            "session": "ses_1",
            "role": "user",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [text_part("p_user", "m_user", "hello from before")],
        },
        {
            "id": "m_assistant",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:01Z",
            "parts": [text_part("p_assistant", "m_assistant", "ready when you are")],
        },
    ]


class FakeClient:
    """Same protocol double as ``test_tui_app`` but with model/delete support."""

    def __init__(
        self,
        *,
        sessions: list[dict[str, Any]] | None = None,
        messages: list[dict[str, Any]] | None = None,
        last_seq: int = 3,
        auto_reply: bool = True,
    ) -> None:
        self.sessions = [dict(item) for item in (sessions or [SESSION_A, SESSION_B])]
        self.messages = messages if messages is not None else history()
        self._seq = last_seq
        self._message_no = 0
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.prompts: list[tuple[str, str]] = []
        self.aborts: list[str] = []
        self.resolved: list[tuple[str, str]] = []
        self.created: list[str | None] = []
        self.created_models: list[str | None] = []
        self.deleted: list[str] = []
        self.auto_reply = auto_reply
        self.down = False

    # -- events ----------------------------------------------------------
    def make(self, type_: str, data: dict[str, Any], session: str = "ses_1") -> dict[str, Any]:
        self._seq += 1
        return {
            "v": 1,
            "seq": self._seq,
            "ts": "2026-12-02T10:00:02.000Z",
            "type": type_,
            "session": session,
            "data": data,
        }

    def push(self, *events: dict[str, Any]) -> None:
        for event in events:
            self.queue.put_nowait(event)

    def assistant_stream(self, chunks: list[str], *, mid: str, pid: str) -> list[dict[str, Any]]:
        events = [
            self.make(
                "message.created",
                {"message": {"id": mid, "session": "ses_1", "role": "assistant"}},
            ),
            self.make("part.updated", {"message_id": mid, "part": text_part(pid, mid, "")}),
        ]
        for chunk in chunks:
            events.append(
                self.make("part.delta", {"message_id": mid, "part_id": pid, "delta": chunk})
            )
        events.append(
            self.make(
                "message.completed",
                {"message_id": mid, "usage": {"input_tokens": 3, "output_tokens": 7}},
            )
        )
        return events

    # -- protocol --------------------------------------------------------
    async def info(self) -> dict[str, Any]:
        return {"workspace": "/tmp/nini-ws", "protocol": 1, "version": "test"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(item) for item in self.sessions]

    async def create_session(
        self, title: str | None = None, *, model: str | None = None
    ) -> dict[str, Any]:
        self.created.append(title)
        self.created_models.append(model)
        session = {
            "id": f"ses_new{len(self.created)}",
            "title": title or "New session",
            "status": "idle",
            "model": model or "echo",
            "updated_at": "2026-12-02T11:00:00Z",
        }
        self.sessions.insert(0, session)
        return dict(session)

    async def delete_session(self, session_id: str) -> None:
        self.deleted.append(session_id)
        self.sessions = [item for item in self.sessions if item["id"] != session_id]

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        session = next((item for item in self.sessions if item["id"] == session_id), None)
        if session is None:
            raise RuntimeError(f"unknown session {session_id}")
        messages = self.messages if session_id == "ses_1" else []
        return {
            "session": dict(session),
            "messages": [dict(item) for item in messages],
            "last_seq": self._seq,
        }

    async def prompt(self, session_id: str, text: str) -> str:
        self.prompts.append((session_id, text))
        if self.auto_reply:
            self._message_no += 1
            user_mid = f"m_user_{self._message_no}"
            self.push(
                self.make(
                    "message.created",
                    {"message": {"id": user_mid, "session": session_id, "role": "user"}},
                ),
                self.make(
                    "part.updated",
                    {"message_id": user_mid, "part": text_part(f"p_{user_mid}", user_mid, text)},
                ),
            )
            self.push(
                *self.assistant_stream(
                    ["nini ", "echo: ", text],
                    mid=f"m_reply_{self._message_no}",
                    pid=f"p_reply_{self._message_no}",
                )
            )
        return "m_user"

    async def abort(self, session_id: str) -> None:
        self.aborts.append(session_id)

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        self.resolved.append((request_id, decision))

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 0}

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any:
        return {"children": []}

    async def aclose(self) -> None:
        return None

    def events(self, since: int = 0, *, reconnect: bool = True) -> AsyncIterator[dict[str, Any]]:
        return self._events(since)

    async def _events(self, since: int) -> AsyncIterator[dict[str, Any]]:
        yield {
            "v": 1,
            "seq": 0,
            "ts": "2026-12-02T10:00:00.000Z",
            "type": "server.hello",
            "session": None,
            "data": {"workspace": "/tmp/nini-ws", "protocol": 1},
        }
        while True:
            if self.down:
                raise RuntimeError("fake socket dropped")
            try:
                event = await asyncio.wait_for(self.queue.get(), 0.02)
            except TimeoutError:
                continue
            yield event


@asynccontextmanager
async def tui(
    client: FakeClient,
    *,
    keymap: Keymap | None = None,
    size: tuple[int, int] = (110, 34),
) -> AsyncIterator[Any]:
    app = NiniTUIApp(
        client=client,
        keymap=keymap,
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=size) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        if app.store.session_order:
            # Startup lists sessions but opens none (lazy loading); these keymap
            # tests need a transcript on screen.
            await app.open_session(app.store.session_order[0])
            await pilot.pause()
        yield app, pilot


async def settle(pilot: Any, delay: float = 0.15) -> None:
    await asyncio.sleep(delay)
    await pilot.pause()


def transcript_text(app: NiniTUIApp, lines: int = 30) -> str:
    return app.transcript.visible_text(lines)


# ---------------------------------------------------------------- keymap table
async def test_default_keymap_matches_opencode() -> None:
    keymap = Keymap.default()
    assert keymap.leader == DEFAULT_LEADER == "ctrl+x"
    assert keymap.leader_timeout_ms == DEFAULT_LEADER_TIMEOUT_MS == 1500
    assert keymap.warnings == []

    expected = {
        "app.exit": {"ctrl+c", "ctrl+d"},
        "command.palette.show": {"ctrl+p", "ctrl+k"},
        "help.show": {"?"},
        "session.new": {"<leader>n", "ctrl+n"},
        "session.list": {"<leader>l"},
        "session.sidebar.toggle": {"<leader>b", "ctrl+b"},
        "session.rename": {"ctrl+r"},
        "session.delete": {"ctrl+d"},
        "session.tab.next": {"alt+down"},
        "session.tab.previous": {"alt+up"},
        "model.list": {"<leader>m"},
        "model.cycle_recent": {"f2"},
        "agent.list": {"<leader>a"},
        "agent.cycle": {"shift+tab"},
        "input.submit": {"enter"},
        "input.submitPriority": {"alt+enter"},
        "input.newline": {"shift+enter", "ctrl+enter", "ctrl+j"},
        "queue.open": {"<leader>q"},
        "prompt.clear": {"ctrl+c"},
        "prompt.editor": {"<leader>e"},
        "prompt.history.previous": {"up"},
        "prompt.history.next": {"down"},
        "terminal.toggle": {"<leader>t"},
        "diff.open": {"<leader>d"},
        "messages.copy": {"<leader>y", "ctrl+y"},
        "shell.kill": {"<leader>k"},
        "messages.page_up": {"pageup"},
        "messages.page_down": {"pagedown"},
        "messages.half_page_up": {"ctrl+u"},
        "messages.half_page_down": {"ctrl+d"},
        "messages.top": {"ctrl+g"},
        "messages.bottom": {"end"},
    }
    for action_id, keys in expected.items():
        assert set(keymap.keys_for(action_id)) == keys, action_id

    # Every quick-switch slot is bound.
    for index in range(1, 10):
        assert keymap.keys_for(f"session.quick_switch.{index}") == (f"<leader>{index}",)


async def test_the_documented_keymap_table_matches_the_action_table() -> None:
    """`docs/TUI.md` claims its table is generated from `ACTIONS`. Enforce it.

    The doc can drift in two directions: an action missing from the table (users
    cannot discover it) or a row naming an action/handler that no longer exists
    (the doc lies). Both are silent until someone follows the doc and the key
    does nothing.
    """

    doc = (REPO / "docs" / "TUI.md").read_text(encoding="utf-8")
    rows = re.findall(r"^\| `([a-z][\w.]*)` \| ([^|]+) \| ([^|]+) \| `([\w.]+)` \|", doc, re.M)
    assert rows, "the keymap table should still parse"

    documented = {action_id for action_id, *_ in rows}
    actual = {spec.id for spec in ACTIONS}
    assert documented == actual, {
        "missing_from_doc": sorted(actual - documented),
        "stale_in_doc": sorted(documented - actual),
    }

    # Every action-scoped handler must be a real method on the app. `dialog.*`
    # rows name a screen method (`action_dialog_*`), which lives elsewhere.
    app_source = (REPO / "apps" / "nini-cli" / "nini_cli" / "tui" / "app.py").read_text(
        encoding="utf-8"
    )
    for action_id, _keys, _desc, handler in rows:
        if action_id.startswith("dialog."):
            continue
        assert f"def {handler}(" in app_source, (action_id, handler)


async def test_key_parsing_accepts_aliases_lists_and_disable_words() -> None:
    assert normalize_key("Shift+Return") == "shift+enter"
    assert normalize_key("PgUp") == "pageup"
    assert normalize_key("ALT+ENTER") == "alt+enter"
    assert parse_key_value("ctrl+p, ctrl+k") == ("ctrl+p", "ctrl+k")
    assert parse_key_value(["none"]) is None
    assert parse_key_value(False) is None
    assert parse_key_value("off") is None
    assert parse_key_value("<Leader>N") == ("<leader>n",)
    with pytest.raises(KeybindError):
        parse_key_value("ctrl+notakey")
    # every action id the UI uses exists exactly once
    ids = [action.id for action in ACTIONS]
    assert len(ids) == len(set(ids))


# ------------------------------------------------------------------- config
async def test_config_file_overrides_leader_timeout_and_disables(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "config.toml").write_text(
        """
[keybinds]
leader = "ctrl+a"
"command.palette.show" = "ctrl+p"
"session.new" = "none"
"terminal.toggle" = false
"model.list" = ["ctrl+m", "f3"]

[leader]
timeout = 400
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    keymap = Keymap.load()
    assert keymap.leader == "ctrl+a"
    assert keymap.leader_timeout_ms == 400
    assert keymap.keys_for("session.new") == ()
    assert keymap.keys_for("terminal.toggle") == ()
    assert keymap.keys_for("model.list") == ("ctrl+m", "f3")
    assert keymap.warnings == []
    assert "session.new" not in keymap.leader_bindings().values()


async def test_invalid_config_warns_and_the_tui_still_boots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "config.toml").write_text(
        """
[keybinds]
"session.new" = "ctrl+??"
"no.such.action" = "ctrl+z"
leader = 42
model_list_wrong = true

[leader]
timeout = "soon"
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    keymap = Keymap.load()
    assert keymap.warnings, "invalid config must produce readable warnings"
    # Defaults survive: the broken entry falls back, the rest stays usable.
    assert keymap.keys_for("session.new") == ("<leader>n", "ctrl+n")
    assert keymap.leader == "ctrl+x"
    assert keymap.leader_timeout_ms == 1500

    fake = FakeClient()
    async with tui(fake, keymap=keymap) as (app, pilot):
        assert app.keymap_warnings
        assert len(app._notifications) >= 1
        await pilot.press("ctrl+p")
        await pilot.pause()
        assert isinstance(app.screen, CommandPaletteScreen)


async def test_broken_toml_does_not_crash_the_tui(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text("[keybinds\nleader = ", encoding="utf-8")
    keymap = Keymap.load(path)
    assert keymap.warnings and "默认" in keymap.warnings[0]
    assert keymap.leader == "ctrl+x"


# ------------------------------------------------------------------- palette
async def test_ctrl_p_opens_palette_listing_every_action() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+p")
        await pilot.pause()
        assert isinstance(app.screen, CommandPaletteScreen)
        shown = {item.id for item in app.screen._shown}
        assert {"session.new", "terminal.toggle", "diff.open", "messages.copy"} <= shown
        # Key hints are rendered from the resolved keymap, and unbound items say so.
        unbound = [item for item in app.screen._shown if item.id == "terminal.toggle"][0]
        assert unbound.keys == "ctrl+x t"
        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, CommandPaletteScreen)


async def test_ctrl_k_remains_an_alias_for_the_palette() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+k")
        await pilot.pause()
        assert isinstance(app.screen, CommandPaletteScreen)
        await pilot.press("escape")
        await pilot.pause()


# -------------------------------------------------------------------- leader
async def test_leader_combo_new_session() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.pause()
        assert app.leader_armed
        await pilot.press("n")
        await settle(pilot, 0.25)
        assert fake.created == ["New session"]
        assert app.store.active_session == "ses_new1"
        assert not app.leader_armed


async def _wait_until(predicate: Any, timeout: float = 5.0) -> bool:
    """Poll a TUI condition; a fixed sleep makes these tests load-sensitive."""

    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if predicate():
            return True
        await asyncio.sleep(0.02)
    return predicate()


async def test_leader_timeout_expires_and_the_next_key_goes_to_the_prompt() -> None:
    fake = FakeClient()
    keymap = Keymap.default()
    keymap.leader_timeout_ms = 120
    async with tui(fake, keymap=keymap) as (app, pilot):
        app.prompt.focus()
        await pilot.press("ctrl+x")
        # T1130: do NOT assert `leader_armed` first. Under 8x CPU contention the
        # 120 ms timer can fire while `pilot.pause()` drains the pump, so the
        # intermediate "still armed" state was a wall-clock race (13/20 red).
        # What the case guards is the transition *caused by the timer callback*:
        # the armed leader ends with the timeout hint — a state that cannot be
        # true unless the leader was armed and its callback ran.
        assert await _wait_until(lambda: not app.leader_armed and "leader 超时" in app._hint_extra)
        await pilot.press("n")
        await pilot.pause()
        assert fake.created == []
        assert app.prompt.text == "n"


async def test_a_key_that_arrives_after_the_deadline_is_not_swallowed() -> None:
    """The timer callback can lose the race to the keystroke that follows it.

    Reproduced deterministically by keeping the timer armed while the deadline
    itself is already in the past: the leader is over, so ``n`` must reach the
    prompt instead of being eaten as a (too late) leader chord.
    """

    fake = FakeClient()
    keymap = Keymap.default()
    keymap.leader_timeout_ms = 5000
    async with tui(fake, keymap=keymap) as (app, pilot):
        app.prompt.focus()
        await pilot.press("ctrl+x")
        await pilot.pause()
        assert app.leader_armed
        app._leader_deadline = 0.0  # expired, but `_leader_expired` has not run
        await pilot.press("n")
        await pilot.pause()
        assert fake.created == []
        assert app.prompt.text == "n"
        assert not app.leader_armed
        assert "leader 超时" in app._hint_extra


async def test_leader_double_press_cancels() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.pause()
        await pilot.press("ctrl+x")
        await pilot.pause()
        assert not app.leader_armed
        await pilot.press("n")
        await pilot.pause()
        assert fake.created == []


async def test_custom_leader_from_keymap_is_the_only_one_that_works() -> None:
    fake = FakeClient()
    keymap = Keymap.from_tables({"leader": "ctrl+a"})
    async with tui(fake, keymap=keymap) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("n")
        await pilot.pause()
        assert fake.created == []
        await pilot.press("ctrl+a")
        await pilot.pause()
        assert app.leader_armed
        await pilot.press("n")
        await settle(pilot, 0.25)
        assert fake.created == ["New session"]


async def test_unbound_leader_chord_is_swallowed_with_a_hint() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("ctrl+x")
        await pilot.press("z")
        await pilot.pause()
        assert app.prompt.text == ""
        assert "没有绑定" in app._hint_extra


async def test_disabled_action_is_not_triggered_by_any_key() -> None:
    fake = FakeClient()
    keymap = Keymap.from_tables({"session.new": False})
    async with tui(fake, keymap=keymap) as (app, pilot):
        await pilot.press("ctrl+n")
        await pilot.press("ctrl+x")
        await pilot.press("n")
        await settle(pilot, 0.2)
        assert fake.created == []
        assert keymap.keys_for("session.new") == ()


# ------------------------------------------------------------------- sessions
async def test_leader_list_switches_session() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        assert app.store.active_session == "ses_1"
        await pilot.press("ctrl+x")
        await pilot.press("l")
        await pilot.pause()
        assert isinstance(app.screen, SessionsScreen)
        await pilot.press("down")
        await pilot.press("enter")
        await settle(pilot, 0.3)
        assert app.store.active_session == "ses_2"


async def test_leader_digit_quick_switches() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("2")
        await settle(pilot, 0.3)
        assert app.store.active_session == "ses_2"


async def test_alt_down_up_cycles_sessions() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("alt+down")
        await settle(pilot, 0.3)
        assert app.store.active_session == "ses_2"
        await pilot.press("alt+up")
        await settle(pilot, 0.3)
        assert app.store.active_session == "ses_1"


async def test_session_delete_needs_confirmation() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("l")
        await pilot.pause()
        await pilot.press("ctrl+d")  # dialog scope: delete, not exit
        await pilot.pause()
        assert isinstance(app.screen, ConfirmScreen)
        await pilot.press("escape")
        await pilot.pause()
        assert fake.deleted == []
        assert app.store.active_session == "ses_1"

        await pilot.press("ctrl+x")
        await pilot.press("l")
        await pilot.pause()
        await pilot.press("ctrl+d")
        await pilot.pause()
        await pilot.press("ctrl+p")  # move to “是”
        await pilot.press("enter")
        await settle(pilot, 0.3)
        assert fake.deleted == ["ses_1"]
        # Deleting the open session returns to the list (welcome pane) instead
        # of silently opening a neighbour; the draft is cleared.
        assert app.store.active_session is None
        assert app.transcript.shows_welcome
        assert app.prompt.text == ""


async def test_ctrl_r_renames_the_active_session() -> None:
    fake = FakeClient()
    calls: list[tuple[str, str]] = []

    async def update_session(session_id: str, *, title: str | None = None) -> dict[str, Any]:
        calls.append((session_id, title or ""))
        row = next(item for item in fake.sessions if item["id"] == session_id)
        return {**row, "title": title or row["title"]}

    fake.update_session = update_session  # type: ignore[attr-defined]
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+r")
        await pilot.pause()
        assert isinstance(app.screen, RenameScreen)
        from textual.widgets import Input

        field = app.screen.query_one("#rename-input", Input)
        field.value = "Renamed by keymap"
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert app.store.active is not None
        assert app.store.active.title == "Renamed by keymap"
        assert "Renamed by keymap" in app.sidebar.titles
        assert calls == [("ses_1", "Renamed by keymap")]


# --------------------------------------------------------------- model/agent
async def test_leader_m_lists_models_and_a_new_session_uses_the_selection() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("m")
        await pilot.pause()
        assert isinstance(app.screen, ModelsScreen)
        await pilot.press("down")  # echo → gpt-mini
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert app.store.default_model == "gpt-mini"
        await pilot.press("ctrl+x")
        await pilot.press("n")
        await settle(pilot, 0.25)
        assert fake.created_models == ["gpt-mini"]


async def test_f2_cycles_recent_models() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        first = app.store.model_name()
        await pilot.press("f2")
        await pilot.pause()
        assert app.store.default_model and app.store.default_model != first


async def test_leader_a_shows_the_single_agent() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("a")
        await pilot.pause()
        from nini_cli.tui.widgets import AgentsScreen

        assert isinstance(app.screen, AgentsScreen)
        await pilot.press("escape")
        await pilot.pause()


# --------------------------------------------------------------------- input
async def test_prompt_history_walks_previous_submissions() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        for text in ("one", "two"):
            app.prompt.load_text(text)
            await pilot.press("enter")
            await settle(pilot, 0.2)
        app.prompt.focus()
        assert app.prompt.text == ""
        await pilot.press("up")
        await pilot.pause()
        assert app.prompt.text == "two"
        await pilot.press("up")
        await pilot.pause()
        assert app.prompt.text == "one"
        await pilot.press("down")
        await pilot.pause()
        assert app.prompt.text == "two"
        await pilot.press("down")
        await pilot.pause()
        assert app.prompt.text == ""


async def test_shift_enter_ctrl_j_newline_and_alt_enter_sends_priority() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("a")
        await pilot.press("shift+enter")
        await pilot.press("b")
        await pilot.press("ctrl+j")
        await pilot.press("c")
        await pilot.pause()
        assert app.prompt.text == "a\nb\nc"
        assert fake.prompts == []
        # Alt+Enter sends (priority path); the key no longer inserts a newline.
        await pilot.press("alt+enter")
        await settle(pilot, 0.15)
        assert fake.prompts == [("ses_1", "a\nb\nc")]
        assert app.prompt.text == ""


async def test_prompt_editor_round_trip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    script = tmp_path / "fake-editor.sh"
    script.write_text('#!/bin/sh\nprintf "edited via editor" > "$1"\n', encoding="utf-8")
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("EDITOR", str(script))

    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.load_text("draft")
        await pilot.press("ctrl+x")
        await pilot.press("e")
        await settle(pilot, 0.4)
        assert app.prompt.text == "edited via editor"


async def test_prompt_editor_without_editor_warns(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("EDITOR", raising=False)
    monkeypatch.delenv("VISUAL", raising=False)
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        before = len(app._notifications)
        await pilot.press("ctrl+x")
        await pilot.press("e")
        await settle(pilot, 0.15)
        assert len(app._notifications) == before + 1
        message = str(list(app._notifications)[-1].message)
        assert "EDITOR" in message
        # T939: the hint must not print a variable name glued to a full-width
        # paren — pasting that fragment into a shell expands to empty
        # silently expands the variable to an empty string before the bracket.
        glued = "$" + "EDITOR" + "（"
        assert glued not in message


async def test_ctrl_c_clears_a_draft_before_exiting() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.load_text("draft")
        await pilot.press("ctrl+c")
        await pilot.pause()
        assert app.prompt.text == ""
        assert app._exiting is False
        await pilot.press("ctrl+c")
        await pilot.pause()
        assert app._exiting is True


# --------------------------------------------------------------------- views
async def test_escape_interrupts_the_running_turn() -> None:
    fake = FakeClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        app.prompt.load_text("go")
        await pilot.press("enter")
        await settle(pilot, 0.15)
        assert app.store.turn_running
        await pilot.press("escape")
        await settle(pilot, 0.2)
        assert fake.aborts == ["ses_1"]
        assert app.store.turn_running is False


async def test_leader_y_copies_the_last_assistant_text() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        copied: list[str] = []
        app.copy_to_clipboard = copied.append  # type: ignore[method-assign]
        await pilot.press("ctrl+x")
        await pilot.press("y")
        await settle(pilot, 0.1)
        assert copied and "ready when you are" in copied[0]


async def test_leader_y_without_an_assistant_message_toasts_a_failure() -> None:
    fake = FakeClient(messages=[])
    async with tui(fake) as (app, pilot):
        before = len(app._notifications)
        await pilot.press("ctrl+x")
        await pilot.press("y")
        await settle(pilot, 0.1)
        assert len(app._notifications) == before + 1


async def test_question_mark_help_lists_resolved_chords() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("?")
        await pilot.pause()
        assert isinstance(app.screen, HelpScreen)
        assert app.screen._keymap.display("session.new").startswith("ctrl+x n")
        assert len(app.screen.query("Static")) > 20  # one row per action + headers
        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, HelpScreen)


async def test_leader_d_and_t_explain_missing_features() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        before = len(app._notifications)
        await pilot.press("ctrl+x")
        await pilot.press("d")
        await settle(pilot, 0.1)
        await pilot.press("ctrl+x")
        await pilot.press("t")
        await settle(pilot, 0.1)
        assert len(app._notifications) == before + 2


async def test_ctrl_c_closes_a_dialog_instead_of_exiting() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+p")
        await pilot.pause()
        assert isinstance(app.screen, CommandPaletteScreen)
        await pilot.press("ctrl+c")
        await pilot.pause()
        assert not isinstance(app.screen, CommandPaletteScreen)
        assert app._exiting is False


async def test_question_mark_types_when_a_draft_exists() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.load_text("why")
        await pilot.press("?")
        await pilot.pause()
        assert not isinstance(app.screen, HelpScreen)
        assert app.prompt.text in {"?why", "why?"}
        assert "?" in app.prompt.text


async def test_scroll_keys_move_the_transcript() -> None:
    messages = [
        {
            "id": f"m{index}",
            "session": "ses_1",
            "role": "assistant" if index % 2 else "user",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [text_part(f"p{index}", f"m{index}", f"line {index}")],
        }
        for index in range(200)
    ]
    fake = FakeClient(messages=messages)
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("ctrl+g")
        await pilot.pause()
        assert app.transcript.scroll_offset.y == 0
        await pilot.press("end")
        await pilot.pause()
        assert app.transcript.scroll_offset.y > 0
