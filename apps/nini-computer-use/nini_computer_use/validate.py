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
    "MAX_COORD",
    "MAX_DISPLAYS",
    "MAX_SCROLL",
    "MAX_TEXT_CHARS",
    "MIN_COORD",
    "MODIFIERS",
    "NAMED_KEYS",
    "as_float",
    "as_int",
    "as_str",
    "button_of",
    "display_of",
    "duration_of",
    "is_ascii",
    "parse_key_combo",
    "point_of",
    "region_of",
    "scroll_of",
    "text_of",
]
