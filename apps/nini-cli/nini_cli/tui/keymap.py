"""One action table for the Nini TUI, with opencode-compatible default keys.

The TUI never branches on a raw key string outside this module (plus the
prompt widget's single lookup): components ask the keymap which *action* a key
is bound to, then hand the action id to ``NiniTUIApp.dispatch``.

Interaction design is modelled on opencode (MIT) — the action ids and the
default chord are the same ones opencode ships, so muscle memory carries over:

* ``leader`` is ``ctrl+x`` with a 1500 ms timeout;
* ``<leader>n`` new session, ``<leader>l`` session list, ``<leader>m`` models,
  ``<leader>p`` project picker, ``<leader>s`` pin, ``<leader>e`` ``$EDITOR`` …
* every action can be rebound or disabled (``"none"`` / ``false``) in
  ``~/.nini/config.toml``::

      [keybinds]
      leader = "ctrl+x"
      "command.palette.show" = "ctrl+p"
      "session.new" = "<leader>n"
      "terminal.toggle" = false

      [leader]
      timeout = 1500

No Textual import lives here, so the table is testable headless.
"""

from __future__ import annotations

import tomllib
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nini_cli.i18n import t

LEADER_KEY_ACTION = "leader.arm"
"""Pseudo action the leader key itself is bound to (arms the state machine)."""

LEADER_PREFIX = "<leader>"
"""Config spelling of a leader chord (``<leader>n``)."""

DEFAULT_LEADER = "ctrl+x"
DEFAULT_LEADER_TIMEOUT_MS = 1500

_MODIFIERS = ("ctrl", "alt", "shift", "super", "meta")
_KEY_ALIASES = {
    "return": "enter",
    "esc": "escape",
    "pgup": "pageup",
    "pgdn": "pagedown",
    "del": "delete",
    "ins": "insert",
    "plus": "+",
}
_NAMED_KEYS = {
    "enter",
    "escape",
    "tab",
    "space",
    "backspace",
    "delete",
    "insert",
    "home",
    "end",
    "pageup",
    "pagedown",
    "up",
    "down",
    "left",
    "right",
    *(f"f{index}" for index in range(1, 25)),
}
_DISABLED_WORDS = {"none", "off", "disabled", "false", "null"}


class KeybindError(ValueError):
    """A ``[keybinds]`` value cannot be understood."""


def normalize_key(key: str) -> str:
    """``"Shift+Return"`` → ``"shift+enter"``; raises :class:`KeybindError`."""

    if not isinstance(key, str):
        raise KeybindError(f"key must be a string, got {type(key).__name__}")
    raw = key.strip().lower()
    if not raw:
        raise KeybindError("empty key")
    parts = [part for part in raw.split("+") if part]
    if raw.endswith("++"):
        parts.append("+")
    if not parts:
        raise KeybindError(f"cannot parse key {key!r}")
    base = parts[-1]
    modifiers = parts[:-1]
    if len(base) == 1 and base.isalnum():
        pass
    elif base in _KEY_ALIASES:
        base = _KEY_ALIASES[base]
    if base != "+" and base not in _NAMED_KEYS and not (len(base) == 1):
        raise KeybindError(f"unknown key name {base!r} in {key!r}")
    ordered: list[str] = []
    for modifier in _MODIFIERS:
        if modifier in modifiers and modifier not in ordered:
            ordered.append(modifier)
    unknown = [modifier for modifier in modifiers if modifier not in _MODIFIERS]
    if unknown:
        raise KeybindError(f"unknown modifier {unknown[0]!r} in {key!r}")
    return "+".join([*ordered, base])


@dataclass(frozen=True)
class ActionSpec:
    """One row of the action table.

    ``description_key`` / ``group_key`` are i18n catalog keys; the ``description``
    and ``group`` properties resolve them *at read time* so the help overlay and
    the palette follow a ``/lang`` switch without rebuilding the table.
    """

    id: str
    default: str
    description_key: str
    handler: str
    scope: str = "app"
    group_key: str = "tui.group.general"

    @property
    def description(self) -> str:
        """Localized one-liner for this action."""

        return t(self.description_key)

    @property
    def group(self) -> str:
        """Localized group heading this action is listed under."""

        return t(self.group_key)


