"""Tool catalog and execution for the computer-use MCP server.

One class, :class:`ComputerUseService`, owns the whole policy chain so the MCP
transport stays a dumb dispatcher:

    validate → permission probe → safety guard → helper call → audit → MCP result

Results follow the MCP ``tools/call`` shape. Successful calls return a text
content block carrying the JSON payload (plus an ``image/png`` block for
``screenshot``). Runtime failures return ``isError: true`` with the structured
error in ``structuredContent.error`` so a model can branch on ``code``;
``bad_arguments`` is raised to the transport and becomes JSON-RPC ``-32602``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import time
import uuid
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from . import __version__, safety, validate
from .audit import AuditLog
from .errors import BadArguments, CuError, HelperFailed
from .helper import HelperClient
from .paths import environ_of, last_screenshot_path
from .permissions import PermissionProbe

SERVER_NAME = "nini-computer-use"
SERVER_VERSION = __version__
INSTRUCTIONS = (
    "macOS computer-use tools. Screenshots stay on this machine "
    "(~/.nini/computer-use/last.png); every call is appended to "
    "~/.nini/computer-use/audit.jsonl. Input tools need Accessibility, screenshot and "
    "list_windows need Screen Recording — a permission_denied error carries the System "
    "Settings deeplink. Clicking or typing into Security settings / Keychain UI is refused."
)

# A single MCP line must fit the client's read buffer (8 MiB in nini-core, with
# base64 inflating by 4/3). Refuse rather than emit a line the client drops.
MAX_IMAGE_BYTES = 5 * 1024 * 1024

TOOL_SPECS: tuple[dict[str, Any], ...] = (
    {
        "name": "screenshot",
        "title": "Screenshot",
        "description": (
            "Capture a display (or a region of it) as PNG. The image is returned as an "
            "MCP image block and also saved to ~/.nini/computer-use/last.png. "
            "Needs macOS Screen Recording permission."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "display": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": validate.MAX_DISPLAYS - 1,
                    "default": 0,
                    "description": "Display index, 0 = main display.",
                },
                "region": {
                    "type": "object",
                    "description": "Optional capture rectangle in screen points.",
                    "properties": {
                        "x": {"type": "integer"},
                        "y": {"type": "integer"},
                        "w": {"type": "integer", "minimum": 1},
                        "h": {"type": "integer", "minimum": 1},
                    },
                    "required": ["x", "y", "w", "h"],
                },
            },
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "list_windows",
        "title": "List windows",
        "description": (
            "List visible on-screen windows with app name, title, bounds (points), pid and "
            "z-order hint (frontmost app first). Needs Screen Recording permission for titles."
        ),
        "inputSchema": {"type": "object", "properties": {}},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "mouse_move",
        "title": "Move mouse",
        "description": "Move the pointer to absolute screen coordinates (points).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer", "description": "Absolute x in screen points."},
                "y": {"type": "integer", "description": "Absolute y in screen points."},
            },
            "required": ["x", "y"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "click",
        "title": "Click",
        "description": (
            "Click at absolute screen coordinates with the left (default) or right button."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "button": {"type": "string", "enum": ["left", "right"], "default": "left"},
            },
            "required": ["x", "y"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "double_click",
        "title": "Double click",
        "description": "Double-click at absolute screen coordinates.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "button": {"type": "string", "enum": ["left", "right"], "default": "left"},
            },
            "required": ["x", "y"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "drag",
        "title": "Drag",
        "description": (
            "Press at `from`, move to `to` and release, in screen points. "
            "Use it to move windows, select text or drag files."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "from": {
                    "type": "object",
                    "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
                    "required": ["x", "y"],
                },
                "to": {
                    "type": "object",
                    "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
                    "required": ["x", "y"],
                },
                "button": {"type": "string", "enum": ["left", "right"], "default": "left"},
                "duration_ms": {"type": "integer", "minimum": 0, "maximum": 5000, "default": 250},
            },
            "required": ["from", "to"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "type_text",
        "title": "Type text",
        "description": (
            "Type text into the frontmost app. ASCII is sent as key events; anything with "
            "non-ASCII characters (e.g. Chinese) is pasted via the clipboard + Cmd+V and the "
            "previous text clipboard is restored. Refused when Keychain Access or System "
            "Settings is frontmost."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": validate.MAX_TEXT_CHARS,
                }
            },
            "required": ["text"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "key",
        "title": "Press keys",
        "description": (
            "Press a key or shortcut in the frontmost app, e.g. 'cmd+shift+4', 'enter', 'esc', "
            "'cmd+v'. Modifiers: cmd, ctrl, alt/option, shift, fn."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "combo": {"type": "string", "minLength": 1, "maxLength": validate.MAX_COMBO_LEN}
            },
            "required": ["combo"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "scroll",
        "title": "Scroll",
        "description": "Scroll the frontmost window by pixel deltas (dy>0 scrolls content up).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "dx": {
                    "type": "integer",
                    "minimum": -validate.MAX_SCROLL,
                    "maximum": validate.MAX_SCROLL,
                    "default": 0,
                },
                "dy": {
                    "type": "integer",
                    "minimum": -validate.MAX_SCROLL,
                    "maximum": validate.MAX_SCROLL,
                    "default": 0,
                },
            },
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
)

TOOL_NAMES: tuple[str, ...] = tuple(spec["name"] for spec in TOOL_SPECS)


def _text_result(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "content": [
            {"type": "text", "text": json.dumps(payload, ensure_ascii=False, separators=(",", ":"))}
        ],
        "structuredContent": payload,
        "isError": False,
    }


def error_result(error: CuError) -> dict[str, Any]:
    body = error.payload()
    return {
        "content": [{"type": "text", "text": json.dumps({"error": body}, ensure_ascii=False)}],
        "structuredContent": {"error": body},
        "isError": True,
    }


class ComputerUseService:
    """Policy + execution behind the MCP tool surface."""

    def __init__(
        self,
        *,
        helper: HelperClient | None = None,
        audit: AuditLog | None = None,
        probe: PermissionProbe | None = None,
        environ: Mapping[str, str] | None = None,
        screenshot_path: str | Path | None = None,
    ) -> None:
        self.environ = environ_of(environ)
        self.helper = helper or HelperClient(environ=self.environ)
        self.audit = audit or AuditLog()
        self.probe = probe or PermissionProbe(self.helper)
        self.screenshot_path = (
            Path(screenshot_path)
            if screenshot_path is not None
            else last_screenshot_path(self.environ)
        )
        # Each capture also lands in <state>/shots/<stamp>-<rand>.png so two
        # consecutive screenshots never overwrite each other; last.png stays the
        # "newest one" pointer for humans and scripts.
        self.shots_dir = self.screenshot_path.parent / "shots"
        self._handlers: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {
            "screenshot": self._screenshot,
            "list_windows": self._list_windows,
            "mouse_move": self._mouse_move,
            "click": lambda args: self._click(args, count=1),
            "double_click": lambda args: self._click(args, count=2),
            "drag": self._drag,
            "type_text": self._type_text,
            "key": self._key,
            "scroll": self._scroll,
        }

    # -- discovery ---------------------------------------------------------
    def list_tools(self) -> list[dict[str, Any]]:
        return [json.loads(json.dumps(spec)) for spec in TOOL_SPECS]

    def info(self) -> dict[str, Any]:
        snapshot = self.probe.snapshot(refresh=True)
        return {
            "server": {"name": SERVER_NAME, "version": SERVER_VERSION},
            "helper": {
                "path": str(self.helper.binary),
                "mock": self.helper.is_mock,
                "exists": self.helper.binary.is_file(),
                "builds": self.helper.build_count,
            },
            "permissions": snapshot.to_payload(),
            "precheck_bypassed": self.probe.bypassed,
            "screenshot_path": str(self.screenshot_path),
            "audit_path": str(self.audit.path),
            "tools": list(TOOL_NAMES),
            "recent_calls": self.audit.tail(5),
        }

    # -- execution ---------------------------------------------------------
    def call_tool(self, name: str, arguments: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """Run one tool. Raises :class:`BadArguments`; returns an MCP result otherwise."""
        handler = self._handlers.get(name)
        if handler is None:
            raise BadArguments(
                f"unknown tool '{name}'",
                data={"tools": list(TOOL_NAMES)},
            )
        args = dict(arguments or {})
        started = time.monotonic()
        try:
            payload = handler(args)
        except BadArguments as exc:
            self.audit.record(
                name,
                args,
                ok=False,
                code=exc.code,
                duration_ms=_elapsed_ms(started),
            )
            raise
        except CuError as exc:
            self.audit.record(
                name,
                args,
                ok=False,
                code=exc.code,
                duration_ms=_elapsed_ms(started),
                extra=_error_extra(exc),
            )
            return error_result(exc)
        except Exception as exc:  # noqa: BLE001 - never take the server down
            self.audit.record(
                name,
                args,
                ok=False,
                code="internal_error",
                duration_ms=_elapsed_ms(started),
                extra={"type": type(exc).__name__},
            )
            return error_result(
                CuError(
                    f"internal error in '{name}': {type(exc).__name__}: {exc}",
                    code="internal_error",
                )
            )
        self.audit.record(name, args, ok=True, duration_ms=_elapsed_ms(started))
        # `screenshot` attaches the PNG bytes under a private key; lift it into a
        # real MCP image block and keep it out of structuredContent.
        image = payload.pop("_image_png", None) if isinstance(payload, dict) else None
        result = _text_result(payload)
        if isinstance(image, bytes):
            result["content"].insert(
                0,
                {
                    "type": "image",
                    "mimeType": "image/png",
                    "data": base64.b64encode(image).decode("ascii"),
                },
            )
        return result

    # -- guards ------------------------------------------------------------
    def _allow_protected(self) -> bool:
        return safety.allow_protected(self.helper.live_env())

    def _frontmost(self) -> dict[str, Any]:
        try:
            payload = self.helper.call("frontmost")
        except CuError:
            # A guard that cannot read the front app degrades to "unknown", not
            # to "blocked": refusing everything would make the tool useless.
            return {}
        return payload if isinstance(payload, dict) else {}

    def _window_at(self, x: int, y: int) -> dict[str, Any]:
        """Topmost window under a screen point, or ``{}`` when unknown.

        Owner / bundle id / bounds come from ``CGWindowListCopyWindowInfo`` and
        need no Screen Recording (only the title degrades to an empty string),
        so the coordinate guard keeps working without that grant.
        """
        try:
            payload = self.helper.call("window_at", "--x", x, "--y", y)
        except CuError:
            return {}
        window = payload.get("window") if isinstance(payload, dict) else None
        return window if isinstance(window, dict) else {}

    def _point_target(self, x: int, y: int) -> dict[str, Any]:
        """The app an input event posted at ``(x, y)`` would land on.

        Coordinate tools ask about the window *under the point*, not the
        frontmost app: a visible System Settings / Keychain window behind the
        Terminal is still clickable. Frontmost is only the fallback for when
        the window list cannot be read.
        """
        return self._window_at(x, y) or self._frontmost()

    def _pointer_target(self) -> dict[str, Any]:
        """The app under the mouse pointer (where a scroll lands)."""
        try:
            payload = self.helper.call("position")
            return self._point_target(int(payload.get("x", 0)), int(payload.get("y", 0)))
        except (CuError, TypeError, ValueError):
            return self._frontmost()

    # -- tools -------------------------------------------------------------
    def _screenshot(self, args: dict[str, Any]) -> dict[str, Any]:
        display = validate.display_of(args)
        region = validate.region_of(args)
        self.probe.require(screen_recording=True, tool="screenshot")
        latest = self.screenshot_path
        self.shots_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
        target = self.shots_dir / f"{stamp}-{uuid.uuid4().hex[:8]}.png"
        helper_args: list[str | int | float] = ["--out", str(target), "--display", display]
        if region is not None:
            helper_args += ["--region", ",".join(str(part) for part in region)]
        # The helper downscales in place until the PNG fits --max-bytes, so a
        # Retina/5K full-screen capture never fails with image_too_large.
        helper_args += ["--max-bytes", MAX_IMAGE_BYTES]
        meta = self.helper.call("screenshot", *helper_args, timeout=45.0)
        try:
            data = target.read_bytes()
        except OSError as exc:
            raise HelperFailed(f"screenshot was written but cannot be read: {exc}") from exc
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise HelperFailed("screenshot file is not a PNG")
        if len(data) > MAX_IMAGE_BYTES:
            raise HelperFailed(
                f"screenshot is {len(data)} bytes, over the {MAX_IMAGE_BYTES} byte limit; "
                "pass a smaller 'region' or a lower display index",
                code="image_too_large",
            )
        try:
            latest.write_bytes(data)
        except OSError:
            latest = target  # type: ignore[assignment]
        payload = {
            "path": str(target),
            "last_path": str(latest),
            "width": int(meta.get("width") or 0),
            "height": int(meta.get("height") or 0),
            "bytes": len(data),
            "scale": meta.get("scale"),
            "downscaled": bool(meta.get("downscaled")),
            "display": display,
            "region": list(region) if region else None,
            "sha256": hashlib.sha256(data).hexdigest(),
            "mimeType": "image/png",
            "_image_png": data,
        }
        return payload

    def _list_windows(self, args: dict[str, Any]) -> dict[str, Any]:
        del args
        self.probe.require(screen_recording=True, tool="list_windows")
        payload = self.helper.call("windows")
        windows = payload.get("windows")
        if not isinstance(windows, list):
            raise HelperFailed("helper returned no window list")
        front = self._frontmost()
        return {
            "count": len(windows),
            "frontmost": front.get("app") or None,
            "windows": windows[:200],
            "truncated": len(windows) > 200,
        }

    def _mouse_move(self, args: dict[str, Any]) -> dict[str, Any]:
        x = validate.as_int(args, "x")
        y = validate.as_int(args, "y")
        self.probe.require(accessibility=True, tool="mouse_move")
        payload = self.helper.call("move", "--x", x, "--y", y)
        return {
            "requested": {"x": x, "y": y},
            "position": {"x": int(payload.get("x", x)), "y": int(payload.get("y", y))},
        }

    def _click(self, args: dict[str, Any], *, count: int) -> dict[str, Any]:
        x = validate.as_int(args, "x")
        y = validate.as_int(args, "y")
        button = validate.button_of(args)
        tool = "double_click" if count == 2 else "click"
        self.probe.require(accessibility=True, tool=tool)
        safety.guard_frontmost(tool, self._point_target(x, y), allow=self._allow_protected())
        payload = self.helper.call(
            "click", "--x", x, "--y", y, "--button", button, "--count", count
        )
        return {
            "x": int(payload.get("x", x)),
            "y": int(payload.get("y", y)),
            "button": button,
            "count": count,
        }

    def _drag(self, args: dict[str, Any]) -> dict[str, Any]:
        from_x, from_y = validate.point_of(args, "from")
        to_x, to_y = validate.point_of(args, "to")
        button = validate.button_of(args)
        duration = validate.duration_of(args)
        self.probe.require(accessibility=True, tool="drag")
        allow = self._allow_protected()
        for px, py in ((from_x, from_y), (to_x, to_y)):
            safety.guard_frontmost("drag", self._point_target(px, py), allow=allow)
        self.helper.call(
            "drag",
            "--from-x",
            from_x,
            "--from-y",
            from_y,
            "--to-x",
            to_x,
            "--to-y",
            to_y,
            "--button",
            button,
            "--duration-ms",
            duration,
        )
        return {
            "from": {"x": from_x, "y": from_y},
            "to": {"x": to_x, "y": to_y},
            "button": button,
            "duration_ms": duration,
        }

    def _type_text(self, args: dict[str, Any]) -> dict[str, Any]:
        text = validate.text_of(args)
        self.probe.require(accessibility=True, tool="type_text")
        front = self._frontmost()
        safety.guard_frontmost("type_text", front, allow=self._allow_protected())
        ascii_only = validate.is_ascii(text)
        helper_args: list[str | int | float] = ["--text", text]
        if not ascii_only:
            helper_args.append("--paste")
        payload = self.helper.call("type", *helper_args, timeout=60.0)
        return {
            "chars": len(text),
            "mode": str(payload.get("mode") or ("unicode" if ascii_only else "paste")),
            "frontmost": front.get("app") or None,
        }

    def _key(self, args: dict[str, Any]) -> dict[str, Any]:
        combo = validate.as_str(args, "combo", max_length=validate.MAX_COMBO_LEN)
        modifiers, key = validate.parse_key_combo(combo)
        self.probe.require(accessibility=True, tool="key")
        allow = self._allow_protected()
        safety.guard_combo(modifiers, key, allow=allow)
        safety.guard_key(self._frontmost(), "+".join([*modifiers, key]), allow=allow)
        self.helper.call("key", "--combo", "+".join([*modifiers, key]))
        return {"combo": "+".join([*modifiers, key]), "modifiers": list(modifiers), "key": key}

    def _scroll(self, args: dict[str, Any]) -> dict[str, Any]:
        dx, dy = validate.scroll_of(args)
        self.probe.require(accessibility=True, tool="scroll")
        safety.guard_frontmost("scroll", self._pointer_target(), allow=self._allow_protected())
        self.helper.call("scroll", "--dx", dx, "--dy", dy)
        return {"dx": dx, "dy": dy}


def _elapsed_ms(started: float) -> int:
    return int(round((time.monotonic() - started) * 1000))


def _error_extra(error: CuError) -> dict[str, Any]:
    extra: dict[str, Any] = {}
    if error.deeplinks:
        extra["deeplinks"] = error.deeplinks
    if error.data:
        extra["data"] = error.data
    return extra


__all__ = [
    "INSTRUCTIONS",
    "MAX_IMAGE_BYTES",
    "SERVER_NAME",
    "SERVER_VERSION",
    "TOOL_NAMES",
    "TOOL_SPECS",
    "ComputerUseService",
    "error_result",
]
