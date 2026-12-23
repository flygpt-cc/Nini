"""Argument validation for the computer-use tools.

Two rules shape everything here:

* **Never coerce silently.** ``"12"`` is not ``12`` and ``True`` is not ``1``; a
  model that passes the wrong type gets a ``bad_arguments`` error it can fix,
  instead of a click at a surprising place.
* **Bounds are explicit and generous.** Coordinates may be negative (a display
  left of or above the main one) but must stay inside ±100 000 points, so a
  garbled value cannot synthesize an absurd mouse path.

MCP tool schemas already describe these types; this module is the enforcement
point used by the server *and* by tests, independent of any model.
"""

from __future__ import annotations

import math
import re
from typing import Any

from .errors import BadArguments

MAX_COORD = 100_000
MIN_COORD = -100_000
MAX_EXTENT = 100_000
MAX_DISPLAYS = 8
MAX_TEXT_CHARS = 4_000
MAX_SCROLL = 5_000
MAX_DURATION_MS = 5_000
MAX_COMBO_LEN = 64
MAX_WAIT_MS = 60_000
MAX_ACT_STEPS = 20
MAX_CLIPBOARD_CHARS = 100_000
MAX_LANGUAGES = 4
MAX_LANGUAGE_LEN = 32
MAX_WINDOW_ID = 2_147_483_647

# ``read_ui`` refs are self-contained: ``<pid>:<dotted child path>``.
_REF = re.compile(r"^(\d+):(\d+(?:\.\d+)*)$")
_LANGUAGE = re.compile(r"^[A-Za-z][A-Za-z0-9-]*$")

MODIFIERS = frozenset({"cmd", "command", "ctrl", "control", "alt", "option", "opt", "shift", "fn"})

# Keep in sync with native/main.swift `keyCodes`; anything else is rejected
# before it reaches the helper so the error names the offending token.
NAMED_KEYS = frozenset(
    {
        *"abcdefghijklmnopqrstuvwxyz",
        *"0123456789",
        "return",
        "enter",
        "tab",
        "space",
        "esc",
        "escape",
        "backspace",
        "delete",
        "forwarddelete",
        "left",
        "right",
        "up",
        "down",
        "home",
        "end",
        "pageup",
        "pagedown",
        "help",
        "minus",
        "equal",
        "comma",
        "period",
        "slash",
        "backslash",
        "semicolon",
        "quote",
        "grave",
        "leftbracket",
        "rightbracket",
        "f1",
        "f2",
        "f3",
        "f4",
        "f5",
        "f6",
        "f7",
        "f8",
        "f9",
        "f10",
        "f11",
        "f12",
        "f13",
        "f14",
        "f15",
        "f16",
        "f17",
        "f18",
        "f19",
        "f20",
        "-",
        "=",
        ",",
        ".",
        "/",
        "\\",
        ";",
        "'",
        "`",
        "[",
        "]",
    }
)

_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_ASCII = re.compile(r"^[\x09\x0a\x0d\x20-\x7e]*$")


def _type_name(value: Any) -> str:
    if isinstance(value, bool):
        return "boolean"
    return type(value).__name__


def as_int(
    args: dict[str, Any],
    key: str,
    *,
    default: int | None = None,
    minimum: int = MIN_COORD,
    maximum: int = MAX_COORD,
) -> int:
    if key not in args or args[key] is None:
        if default is None:
            raise BadArguments(f"missing required argument '{key}'")
        return default
    value = args[key]
    if isinstance(value, bool) or not isinstance(value, int):
        raise BadArguments(f"'{key}' must be an integer, got {_type_name(value)}")
    if value < minimum or value > maximum:
        raise BadArguments(
            f"'{key}' out of range: {value} not in [{minimum}, {maximum}]",
            data={"key": key, "value": value, "minimum": minimum, "maximum": maximum},
        )
    return value


