#!/usr/bin/env python3
"""Deterministic stand-in for the compiled Swift helper, used by the test suite.

Why a separate process instead of monkeypatching: the tests then exercise the
exact seam that matters in production — argv marshalling, JSON parsing, exit
codes and stderr — without touching the user's screen, mouse or keyboard. The
real helper is only built and run by ``scripts/smoke.py``.

Controls (environment variables):

========================================  ==================================
``FAKE_HELPER_PERMISSIONS``               ``granted`` (default), ``denied``,
                                          ``accessibility``, ``screen``
``FAKE_HELPER_HOST_NAME``                 host app name (default ``Terminal``)
``FAKE_HELPER_HOST_BUNDLE``               host bundle id (default ``com.apple.Terminal``)
``FAKE_HELPER_FRONT_APP``                 frontmost app name (default Terminal)
``FAKE_HELPER_FRONT_BUNDLE``              frontmost bundle id
``FAKE_HELPER_WINDOW_APP``                app of the window under a point
                                          (default = FAKE_HELPER_FRONT_APP)
``FAKE_HELPER_WINDOW_BUNDLE``             bundle id of that window
``FAKE_HELPER_WINDOW_NONE``               ``1`` = ``window_at`` hits nothing
``FAKE_HELPER_CALLS``                     file to append one JSON line per call
``FAKE_HELPER_FAIL``                      ``nojson`` | ``crash``
``FAKE_HELPER_SCREENSHOT_WIDTH``          PNG width (default 320)
``FAKE_HELPER_SCREENSHOT_HEIGHT``         PNG height (default 200)
========================================  ==================================
"""

from __future__ import annotations

import json
import os
import struct
import sys
import zlib
from pathlib import Path


def _png(width: int, height: int, rgb: tuple[int, int, int] = (24, 32, 48)) -> bytes:
    """Minimal truecolour PNG (no filters) so tests can assert real dimensions."""
    signature = b"\x89PNG\r\n\x1a\n"
    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))

    def chunk(kind: bytes, payload: bytes) -> bytes:
        return (
            struct.pack(">I", len(payload))
            + kind
            + payload
            + struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF)
        )

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        signature
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(raw, 6))
        + chunk(b"IEND", b"")
    )


def _opt(name: str, default: str | None = None) -> str | None:
    args = sys.argv[2:]
    try:
        return args[args.index(name) + 1]
    except (ValueError, IndexError):
        return default


def _flag(name: str) -> bool:
    return name in sys.argv[2:]


def _record() -> None:
    path = os.environ.get("FAKE_HELPER_CALLS")
    if not path:
        return
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps({"argv": sys.argv[1:]}, ensure_ascii=False) + "\n")


def _fail(code: str, message: str, status: int) -> int:
    print(json.dumps({"ok": False, "error": {"code": code, "message": message}}))
    print(f"fake nini-cu: {code}: {message}", file=sys.stderr)
    return status


def _bundle_for(name: str) -> str:
    lowered = name.lower()
    if "safari" in lowered:
        return "com.apple.Safari"
    if "find" in lowered:
        return "com.apple.finder"
    return "com.apple.Terminal"


def _ax_tree() -> list[dict]:
    return [
        {"ref": "4242:0", "role": "AXApplication", "title": "Terminal"},
        {
            "ref": "4242:0.0",
            "role": "AXWindow",
            "title": "nini — pytest",
            "bounds": {"x": 0, "y": 0, "w": 1200, "h": 800},
        },
        {
            "ref": "4242:0.0.0",
            "role": "AXButton",
            "title": "Save",
            "bounds": {"x": 100, "y": 80, "w": 60, "h": 24},
            "actions": ["AXPress"],
            "enabled": True,
        },
        {
            "ref": "4242:0.0.1",
            "role": "AXStaticText",
            "value": "All changes saved",
            "bounds": {"x": 100, "y": 120, "w": 200, "h": 18},
        },
    ]


def _ax_node(path: str) -> dict | None:
    wanted = path.split(":")[-1]
    for node in _ax_tree():
        if node["ref"].split(":")[-1] == wanted:
            return dict(node, ref=f"4242:{wanted}")
    return None


def _ocr_lines() -> list[dict]:
    return [
        {"text": "Hello", "confidence": 0.98, "bounds": {"x": 10, "y": 12, "w": 40, "h": 16}},
        {"text": "Save", "confidence": 0.95, "bounds": {"x": 100, "y": 120, "w": 36, "h": 14}},
    ]