ACTIONS: tuple[ActionSpec, ...] = (
    # -- application ----------------------------------------------------
    ActionSpec(
        "app.exit",
        "ctrl+c,ctrl+d",
        "tui.action.app.exit",
        "_act_app_exit",
        group_key="tui.group.app",
    ),
    ActionSpec(
        "command.palette.show",
        "ctrl+p,ctrl+k",
        "tui.action.command.palette.show",
        "_act_command_palette",
        group_key="tui.group.app",
    ),
    ActionSpec("help.show", "?", "tui.action.help.show", "_act_help", group_key="tui.group.app"),
    # -- sessions -------------------------------------------------------
    ActionSpec(
        "session.new",
        "<leader>n,ctrl+n",
        "tui.action.session.new",
        "_act_session_new",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.list",
        "<leader>l",
        "tui.action.session.list",
        "_act_session_list",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.sidebar.toggle",
        "<leader>b,ctrl+b",
        "tui.action.session.sidebar.toggle",
        "_act_sidebar_toggle",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.sidebar.search",
        "ctrl+f",
        "tui.action.session.sidebar.search",
        "_act_sidebar_search",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "project.picker",
        "<leader>p",
        "tui.action.project.picker",
        "_act_project_picker",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.pin.toggle",
        "<leader>s",
        "tui.action.session.pin.toggle",
        "_act_session_pin",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.interrupt",
        "escape",
        "tui.action.session.interrupt",
        "_act_session_interrupt",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.rename",
        "ctrl+r",
        "tui.action.session.rename",
        "_act_session_rename",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.delete",
        "ctrl+d",
        "tui.action.session.delete",
        "_act_session_delete",
        scope="dialog",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.tab.next",
        "alt+down",
        "tui.action.session.tab.next",
        "_act_session_next",
        group_key="tui.group.session",
    ),
    ActionSpec(
        "session.tab.previous",
        "alt+up",
        "tui.action.session.tab.previous",
        "_act_session_previous",
        group_key="tui.group.session",
    ),
    *(
        ActionSpec(
            f"session.quick_switch.{index}",
            f"<leader>{index}",
            f"tui.action.session.quick_switch.{index}",
            "_act_session_quick_switch",
            group_key="tui.group.session",
        )
        for index in range(1, 10)
    ),
    # -- model / agent ---------------------------------------------------
    ActionSpec(
        "model.list",
        "<leader>m",
        "tui.action.model.list",
        "_act_model_list",
        group_key="tui.group.model",
    ),
    ActionSpec(
        "model.cycle_recent",
        "f2",
        "tui.action.model.cycle_recent",
        "_act_model_cycle",
        group_key="tui.group.model",
    ),
    ActionSpec(
        "agent.list",
        "<leader>a",
        "tui.action.agent.list",
        "_act_agent_list",
        group_key="tui.group.model",
    ),
    ActionSpec(
        "agent.cycle",
        "shift+tab",
        "tui.action.agent.cycle",
        "_act_agent_cycle",
        group_key="tui.group.model",
    ),
    # -- input -----------------------------------------------------------
    ActionSpec(
        "input.submit",
        "return",
        "tui.action.input.submit",
        "_act_submit",
        scope="prompt",
        group_key="tui.group.input",
    ),
    ActionSpec(
        "input.submitPriority",
        "alt+return",
        "tui.action.input.submitPriority",
        "_act_submit_priority",
        scope="prompt",
        group_key="tui.group.input",
    ),
    ActionSpec(
        "input.newline",
        "shift+return,ctrl+return,ctrl+j",
        "tui.action.input.newline",
        "_act_newline",
        scope="prompt",
        group_key="tui.group.input",
    ),
    ActionSpec(
        "prompt.clear",
        "ctrl+c",
        "tui.action.prompt.clear",
        "_act_prompt_clear",
        scope="prompt",
        group_key="tui.group.input",
    ),
    ActionSpec(
        "prompt.editor",
        "<leader>e",
        "tui.action.prompt.editor",
        "_act_prompt_editor",
        group_key="tui.group.input",
    ),
    ActionSpec(
        "prompt.history.previous",
        "up",
        "tui.action.prompt.history.previous",
        "_act_prompt_history_previous",
        scope="prompt",
        group_key="tui.group.input",
    ),
    ActionSpec(
        "prompt.history.next",
        "down",
        "tui.action.prompt.history.next",
        "_act_prompt_history_next",
        scope="prompt",
        group_key="tui.group.input",
    ),
    ActionSpec(
        "prompt.history.search",
        "ctrl+r",
        "tui.action.prompt.history.search",
        "_act_history_search",
        scope="prompt",
        group_key="tui.group.input",
    ),
    # -- views -----------------------------------------------------------
    ActionSpec(
        "queue.open",
        "<leader>q",
        "tui.action.queue.open",
        "_act_queue_open",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "shell.kill",
        "<leader>k",
        "tui.action.shell.kill",
        "_act_shell_kill",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "files.open",
        "<leader>f",
        "tui.action.files.open",
        "_act_files_open",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "terminal.toggle",
        "<leader>t",
        "tui.action.terminal.toggle",
        "_act_terminal_toggle",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "import.open",
        "<leader>i",
        "tui.action.import.open",
        "_act_import_open",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "diff.open",
        "<leader>d",
        "tui.action.diff.open",
        "_act_diff_open",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "messages.copy",
        "<leader>y,ctrl+y",
        "tui.action.messages.copy",
        "_act_messages_copy",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "messages.toggle_card",
        "ctrl+t",
        "tui.action.messages.toggle_card",
        "_act_toggle_card",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "messages.page_up",
        "pageup",
        "tui.action.messages.page_up",
        "_act_page_up",
        scope="messages",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "messages.page_down",
        "pagedown",
        "tui.action.messages.page_down",
        "_act_page_down",
        scope="messages",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "messages.half_page_up",
        "ctrl+u",
        "tui.action.messages.half_page_up",
        "_act_half_page_up",
        scope="messages",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "messages.half_page_down",
        "ctrl+d",
        "tui.action.messages.half_page_down",
        "_act_half_page_down",
        scope="messages",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "messages.top",
        "ctrl+g",
        "tui.action.messages.top",
        "_act_top",
        scope="messages",
        group_key="tui.group.view",
    ),
    ActionSpec(
        "messages.bottom",
        "end",
        "tui.action.messages.bottom",
        "_act_bottom",
        scope="messages",
        group_key="tui.group.view",
    ),
    # -- dialogs (bound by the screens themselves) -----------------------
    ActionSpec(
        "dialog.previous",
        "up,ctrl+p",
        "tui.action.dialog.previous",
        "",
        scope="dialog",
        group_key="tui.group.dialog",
    ),
    ActionSpec(
        "dialog.next",
        "down,ctrl+n",
        "tui.action.dialog.next",
        "",
        scope="dialog",
        group_key="tui.group.dialog",
    ),
    ActionSpec(
        "dialog.accept",
        "return",
        "tui.action.dialog.accept",
        "",
        scope="dialog",
        group_key="tui.group.dialog",
    ),
    ActionSpec(
        "dialog.close",
        "escape",
        "tui.action.dialog.close",
        "",
        scope="dialog",
        group_key="tui.group.dialog",
    ),
)

