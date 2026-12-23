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

# Tools whose result is image data cannot run inside `act` (one result, one image).
ACT_BLOCKED = frozenset({"screenshot"})
AX_ACTIONS = frozenset({"press", "confirm", "show_menu", "cancel", "raise", "focus"})
WINDOW_ACTIONS = frozenset({"focus", "minimize", "restore"})
WAIT_KINDS = frozenset({"sleep", "frontmost", "window", "element"})

TOOL_SPECS: tuple[dict[str, Any], ...] = (
    {
        "name": "screenshot",
        "title": "Screenshot",
        "description": (
            "Capture a display, a region of it, or one window (id from list_windows) as "
            "PNG. The image is returned as an MCP image block and also saved to "
            "~/.nini/computer-use/last.png. Needs macOS Screen Recording permission."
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
                "window": {
                    "type": "integer",
                    "minimum": 1,
                    "description": (
                        "Window id from list_windows: capture just that window. "
                        "Cannot be combined with display or region."
                    ),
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
            "Click at absolute screen coordinates, or on an element by `ref` from read_ui "
            "(clicks the centre of its bounds). Left (default) or right button."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "ref": {
                    "type": "string",
                    "description": (
                        "Element ref from read_ui ('<pid>:<path>'); alternative to x/y."
                    ),
                },
                "button": {"type": "string", "enum": ["left", "right"], "default": "left"},
            },
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "double_click",
        "title": "Double click",
        "description": (
            "Double-click at absolute screen coordinates, or on an element by `ref` from read_ui."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "ref": {
                    "type": "string",
                    "description": (
                        "Element ref from read_ui ('<pid>:<path>'); alternative to x/y."
                    ),
                },
                "button": {"type": "string", "enum": ["left", "right"], "default": "left"},
            },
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
    {
        "name": "read_ui",
        "title": "Read UI tree",
        "description": (
            "Read an app's macOS accessibility tree (default: the frontmost app) as compact "
            "nodes: role, title, label, value, bounds, actions and a `ref`. Pass a ref to "
            "click / double_click / ax_action to act on that element instead of guessing "
            "pixel coordinates. A ref is '<pid>:<child path>' and stays valid while the tree "
            "keeps the same shape. Needs Accessibility permission."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "app": {
                    "type": "string",
                    "description": "App name or bundle id, e.g. 'Safari'; defaults to frontmost.",
                },
                "pid": {"type": "integer", "minimum": 1},
                "max_nodes": {"type": "integer", "minimum": 1, "maximum": 500, "default": 200},
                "max_depth": {"type": "integer", "minimum": 1, "maximum": 16, "default": 8},
                "include_offscreen": {
                    "type": "boolean",
                    "default": False,
                    "description": "Also return elements without on-screen bounds.",
                },
            },
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "ax_action",
        "title": "Element action",
        "description": (
            "Perform an accessibility action on an element from read_ui: press (default), "
            "confirm, show_menu, cancel, raise or focus. Reaches covered or partly "
            "off-screen controls a click would miss. Refused for protected apps."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "ref": {
                    "type": "string",
                    "description": "Element ref from read_ui, e.g. '4242:0.0.3'.",
                },
                "action": {
                    "type": "string",
                    "enum": ["press", "confirm", "show_menu", "cancel", "raise", "focus"],
                    "default": "press",
                },
            },
            "required": ["ref"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "window_action",
        "title": "Window action",
        "description": (
            "Focus (bring to front), minimize or restore one window: by `window` id from "
            "list_windows, or by `app` (its first accessibility window)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["focus", "minimize", "restore"]},
                "window": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Window id from list_windows.",
                },
                "app": {
                    "type": "string",
                    "description": "App name or bundle id; alternative to window.",
                },
            },
            "required": ["action"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "ocr",
        "title": "Read screen text (OCR)",
        "description": (
            "Recognize text on screen with the macOS Vision engine: capture a display, a "
            "region or one window and return text lines with confidence and pixel bounds. "
            "No image is attached, so this is the cheap way to read a screen. Needs Screen "
            "Recording permission."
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
                "window": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Window id from list_windows: read just that window.",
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
                "languages": {
                    "type": "array",
                    "maxItems": validate.MAX_LANGUAGES,
                    "items": {"type": "string"},
                    "description": (
                        "BCP-47 hints in priority order, e.g. ['zh-Hans', 'en-US']; "
                        "default: the system's automatic order."
                    ),
                },
            },
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "clipboard_get",
        "title": "Read clipboard",
        "description": (
            "Read the general pasteboard: its text, its real character count and the "
            "pasteboard types; has_image says whether an image is on it."
        ),
        "inputSchema": {"type": "object", "properties": {}},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "clipboard_set",
        "title": "Write clipboard",
        "description": (
            "Replace the general pasteboard's text (non-text content is cleared). Pair it "
            "with key 'cmd+v' to paste into an app."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": validate.MAX_CLIPBOARD_CHARS,
                }
            },
            "required": ["text"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "wait",
        "title": "Wait",
        "description": (
            "Wait for the UI to settle before the next step: a fixed delay (for='sleep', ms); "
            "the frontmost app (for='frontmost', app); a window title appearing (for='window', "
            "app and/or text) or an accessibility element appearing (for='element', app and "
            "text and/or role). Polls every interval_ms until timeout_ms, then returns "
            "satisfied:false (not an error)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "for": {
                    "type": "string",
                    "enum": ["sleep", "frontmost", "window", "element"],
                    "default": "sleep",
                },
                "ms": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": validate.MAX_WAIT_MS,
                    "description": "Delay in milliseconds, for for='sleep'.",
                },
                "app": {
                    "type": "string",
                    "description": "App name or bundle id substring (frontmost/window/element).",
                },
                "text": {
                    "type": "string",
                    "description": (
                        "Case-insensitive substring: a window title (for='window'), or an "
                        "element's title/label/value (for='element')."
                    ),
                },
                "role": {
                    "type": "string",
                    "description": "Accessibility role filter for for='element', e.g. 'AXButton'.",
                },
                "timeout_ms": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": validate.MAX_WAIT_MS,
                    "default": 5000,
                },
                "interval_ms": {"type": "integer", "minimum": 20, "maximum": 5000, "default": 200},
            },
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "act",
        "title": "Run a batch of actions",
        "description": (
            "Run up to 20 tool calls in order inside one request, e.g. click + type_text + "
            "key. The step list is checked before the first step runs and execution stops "
            "at the first failure, returning every step's result. 'act' cannot be nested "
            "and 'screenshot' is not allowed inside a batch."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": validate.MAX_ACT_STEPS,
                    "items": {
                        "type": "object",
                        "properties": {
                            "tool": {"type": "string"},
                            "args": {"type": "object"},
                        },
                        "required": ["tool"],
                    },
                },
            },
            "required": ["steps"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
)

TOOL_NAMES: tuple[str, ...] = tuple(spec["name"] for spec in TOOL_SPECS)
# `act` may batch any tool except itself; ACT_BLOCKED are rejected separately.
ACT_ALLOWED = frozenset(name for name in TOOL_NAMES if name != "act")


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
            "read_ui": self._read_ui,
            "ax_action": self._ax_action,
            "window_action": self._window_action,
            "ocr": self._ocr,
            "clipboard_get": self._clipboard_get,
            "clipboard_set": self._clipboard_set,
            "wait": self._wait,
            "act": self._act,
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
        # A batch (`act`) that stopped on a failing step still returns the partial
        # result; the handler sets this private marker so the outcome is isError.
        is_error = bool(payload.pop("_is_error", False)) if isinstance(payload, dict) else False
        self.audit.record(
            name,
            args,
            ok=not is_error,
            code="step_failed" if is_error else None,
            duration_ms=_elapsed_ms(started),
            extra={"failed": payload.get("failed")} if is_error else None,
        )
        # `screenshot` attaches the PNG bytes under a private key; lift it into a
        # real MCP image block and keep it out of structuredContent.
        image = payload.pop("_image_png", None) if isinstance(payload, dict) else None
        result = _text_result(payload)
        if is_error:
            result["isError"] = True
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
        window = validate.optional_int(args, "window", minimum=1, maximum=validate.MAX_WINDOW_ID)
        if window is not None and (region is not None or display != 0):
            raise BadArguments("'window' cannot be combined with 'display' or 'region'")
        self.probe.require(screen_recording=True, tool="screenshot")
        latest = self.screenshot_path
        self.shots_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
        target = self.shots_dir / f"{stamp}-{uuid.uuid4().hex[:8]}.png"
        helper_args: list[str | int | float] = ["--out", str(target)]
        if window is not None:
            # One window (id from list_windows): the helper resolves its bounds
            # including the title bar, so no region arithmetic is needed.
            helper_args += ["--window", window]
        else:
            helper_args += ["--display", display]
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
            "window": window,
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
        button = validate.button_of(args)
        ref = validate.optional_str(args, "ref", max_length=64)
        tool = "double_click" if count == 2 else "click"
        if ref is None:
            x = validate.as_int(args, "x")
            y = validate.as_int(args, "y")
        self.probe.require(accessibility=True, tool=tool)
        if ref is not None:
            # Element ref from read_ui: click the centre of its bounds, so the
            # coordinates come from the live tree instead of the model's guess.
            x, y = self._center_for_ref(ref)
        safety.guard_frontmost(tool, self._point_target(x, y), allow=self._allow_protected())
        payload = self.helper.call(
            "click", "--x", x, "--y", y, "--button", button, "--count", count
        )
        out = {
            "x": int(payload.get("x", x)),
            "y": int(payload.get("y", y)),
            "button": button,
            "count": count,
        }
        if ref is not None:
            out["ref"] = ref
        return out

    # -- accessibility tree / windows ---------------------------------------
    def _app_info(self, *, pid: int | None = None, app: str | None = None) -> dict[str, Any]:
        """Resolve a running app through the helper (a pid wins over a name)."""
        if pid is not None:
            payload = self.helper.call("app_info", "--pid", pid)
        else:
            payload = self.helper.call("app_info", "--app", app or "")
        info = payload.get("app")
        return info if isinstance(info, dict) else {}

    def _element(self, ref: str) -> dict[str, Any]:
        """Resolve a read_ui ref to its live node through the helper."""
        pid, path = validate.parse_ref(ref)
        payload = self.helper.call("ax", "--pid", pid, "--path", path, timeout=15.0)
        node = payload.get("element")
        if not isinstance(node, dict):
            raise HelperFailed(f"no accessibility element at ref '{ref}'", code="element_not_found")
        return node

    def _center_for_ref(self, ref: str) -> tuple[int, int]:
        return validate.center_of(self._element(ref).get("bounds"), ref)

    def _read_ui(self, args: dict[str, Any]) -> dict[str, Any]:
        app = validate.optional_str(args, "app", max_length=200)
        pid = validate.optional_int(args, "pid", minimum=1, maximum=validate.MAX_WINDOW_ID)
        max_nodes = validate.as_int(args, "max_nodes", default=200, minimum=1, maximum=500)
        max_depth = validate.as_int(args, "max_depth", default=8, minimum=1, maximum=16)
        include_offscreen = validate.bool_of(args, "include_offscreen")
        if app and pid:
            raise BadArguments("pass either 'app' or 'pid', not both")
        self.probe.require(accessibility=True, tool="read_ui")
        helper_args: list[str | int | float] = ["--max-nodes", max_nodes, "--max-depth", max_depth]
        if app:
            helper_args += ["--app", app]
        if pid:
            helper_args += ["--pid", pid]
        if include_offscreen:
            helper_args.append("--include-offscreen")
        payload = self.helper.call("ax", *helper_args, timeout=30.0)
        nodes = payload.get("nodes")
        nodes = nodes if isinstance(nodes, list) else []
        return {
            "app": payload.get("app") or {},
            "count": len(nodes),
            "truncated": bool(payload.get("truncated")),
            "nodes": nodes,
        }

    def _ax_action(self, args: dict[str, Any]) -> dict[str, Any]:
        ref = validate.as_str(args, "ref", max_length=64)
        action = validate.as_str(args, "action", default="press", choices=AX_ACTIONS)
        pid, path = validate.ref_of(args)
        self.probe.require(accessibility=True, tool="ax_action")
        app = self._app_info(pid=pid)
        safety.guard_frontmost(
            "ax_action",
            {"app": app.get("name"), "bundle_id": app.get("bundle_id")},
            allow=self._allow_protected(),
        )
        payload = self.helper.call("ax_action", "--pid", pid, "--path", path, "--action", action)
        out: dict[str, Any] = {"ref": ref, "action": action, "app": payload.get("app") or app}
        element = payload.get("element")
        if isinstance(element, dict):
            out["element"] = element
        return out

    def _window_action(self, args: dict[str, Any]) -> dict[str, Any]:
        action = validate.as_str(args, "action", choices=WINDOW_ACTIONS)
        window = validate.optional_int(args, "window", minimum=1, maximum=validate.MAX_WINDOW_ID)
        app = validate.optional_str(args, "app", max_length=200)
        if window is None and not app:
            raise BadArguments("'window_action' needs 'window' (an id from list_windows) or 'app'")
        if window is not None and app:
            raise BadArguments("pass either 'window' or 'app', not both")
        self.probe.require(accessibility=True, tool="window_action")
        if window is not None:
            info = self.helper.call("window_info", "--id", window).get("window") or {}
            target = {"app": info.get("app"), "bundle_id": info.get("bundle_id")}
            helper_args: list[str | int | float] = ["--action", action, "--id", window]
        else:
            info = self._app_info(app=app)
            target = {"app": info.get("name"), "bundle_id": info.get("bundle_id")}
            helper_args = ["--action", action, "--app", app]
        safety.guard_frontmost("window_action", target, allow=self._allow_protected())
        payload = self.helper.call("window", *helper_args)
        return {
            "action": action,
            "app": payload.get("app") or info,
            "window_id": int(payload.get("window_id") or 0),
        }

    def _ocr(self, args: dict[str, Any]) -> dict[str, Any]:
        display = validate.display_of(args)
        window = validate.optional_int(args, "window", minimum=1, maximum=validate.MAX_WINDOW_ID)
        region = validate.region_of(args)
        languages = validate.languages_of(args)
        if window is not None and (region is not None or display != 0):
            raise BadArguments("'window' cannot be combined with 'display' or 'region'")
        self.probe.require(screen_recording=True, tool="ocr")
        helper_args: list[str | int | float] = []
        if window is not None:
            helper_args += ["--window", window]
        else:
            helper_args += ["--display", display]
            if region is not None:
                helper_args += ["--region", ",".join(str(part) for part in region)]
        if languages:
            helper_args += ["--languages", ",".join(languages)]
        payload = self.helper.call("ocr", *helper_args, timeout=60.0)
        lines = payload.get("lines")
        lines = lines if isinstance(lines, list) else []
        return {
            "width": int(payload.get("width") or 0),
            "height": int(payload.get("height") or 0),
            "scale": payload.get("scale"),
            "display": display,
            "window": window,
            "region": list(region) if region else None,
            "languages": payload.get("languages") or languages,
            "count": len(lines),
            "lines": lines,
        }

    def _clipboard_get(self, args: dict[str, Any]) -> dict[str, Any]:
        del args
        payload = self.helper.call("clipboard_get")
        text = str(payload.get("text") or "")
        out: dict[str, Any] = {
            "text": text[: validate.MAX_CLIPBOARD_CHARS],
            "chars": len(text),
            "types": payload.get("types") or [],
            "has_image": bool(payload.get("has_image")),
        }
        if len(text) > validate.MAX_CLIPBOARD_CHARS:
            out["truncated"] = True
        return out

    def _clipboard_set(self, args: dict[str, Any]) -> dict[str, Any]:
        text = validate.clipboard_text_of(args)
        payload = self.helper.call("clipboard_set", "--text", text)
        return {"chars": int(payload.get("chars") or len(text))}

    def _wait(self, args: dict[str, Any]) -> dict[str, Any]:
        kind = validate.as_str(args, "for", default="sleep", choices=WAIT_KINDS)
        if kind == "sleep":
            ms = validate.as_int(args, "ms", minimum=1, maximum=validate.MAX_WAIT_MS)
            time.sleep(ms / 1000)
            return {"for": "sleep", "satisfied": True, "waited_ms": ms, "attempts": 1}
        app = validate.optional_str(args, "app", max_length=200)
        text = validate.optional_str(args, "text", max_length=200)
        role = validate.optional_str(args, "role", max_length=64)
        timeout = validate.as_int(
            args, "timeout_ms", default=5000, minimum=0, maximum=validate.MAX_WAIT_MS
        )
        interval = validate.as_int(args, "interval_ms", default=200, minimum=20, maximum=5000)
        probe = self._condition_probe(kind, app=app, text=text, role=role)
        started = time.monotonic()
        deadline = started + timeout / 1000
        attempts = 0
        while True:
            attempts += 1
            satisfied, snapshot = probe()
            if satisfied or time.monotonic() >= deadline:
                break
            time.sleep(min(interval / 1000, max(0.01, deadline - time.monotonic())))
        out: dict[str, Any] = {
            "for": kind,
            "satisfied": satisfied,
            "waited_ms": _elapsed_ms(started),
            "attempts": attempts,
        }
        out.update(snapshot)
        return out

    def _condition_probe(
        self, kind: str, *, app: str | None, text: str | None, role: str | None
    ) -> Callable[[], tuple[bool, dict[str, Any]]]:
        """Build the (cheap, idempotent) check that `wait` polls."""
        if kind == "frontmost":
            if not app:
                raise BadArguments("wait for='frontmost' needs 'app'")
            needle = app

            def probe_frontmost() -> tuple[bool, dict[str, Any]]:
                front = self._frontmost()
                matched = _app_matches(front.get("app"), front.get("bundle_id"), needle)
                return matched, {
                    "frontmost": {"app": front.get("app"), "bundle_id": front.get("bundle_id")}
                }

            return probe_frontmost
        if kind == "window":
            if not app and not text:
                raise BadArguments("wait for='window' needs 'app' and/or 'text'")
            self.probe.require(screen_recording=True, tool="wait")
            needle_app, needle_text = app, (text or "").lower()

            def probe_window() -> tuple[bool, dict[str, Any]]:
                payload = self.helper.call("windows")
                windows = payload.get("windows")
                for window in windows if isinstance(windows, list) else []:
                    if not isinstance(window, dict):
                        continue
                    if needle_app and not _app_matches(
                        window.get("app"), window.get("bundle_id"), needle_app
                    ):
                        continue
                    if needle_text and needle_text not in str(window.get("title") or "").lower():
                        continue
                    return True, {"window": window}
                return False, {}

            return probe_window
        if not app:
            raise BadArguments("wait for='element' needs 'app'")
        if not text and not role:
            raise BadArguments("wait for='element' needs 'text' and/or 'role'")
        self.probe.require(accessibility=True, tool="wait")
        needle_text = (text or "").lower()

        def probe_element() -> tuple[bool, dict[str, Any]]:
            payload = self.helper.call(
                "ax", "--app", app, "--max-nodes", 300, "--max-depth", 10, timeout=20.0
            )
            nodes = payload.get("nodes")
            for node in nodes if isinstance(nodes, list) else []:
                if not isinstance(node, dict):
                    continue
                if role and str(node.get("role") or "") != role:
                    continue
                if needle_text and not _node_has_text(node, needle_text):
                    continue
                return True, {"element": node}
            return False, {}

        return probe_element

    def _act(self, args: dict[str, Any]) -> dict[str, Any]:
        steps = validate.steps_of(args, allowed=ACT_ALLOWED)
        for index, (tool, _) in enumerate(steps):
            if tool in ACT_BLOCKED:
                raise BadArguments(
                    f"steps[{index}].tool '{tool}' cannot run inside 'act' "
                    "(it returns image data); call it on its own",
                    data={"blocked": sorted(ACT_BLOCKED)},
                )
        results: list[dict[str, Any]] = []
        failed: dict[str, Any] | None = None
        for index, (tool, step_args) in enumerate(steps):
            try:
                payload = self._handlers[tool](step_args)
            except CuError as exc:
                failed = {"index": index, "tool": tool, "error": exc.payload()}
                results.append({"tool": tool, "ok": False, "error": exc.payload()})
                break
            payload.pop("_image_png", None)
            results.append({"tool": tool, "ok": True, "result": payload})
        out: dict[str, Any] = {"ok": failed is None, "count": len(results), "steps": results}
        if failed is not None:
            out["failed"] = failed
            out["_is_error"] = True
        return out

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


def _app_matches(name: Any, bundle_id: Any, needle: str) -> bool:
    """Case-insensitive substring match against an app's name or bundle id."""
    wanted = safety.normalize_app(needle) or str(needle or "").strip().lower()
    if not wanted:
        return False
    return any(wanted in str(value or "").lower() for value in (name, bundle_id) if value)


def _node_has_text(node: dict[str, Any], needle: str) -> bool:
    fields = (node.get("title"), node.get("label"), node.get("value"))
    return any(needle in str(value or "").lower() for value in fields if value)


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
