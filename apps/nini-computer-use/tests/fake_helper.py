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
                            "app": "Terminal",
                            "title": "nini — pytest",
                            "pid": 4242,
                            "layer": 0,
                            "alpha": 1,
                            "bounds": {"x": 0, "y": 0, "w": 1200, "h": 800},
                        },
                        {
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
    return _fail("bad_arguments", f"unknown command '{command}'", 4)


if __name__ == "__main__":
    raise SystemExit(main())