ACTIONS_BY_ID: dict[str, ActionSpec] = {action.id: action for action in ACTIONS}

PROMPT_ACTIONS = frozenset(action.id for action in ACTIONS if action.scope == "prompt") | {
    "help.show",
    "command.palette.show",
}

SCROLL_ACTIONS = frozenset(
    {
        "messages.page_up",
        "messages.page_down",
        "messages.half_page_up",
        "messages.half_page_down",
        "messages.top",
        "messages.bottom",
    }
)


def action_spec(action_id: str) -> ActionSpec | None:
    return ACTIONS_BY_ID.get(action_id)


def parse_key_value(value: Any) -> tuple[str, ...] | None:
    """Parse one ``[keybinds]`` value.

    Accepts a string (comma separated), a list of strings, ``true`` (keep
    default is *not* supported — say what you mean) and ``false`` / ``"none"``
    for "disabled".  Returns ``None`` when the action is disabled.
    """

    if value is False or value is None:
        return None
    if value is True:
        raise KeybindError("`true` is not a key; use a string or false")
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text.lower() in _DISABLED_WORDS:
            return None
        specs = [part.strip() for part in text.split(",") if part.strip()]
        if not specs:
            return None
        return tuple(_normalize_spec(spec) for spec in specs)
    if isinstance(value, (list, tuple)):
        specs = []
        for item in value:
            if not isinstance(item, str):
                raise KeybindError(f"list entries must be strings, got {type(item).__name__}")
            item = item.strip()
            if item.lower() in _DISABLED_WORDS:
                return None
            if item:
                specs.append(_normalize_spec(item))
        return tuple(specs) or None
    raise KeybindError(f"unsupported keybind value {value!r}")


def _normalize_spec(spec: str) -> str:
    if spec.lower().startswith(LEADER_PREFIX):
        suffix = spec[len(LEADER_PREFIX) :].strip()
        if not suffix:
            raise KeybindError("`<leader>` needs a key after it")
        return LEADER_PREFIX + normalize_key(suffix)
    return normalize_key(spec)


def _split_leader(spec: str) -> str | None:
    """Return the suffix for a leader chord, ``None`` for a plain key."""

    if spec.startswith(LEADER_PREFIX):
        return spec[len(LEADER_PREFIX) :]
    return None