def as_float(
    args: dict[str, Any],
    key: str,
    *,
    default: float | None = None,
    minimum: float = MIN_COORD,
    maximum: float = MAX_COORD,
) -> float:
    if key not in args or args[key] is None:
        if default is None:
            raise BadArguments(f"missing required argument '{key}'")
        return default
    value = args[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise BadArguments(f"'{key}' must be a number, got {_type_name(value)}")
    number = float(value)
    if math.isnan(number) or math.isinf(number):
        raise BadArguments(f"'{key}' must be finite")
    if number < minimum or number > maximum:
        raise BadArguments(
            f"'{key}' out of range: {number} not in [{minimum}, {maximum}]",
            data={"key": key, "value": number, "minimum": minimum, "maximum": maximum},
        )
    return number


def as_str(
    args: dict[str, Any],
    key: str,
    *,
    default: str | None = None,
    max_length: int = 200,
    choices: frozenset[str] | None = None,
) -> str:
    if key not in args or args[key] is None:
        if default is None:
            raise BadArguments(f"missing required argument '{key}'")
        return default
    value = args[key]
    if not isinstance(value, str):
        raise BadArguments(f"'{key}' must be a string, got {_type_name(value)}")
    if len(value) > max_length:
        raise BadArguments(f"'{key}' is too long: {len(value)} > {max_length} characters")
    if choices is not None and value not in choices:
        raise BadArguments(f"'{key}' must be one of {sorted(choices)}, got '{value}'")
    return value


def optional_str(args: dict[str, Any], key: str, *, max_length: int = 200) -> str | None:
    if key not in args or args[key] is None:
        return None
    return as_str(args, key, max_length=max_length)


def optional_int(
    args: dict[str, Any],
    key: str,
    *,
    minimum: int = MIN_COORD,
    maximum: int = MAX_COORD,
) -> int | None:
    if key not in args or args[key] is None:
        return None
    return as_int(args, key, minimum=minimum, maximum=maximum)


def bool_of(args: dict[str, Any], key: str, *, default: bool = False) -> bool:
    if key not in args or args[key] is None:
        return default
    value = args[key]
    if not isinstance(value, bool):
        raise BadArguments(f"'{key}' must be a boolean, got {_type_name(value)}")
    return value


def window_id_of(args: dict[str, Any], key: str = "window") -> int:
    return as_int(args, key, minimum=1, maximum=MAX_WINDOW_ID)


def languages_of(args: dict[str, Any]) -> list[str]:
    raw = args.get("languages")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise BadArguments("'languages' must be an array of language codes such as ['zh-Hans']")
    if len(raw) > MAX_LANGUAGES:
        raise BadArguments(f"'languages' has too many entries: {len(raw)} > {MAX_LANGUAGES}")
    languages: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item:
            raise BadArguments("every entry in 'languages' must be a non-empty string")
        if len(item) > MAX_LANGUAGE_LEN or not _LANGUAGE.match(item):
            raise BadArguments(
                f"'languages' entry '{item}' is not a BCP-47 tag such as 'zh-Hans' or 'en-US'"
            )
        if item not in languages:
            languages.append(item)
    return languages


def parse_ref(value: Any) -> tuple[int, str]:
    """Split ``"4242:0.1.2"`` into ``(pid, "0.1.2")`` or raise ``bad_arguments``."""
    if not isinstance(value, str) or not value:
        raise BadArguments(
            f"'ref' must be a string such as '4242:0.1' from read_ui, got {_type_name(value)}"
        )
    match = _REF.match(value)
    if not match:
        raise BadArguments(
            f"'ref' is malformed: '{value}'",
            data={"hint": "copy a ref exactly as read_ui returned it, e.g. '4242:0.1.2'"},
        )
    return int(match.group(1)), match.group(2)


def ref_of(args: dict[str, Any], key: str = "ref") -> tuple[int, str]:
    if key not in args or args[key] is None:
        raise BadArguments(f"missing required argument '{key}'")
    return parse_ref(args[key])


def center_of(bounds: Any, ref: str) -> tuple[int, int]:
    """Centre point of an element's bounds dictionary, or ``bad_arguments``."""
    if not isinstance(bounds, dict):
        raise BadArguments(
            f"element {ref} has no on-screen bounds (hidden, zero-sized or off-screen); "
            "re-run read_ui and pick a visible element"
        )
    numbers: dict[str, int] = {}
    for key in ("x", "y", "w", "h"):
        value = bounds.get(key)
        if isinstance(value, bool) or not isinstance(value, int):
            raise BadArguments(f"element {ref} has malformed bounds")
        numbers[key] = value
    if numbers["w"] <= 0 or numbers["h"] <= 0:
        raise BadArguments(
            f"element {ref} has zero bounds; re-run read_ui and pick a visible element"
        )
    x = numbers["x"] + numbers["w"] // 2
    y = numbers["y"] + numbers["h"] // 2
    if abs(x) > MAX_COORD or abs(y) > MAX_COORD:
        raise BadArguments(f"element {ref} bounds are out of range")
    return x, y


def steps_of(args: dict[str, Any], *, allowed: frozenset[str]) -> list[tuple[str, dict[str, Any]]]:
    """Validate the ``steps`` of ``act`` into ``[(tool, args), ...]``."""
    steps = args.get("steps")
    if not isinstance(steps, list) or not steps:
        raise BadArguments("'steps' must be a non-empty array of {tool, args?} objects")
    if len(steps) > MAX_ACT_STEPS:
        raise BadArguments(f"'steps' has too many entries: {len(steps)} > {MAX_ACT_STEPS}")
    parsed: list[tuple[str, dict[str, Any]]] = []
    for index, step in enumerate(steps):
        if not isinstance(step, dict):
            raise BadArguments(f"steps[{index}] must be an object with 'tool' and optional 'args'")
        tool = step.get("tool")
        if not isinstance(tool, str) or not tool:
            raise BadArguments(f"steps[{index}].tool must be a tool name")
        if tool == "act":
            raise BadArguments("'act' cannot be nested inside 'act'")
        if tool not in allowed:
            raise BadArguments(
                f"steps[{index}].tool '{tool}' is unknown",
                data={"allowed": sorted(allowed)},
            )
        step_args = step.get("args", {})
        if step_args is None:
            step_args = {}
        if not isinstance(step_args, dict):
            raise BadArguments(f"steps[{index}].args must be an object")
        parsed.append((tool, dict(step_args)))
    return parsed


def button_of(args: dict[str, Any]) -> str:
    return as_str(args, "button", default="left", choices=frozenset({"left", "right"}))


def display_of(args: dict[str, Any]) -> int:
    return as_int(args, "display", default=0, minimum=0, maximum=MAX_DISPLAYS - 1)


def point_of(args: dict[str, Any], key: str = "at") -> tuple[int, int]:
    """Read ``{"at": {"x": 1, "y": 2}}`` (the shape the tool schemas declare)."""
    value = args.get(key)
    if value is None:
        raise BadArguments(f"missing required argument '{key}'")
    if not isinstance(value, dict):
        raise BadArguments(f"'{key}' must be an object with integer x and y")
    x = as_int(value, "x")
    y = as_int(value, "y")
    return x, y


def region_of(args: dict[str, Any]) -> tuple[int, int, int, int] | None:
    region = args.get("region")
    if region is None:
        return None
    if not isinstance(region, dict):
        raise BadArguments("'region' must be an object {x, y, w, h}")
    x = as_int(region, "x")
    y = as_int(region, "y")
    w = as_int(region, "w", minimum=1, maximum=MAX_EXTENT)
    h = as_int(region, "h", minimum=1, maximum=MAX_EXTENT)
    return x, y, w, h


def text_of(args: dict[str, Any]) -> str:
    text = args.get("text")
    if not isinstance(text, str):
        raise BadArguments(f"missing or non-string 'text' (got {_type_name(text)})")
    if not text:
        raise BadArguments("'text' must not be empty")
    if len(text) > MAX_TEXT_CHARS:
        raise BadArguments(
            f"'text' is too long: {len(text)} > {MAX_TEXT_CHARS} characters; send it in chunks"
        )
    if _CONTROL_CHARS.search(text):
        raise BadArguments("'text' contains control characters (only tab/newline allowed)")
    return text


def clipboard_text_of(args: dict[str, Any]) -> str:
    text = args.get("text")
    if not isinstance(text, str):
        raise BadArguments(f"missing or non-string 'text' (got {_type_name(text)})")
    if not text:
        raise BadArguments("'text' must not be empty")
    if len(text) > MAX_CLIPBOARD_CHARS:
        raise BadArguments(f"'text' is too long: {len(text)} > {MAX_CLIPBOARD_CHARS} characters")
    if "\x00" in text:
        raise BadArguments("'text' contains a NUL character")
    return text


def is_ascii(text: str) -> bool:
    """Whether `CGEventKeyboardSetUnicodeString` can type it directly."""
    return bool(_ASCII.match(text))


def parse_key_combo(combo: str) -> tuple[tuple[str, ...], str]:
    """Return ``(modifiers, key)`` or raise ``bad_arguments``.

    Grammar: ``mod+mod+key`` with at least one key, e.g. ``cmd+shift+4``,
    ``enter``, ``esc``, ``cmd+v``. Whitespace around tokens is tolerated.
    """
    if not isinstance(combo, str) or not combo.strip():
        raise BadArguments("'combo' must be a non-empty string such as 'cmd+shift+4'")
    if len(combo) > MAX_COMBO_LEN:
        raise BadArguments(f"'combo' is too long: {len(combo)} > {MAX_COMBO_LEN}")
    tokens = [token.strip().lower() for token in combo.split("+")]
    if any(not token for token in tokens):
        raise BadArguments(f"malformed key combo '{combo}': empty token")
    key = tokens[-1]
    modifiers = tokens[:-1]
    for modifier in modifiers:
        if modifier not in MODIFIERS:
            raise BadArguments(
                f"unknown modifier '{modifier}' in '{combo}'",
                data={"allowed": sorted(MODIFIERS)},
            )
    if key in MODIFIERS:
        raise BadArguments(f"key combo '{combo}' has no key, only modifiers")
    if key not in NAMED_KEYS:
        raise BadArguments(
            f"unknown key '{key}' in '{combo}'",
            data={"hint": "use a single character, a digit, or a name such as 'enter'"},
        )
    # Deduplicate while keeping a deterministic order for the audit log.
    seen: list[str] = []
    for modifier in modifiers:
        if modifier not in seen:
            seen.append(modifier)
    return tuple(seen), key


def scroll_of(args: dict[str, Any]) -> tuple[int, int]:
    dx = as_int(args, "dx", default=0, minimum=-MAX_SCROLL, maximum=MAX_SCROLL)
    dy = as_int(args, "dy", default=0, minimum=-MAX_SCROLL, maximum=MAX_SCROLL)
    if dx == 0 and dy == 0:
        raise BadArguments("'scroll' needs a non-zero dx or dy")
    return dx, dy


def duration_of(args: dict[str, Any]) -> int:
    return as_int(args, "duration_ms", default=250, minimum=0, maximum=MAX_DURATION_MS)


__all__ = [
    "MAX_ACT_STEPS",
    "MAX_CLIPBOARD_CHARS",
    "MAX_COORD",
    "MAX_DISPLAYS",
    "MAX_SCROLL",
    "MAX_TEXT_CHARS",
    "MAX_WAIT_MS",
    "MIN_COORD",
    "MODIFIERS",
    "NAMED_KEYS",
    "as_float",
    "as_int",
    "as_str",
    "bool_of",
    "button_of",
    "center_of",
    "clipboard_text_of",
    "display_of",
    "duration_of",
    "is_ascii",
    "languages_of",
    "optional_int",
    "optional_str",
    "parse_key_combo",
    "parse_ref",
    "point_of",
    "ref_of",
    "region_of",
    "scroll_of",
    "steps_of",
    "text_of",
    "window_id_of",
]