def main() -> int:
    if len(sys.argv) < 2:
        return _fail("usage", "missing command", 4)
    command = sys.argv[1]
    _record()

    failure = os.environ.get("FAKE_HELPER_FAIL", "")
    if failure == "nojson":
        print("fake nini-cu: not JSON at all", file=sys.stderr)
        return 2
    if failure == "crash":
        raise SystemExit(9)

    mode = os.environ.get("FAKE_HELPER_PERMISSIONS", "granted")
    accessibility = mode in {"granted", "accessibility"}
    screen = mode in {"granted", "screen"}

    if command == "permissions":
        host_name = os.environ.get("FAKE_HELPER_HOST_NAME", "Terminal")
        # An empty name simulates a daemon/launchd host: no bundle id, so the
        # hint must say "start from an authorized Terminal/Nini app".
        host_bundle = (
            ""
            if host_name == ""
            else os.environ.get("FAKE_HELPER_HOST_BUNDLE", "com.apple.Terminal")
        )
        host = {
            "pid": int(os.environ.get("FAKE_HELPER_HOST_PID", "100")),
            "name": host_name,
            "bundle_id": host_bundle,
        }
        print(
            json.dumps(
                {
                    "ok": True,
                    "accessibility": accessibility,
                    "screen_recording": screen,
                    "host": host,
                    "chain": [host],
                }
            )
        )
        return 0
    if command == "frontmost":
        print(
            json.dumps(
                {
                    "ok": True,
                    "app": os.environ.get("FAKE_HELPER_FRONT_APP", "Terminal"),
                    "bundle_id": os.environ.get("FAKE_HELPER_FRONT_BUNDLE", "com.apple.Terminal"),
                    "pid": 4242,
                }
            )
        )
        return 0
    if command == "windows":
        print(
            json.dumps(
                {
                    "ok": True,
                    "windows": [
                        {
                            "id": 101,
                            "app": "Terminal",
                            "title": "nini — pytest",
                            "pid": 4242,
                            "layer": 0,
                            "alpha": 1,
                            "bounds": {"x": 0, "y": 0, "w": 1200, "h": 800},
                        },
                        {
                            "id": 102,
                            "app": "Safari",
                            "title": "Nini",
                            "pid": 4343,
                            "layer": 0,
                            "alpha": 1,
                            "bounds": {"x": 100, "y": 80, "w": 900, "h": 700},
                        },
                    ],
                }
            )
        )
        return 0
    if command == "window_at":
        if os.environ.get("FAKE_HELPER_WINDOW_NONE") == "1":
            print(json.dumps({"ok": True}))
            return 0
        app = os.environ.get("FAKE_HELPER_WINDOW_APP") or os.environ.get(
            "FAKE_HELPER_FRONT_APP", "Terminal"
        )
        bundle = os.environ.get("FAKE_HELPER_WINDOW_BUNDLE") or os.environ.get(
            "FAKE_HELPER_FRONT_BUNDLE", "com.apple.Terminal"
        )
        print(
            json.dumps(
                {
                    "ok": True,
                    "window": {
                        "id": 42,
                        "app": app,
                        "title": "nini — pytest",
                        "pid": 4242,
                        "bundle_id": bundle,
                        "layer": 0,
                        "alpha": 1,
                        "bounds": {"x": 0, "y": 0, "w": 1200, "h": 800},
                    },
                }
            )
        )
        return 0
    if command == "position":
        print(json.dumps({"ok": True, "x": 10, "y": 20}))
        return 0
    if command == "move":
        print(json.dumps({"ok": True, "x": int(_opt("--x", "0")), "y": int(_opt("--y", "0"))}))
        return 0
    if command == "click":
        print(
            json.dumps(
                {
                    "ok": True,
                    "x": int(_opt("--x", "0")),
                    "y": int(_opt("--y", "0")),
                    "button": _opt("--button", "left"),
                    "count": int(_opt("--count", "1")),
                }
            )
        )
        return 0
    if command == "drag":
        print(json.dumps({"ok": True}))
        return 0
    if command == "type":
        print(
            json.dumps(
                {
                    "ok": True,
                    "mode": "paste" if _flag("--paste") else "unicode",
                    "chars": len(_opt("--text", "") or ""),
                }
            )
        )
        return 0
    if command == "key":
        print(json.dumps({"ok": True, "combo": _opt("--combo", "")}))
        return 0
    if command == "scroll":
        print(
            json.dumps({"ok": True, "dx": float(_opt("--dx", "0")), "dy": float(_opt("--dy", "0"))})
        )
        return 0
    if command == "screenshot":
        if not screen:
            return _fail("permission_denied", "Screen Recording permission is required", 3)
        out = Path(_opt("--out", "") or "")
        region = _opt("--region")
        if _opt("--window") == "999":
            return _fail("window_not_found", "no window with id 999", 5)
        width = int(os.environ.get("FAKE_HELPER_SCREENSHOT_WIDTH", "320"))
        height = int(os.environ.get("FAKE_HELPER_SCREENSHOT_HEIGHT", "200"))
        if region:
            _, _, width, height = (int(part) for part in region.split(","))
        out.parent.mkdir(parents=True, exist_ok=True)
        data = _png(width, height)
        out.write_bytes(data)
        print(
            json.dumps(
                {
                    "ok": True,
                    "path": str(out),
                    "width": width,
                    "height": height,
                    "bytes": len(data),
                    "scale": 2.0,
                }
            )
        )
        return 0
    if (
        command in {"window_info", "app_info", "ax", "ax_action", "window", "ocr"}
        and not accessibility
    ):
        if command in {"ax", "ax_action", "window"}:
            return _fail("permission_denied", "Accessibility permission is required", 3)
    if command == "window_info":
        wid = int(_opt("--id", "0") or 0)
        if wid == 999:
            return _fail("window_not_found", "no window with id 999", 5)
        print(
            json.dumps(
                {
                    "ok": True,
                    "window": {
                        "id": wid,
                        "app": os.environ.get("FAKE_HELPER_WINDOW_APP", "Terminal"),
                        "title": "nini — pytest",
                        "pid": 4242,
                        "bundle_id": os.environ.get(
                            "FAKE_HELPER_WINDOW_BUNDLE", "com.apple.Terminal"
                        ),
                        "layer": 0,
                        "alpha": 1,
                        "bounds": {"x": 0, "y": 0, "w": 1200, "h": 800},
                    },
                }
            )
        )
        return 0
    if command == "app_info":
        name = _opt("--app") or os.environ.get("FAKE_HELPER_FRONT_APP", "Terminal")
        bundle = os.environ.get("FAKE_HELPER_APP_BUNDLE") or (
            "com.apple.systempreferences" if "settings" in name.lower() else _bundle_for(name)
        )
        if _opt("--pid") == "999":
            return _fail("app_not_found", "no running application with pid 999", 4)
        print(json.dumps({"ok": True, "app": {"pid": 4242, "name": name, "bundle_id": bundle}}))
        return 0
    if command == "ax":
        app = {"pid": 4242, "name": _opt("--app") or "Terminal", "bundle_id": "com.apple.Terminal"}
        path = _opt("--path")
        if path is not None:
            node = _ax_node(path)
            if node is None:
                return _fail("element_not_found", f"no accessibility element at path {path}", 5)
            print(json.dumps({"ok": True, "app": app, "element": node}))
            return 0
        nodes = [] if os.environ.get("FAKE_HELPER_AX_EMPTY") == "1" else _ax_tree()
        print(
            json.dumps(
                {
                    "ok": True,
                    "app": app,
                    "nodes": nodes,
                    "count": len(nodes),
                    "truncated": False,
                }
            )
        )
        return 0
    if command == "ax_action":
        path = _opt("--path") or ""
        node = _ax_node(path)
        if node is None:
            return _fail("element_not_found", f"no accessibility element at path {path}", 5)
        app = {"pid": 4242, "name": "Terminal", "bundle_id": "com.apple.Terminal"}
        print(
            json.dumps(
                {
                    "ok": True,
                    "app": app,
                    "action": _opt("--action", "press"),
                    "element": node,
                }
            )
        )
        return 0
    if command == "window":
        wid = int(_opt("--id", "101") or 101)
        app = {
            "pid": 4242,
            "name": _opt("--app") or "Terminal",
            "bundle_id": _bundle_for(_opt("--app") or "Terminal"),
        }
        print(
            json.dumps(
                {"ok": True, "action": _opt("--action", "focus"), "app": app, "window_id": wid}
            )
        )
        return 0
    if command == "ocr":
        if not screen:
            return _fail("permission_denied", "Screen Recording permission is required", 3)
        lines = [] if os.environ.get("FAKE_HELPER_OCR_EMPTY") == "1" else _ocr_lines()
        print(
            json.dumps(
                {
                    "ok": True,
                    "width": 320,
                    "height": 200,
                    "scale": 2.0,
                    "lines": lines,
                    "count": len(lines),
                    "languages": (_opt("--languages") or "").split(",")
                    if _opt("--languages")
                    else [],
                }
            )
        )
        return 0
    if command == "clipboard_get":
        print(
            json.dumps(
                {
                    "ok": True,
                    "text": os.environ.get("FAKE_HELPER_CLIPBOARD_TEXT", "copied text"),
                    "types": ["public.utf8-plain-text"],
                    "has_image": False,
                }
            )
        )
        return 0
    if command == "clipboard_set":
        print(json.dumps({"ok": True, "chars": len(_opt("--text", "") or "")}))
        return 0
    return _fail("bad_arguments", f"unknown command '{command}'", 4)


if __name__ == "__main__":
    raise SystemExit(main())