@dataclass
class Keymap:
    """Resolved action → keys table plus the leader state machine settings."""

    action_keys: dict[str, tuple[str, ...]] = field(default_factory=dict)
    leader: str | None = DEFAULT_LEADER
    leader_timeout_ms: int = DEFAULT_LEADER_TIMEOUT_MS
    warnings: list[str] = field(default_factory=list)
    source: Path | None = None

    # ------------------------------------------------------------ builders
    @classmethod
    def default(cls) -> Keymap:
        return cls.from_tables({}, {})

    @classmethod
    def from_tables(
        cls,
        keybinds: Mapping[str, Any] | None = None,
        leader_table: Mapping[str, Any] | None = None,
        *,
        source: Path | None = None,
        warnings: Iterable[str] | None = None,
    ) -> Keymap:
        warnings = list(warnings or [])
        keybinds = dict(keybinds or {})
        leader_table = dict(leader_table or {})

        keys: dict[str, tuple[str, ...]] = {}
        leader: str | None = DEFAULT_LEADER
        leader_switched_off = False

        # -- leader key + timeout ---------------------------------------
        if "leader" in keybinds:
            value = keybinds.pop("leader")
            if value is False or value is None:
                leader = None
                leader_switched_off = True
                warnings.append("keybinds.leader 已禁用：所有 <leader> 组合键不可用")
            else:
                try:
                    parsed = parse_key_value(value)
                except KeybindError as exc:
                    warnings.append(f"keybinds.leader 无效（{exc}），使用默认 {DEFAULT_LEADER}")
                else:
                    if not parsed or len(parsed) != 1:
                        warnings.append("keybinds.leader 必须是单个键，使用默认值")
                    else:
                        leader = parsed[0]

        timeout = leader_table.get("timeout", DEFAULT_LEADER_TIMEOUT_MS)
        timeout_ms = DEFAULT_LEADER_TIMEOUT_MS
        if timeout is not None:
            if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
                warnings.append("[leader].timeout 必须是毫秒数，使用默认 1500")
            elif not 50 <= int(timeout) <= 60_000:
                warnings.append(
                    f"[leader].timeout={timeout} 超出 50–60000ms，"
                    f"使用默认 {DEFAULT_LEADER_TIMEOUT_MS}"
                )
            else:
                timeout_ms = int(timeout)

        # -- every action: default keys, then config overlay -------------
        for action in ACTIONS:
            default = parse_key_value(action.default) if action.default else ()
            keys[action.id] = tuple(default or ())
        for action_id, value in keybinds.items():
            if action_id not in ACTIONS_BY_ID:
                warnings.append(f"未知键位动作 {action_id!r}（已忽略）")
                continue
            try:
                parsed = parse_key_value(value)
            except KeybindError as exc:
                warnings.append(f"keybinds.{action_id} 无效（{exc}），使用默认值")
                continue
            keys[action_id] = tuple(parsed or ())

        # -- clash detection: first action in table order wins, per scope ---
        claimed: dict[tuple[str, str], str] = {}
        leader_warned = leader_switched_off
        for action in ACTIONS:
            stripped = []
            for spec in keys[action.id]:
                suffix = _split_leader(spec)
                if suffix is not None and leader is None:
                    if not leader_warned:
                        warnings.append("leader 已禁用：所有 <leader> 组合键不可用")
                        leader_warned = True
                    continue
                group = "leader" if suffix is not None else action.scope
                token = f"{LEADER_PREFIX}{suffix}" if suffix is not None else spec
                owner = claimed.get((group, token))
                if owner is not None and owner != action.id:
                    warnings.append(f"键位冲突 {spec}：{owner} 已占用，{action.id} 该项被忽略")
                    continue
                claimed[(group, token)] = action.id
                stripped.append(spec)
            keys[action.id] = tuple(stripped)

        return cls(
            action_keys=keys,
            leader=leader,
            leader_timeout_ms=timeout_ms,
            warnings=warnings,
            source=source,
        )

    @classmethod
    def load(cls, path: str | Path | None = None) -> Keymap:
        """Read ``[keybinds]`` / ``[leader]`` from the config file.

        A missing file is fine (defaults).  A broken file must not stop the TUI:
        we keep defaults and carry a readable warning instead.
        """

        if path is None:
            from nini_cli.config import config_path

            path = config_path()
        resolved = Path(path).expanduser()
        if not resolved.exists():
            return cls.default()
        try:
            raw = tomllib.loads(resolved.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
            default = cls.default()
            default.source = resolved
            default.warnings.append(f"无法读取 {resolved}：{exc}。已使用默认键位")
            return default
        if not isinstance(raw, dict):
            return cls.default()

        keybinds = raw.get("keybinds", {})
        leader_table = raw.get("leader", {})
        warnings: list[str] = []
        if not isinstance(keybinds, dict):
            warnings.append("[keybinds] 必须是表（table），已忽略")
            keybinds = {}
        if not isinstance(leader_table, dict):
            warnings.append("[leader] 必须是表（table），已忽略")
            leader_table = {}
        return cls.from_tables(keybinds, leader_table, source=resolved, warnings=warnings)

    # ------------------------------------------------------------- queries
    def keys_for(self, action_id: str) -> tuple[str, ...]:
        return self.action_keys.get(action_id, ())

    def is_bound(self, action_id: str) -> bool:
        return bool(self.keys_for(action_id))

    def single_bindings(self) -> dict[str, str]:
        """key → action for app-scope bindings (printable keys stay in the prompt)."""

        bindings: dict[str, str] = {}
        if self.leader is not None:
            bindings[self.leader] = LEADER_KEY_ACTION
        for action in ACTIONS:
            if action.scope != "app":
                continue
            for spec in self.keys_for(action.id):
                if _split_leader(spec) is not None:
                    continue
                if len(spec) == 1:
                    # A printable character must never become a global binding:
                    # Textual strips those in the presence of a TextArea anyway.
                    continue
                bindings.setdefault(spec, action.id)
        return bindings

    def leader_bindings(self) -> dict[str, str]:
        """suffix key → action for ``<leader>x`` chords."""

        bindings: dict[str, str] = {}
        for action in ACTIONS:
            for spec in self.keys_for(action.id):
                suffix = _split_leader(spec)
                if suffix is not None:
                    bindings.setdefault(suffix, action.id)
        return bindings

    def prompt_bindings(self) -> dict[str, str]:
        bindings: dict[str, str] = {}
        for action in ACTIONS:
            if action.scope != "prompt" and action.id not in PROMPT_ACTIONS:
                continue
            for spec in self.keys_for(action.id):
                if _split_leader(spec) is not None:
                    continue
                bindings.setdefault(spec, action.id)
        return bindings

    def dialog_bindings(self) -> dict[str, str]:
        bindings: dict[str, str] = {}
        for action in ACTIONS:
            if action.scope != "dialog":
                continue
            for spec in self.keys_for(action.id):
                if _split_leader(spec) is not None:
                    continue
                bindings.setdefault(spec, action.id)
        return bindings

    def messages_bindings(self) -> dict[str, str]:
        bindings: dict[str, str] = {}
        for action in ACTIONS:
            if action.scope != "messages":
                continue
            for spec in self.keys_for(action.id):
                if _split_leader(spec) is not None:
                    continue
                bindings.setdefault(spec, action.id)
        return bindings

    def lookup(self, key: str, *, scope: str | None = None) -> str | None:
        """Which action does ``key`` trigger?  ``None`` when nothing matches."""

        try:
            normalized = normalize_key(key)
        except KeybindError:
            return None
        maps = {
            "prompt": self.prompt_bindings,
            "dialog": self.dialog_bindings,
            "messages": self.messages_bindings,
            None: self.single_bindings,
        }
        builder = maps.get(scope)
        if builder is None:
            return None
        return builder().get(normalized)

    def display(self, action_id: str) -> str:
        """Human readable chord list, leader expanded to its key."""

        keys = self.keys_for(action_id)
        if not keys:
            return t("tui.key.unbound")
        leader = self.leader or "leader"
        parts = []
        for spec in keys:
            suffix = _split_leader(spec)
            if suffix is None:
                parts.append(spec)
            else:
                parts.append(f"{leader} {suffix}")
        return " / ".join(parts)

    def leader_hint(self) -> str:
        if self.leader is None:
            return t("tui.leader.disabled")
        seconds = self.leader_timeout_ms / 1000
        return t("tui.leader.hint", key=self.leader, seconds=f"{seconds:g}")

    def rows(self) -> list[tuple[str, str, str, str]]:
        """``(action_id, keys, description, group)`` for help / palette."""

        return [
            (action.id, self.display(action.id), action.description, action.group)
            for action in ACTIONS
            if action.scope != "dialog"
        ]


__all__ = [
    "ACTIONS",
    "ACTIONS_BY_ID",
    "DEFAULT_LEADER",
    "DEFAULT_LEADER_TIMEOUT_MS",
    "LEADER_KEY_ACTION",
    "LEADER_PREFIX",
    "PROMPT_ACTIONS",
    "SCROLL_ACTIONS",
    "ActionSpec",
    "KeybindError",
    "Keymap",
    "action_spec",
    "normalize_key",
    "parse_key_value",
]
