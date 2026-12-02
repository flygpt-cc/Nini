#!/usr/bin/env python3
"""Real-machine smoke test for the computer-use MCP server (macOS only).

Everything else in this package is tested against a fake helper so CI never
touches a screen. This script is the opposite: it compiles the real Swift helper,
probes the real TCC state and — only where the OS allows it — captures a
screenshot and moves the mouse for real. It is deliberately harmless:

* the mouse is moved by a few points and moved **back**;
* the only key it presses is ``esc`` (a no-op in every app);
* the only screenshot is written under ``~/.nini/computer-use``.

Usage::

    uv run python apps/nini-computer-use/scripts/smoke.py          # full run
    uv run python apps/nini-computer-use/scripts/smoke.py --json   # machine-readable

Exit code is 0 when every step either passed or was cleanly reported as
"permission not granted" (that is a valid machine state, not a bug), 1 when a
step that should have worked failed.
"""

from __future__ import annotations

import argparse
import json
import os
import stat
import sys
from pathlib import Path

APP_DIR = Path(__file__).resolve().parents[1]
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from nini_computer_use.errors import CuError  # noqa: E402
from nini_computer_use.helper import HelperClient  # noqa: E402
from nini_computer_use.paths import state_dir  # noqa: E402

NUDGE = (40, 30)


class Report:
    def __init__(self) -> None:
        self.steps: list[dict[str, object]] = []
        self.failed = 0

    def add(self, step: str, status: str, detail: object = None) -> None:
        self.steps.append({"step": step, "status": status, "detail": detail})
        mark = {"pass": "PASS", "skip": "SKIP", "fail": "FAIL"}[status]
        suffix = f" — {detail}" if detail is not None else ""
        print(f"[{mark}] {step}{suffix}")

    def failed_step(self, step: str, detail: object) -> None:
        self.failed += 1
        self.add(step, "fail", detail)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--json", action="store_true", help="print the full report as JSON")
    parser.add_argument(
        "--no-screenshot",
        action="store_true",
        help="skip the screenshot step (useful when it would be unreadable)",
    )
    args = parser.parse_args(argv)
    if sys.platform != "darwin":
        print("smoke.py: this helper is macOS-only", file=sys.stderr)
        return 2

    report = Report()
    helper = HelperClient()

    # 1. compile the real Swift helper through the production code path
    try:
        binary = helper.ensure()
    except CuError as exc:
        report.failed_step("build helper", exc.payload())
        return _finish(report, args)
    mode = stat.S_IMODE(binary.stat().st_mode)
    report.add(
        "build helper",
        "pass" if mode & 0o100 and binary.stat().st_size > 10_000 else "fail",
        {"path": str(binary), "bytes": binary.stat().st_size, "mode": oct(mode)},
    )

    # 2. permissions
    permissions = helper.call("permissions")
    report.add(
        "permissions",
        "pass",
        {
            "accessibility": permissions["accessibility"],
            "screen_recording": permissions["screen_recording"],
        },
    )
    accessibility = bool(permissions["accessibility"])
    screen = bool(permissions["screen_recording"])

    # 3. read-only state: pointer and frontmost app
    try:
        position = helper.call("position")
        report.add("position", "pass", position)
    except CuError as exc:
        report.failed_step("position", exc.payload())

    try:
        front = helper.call("frontmost")
        report.add("frontmost", "pass", {"app": front.get("app"), "bundle": front.get("bundle_id")})
    except CuError as exc:
        report.failed_step("frontmost", exc.payload())

    # 4. screenshot
    if args.no_screenshot:
        report.add("screenshot", "skip", "--no-screenshot")
    elif not screen:
        report.add("screenshot", "skip", "Screen Recording not granted for this host")
    else:
        target = state_dir() / "smoke.png"
        try:
            meta = helper.call("screenshot", "--out", str(target), "--display", 0)
            data = target.read_bytes()
            report.add(
                "screenshot",
                "pass" if data[:8] == b"\x89PNG\r\n\x1a\n" else "fail",
                {
                    "path": str(target),
                    "png_bytes": len(data),
                    "width": meta.get("width"),
                    "height": meta.get("height"),
                    "scale": meta.get("scale"),
                },
            )
        except CuError as exc:
            report.failed_step("screenshot", exc.payload())

    # 5. mouse move + read back + restore
    if not accessibility:
        report.add("mouse_move", "skip", "Accessibility not granted for this host")
    else:
        try:
            start = helper.call("position")
            target = (int(start["x"]) + NUDGE[0], int(start["y"]) + NUDGE[1])
            moved = helper.call("move", "--x", target[0], "--y", target[1])
            delta = (int(moved["x"]) - int(start["x"]), int(moved["y"]) - int(start["y"]))
            helper.call("move", "--x", int(start["x"]), "--y", int(start["y"]))
            report.add(
                "mouse_move",
                "pass" if delta != (0, 0) else "fail",
                {"from": {"x": start["x"], "y": start["y"]}, "delta": delta, "restored": True},
            )
        except CuError as exc:
            report.failed_step("mouse_move", exc.payload())

    # 6. a harmless key press
    if not accessibility:
        report.add("key esc", "skip", "Accessibility not granted for this host")
    else:
        try:
            report.add("key esc", "pass", helper.call("key", "--combo", "esc"))
        except CuError as exc:
            report.failed_step("key esc", exc.payload())

    # 7. window list
    if not screen:
        report.add("list_windows", "skip", "Screen Recording not granted for this host")
    else:
        try:
            windows = helper.call("windows").get("windows", [])
            report.add("list_windows", "pass", {"count": len(windows), "first": windows[:1]})
        except CuError as exc:
            report.failed_step("list_windows", exc.payload())

    return _finish(report, args)


def _finish(report: Report, args: argparse.Namespace) -> int:
    passed = sum(1 for step in report.steps if step["status"] == "pass")
    skipped = sum(1 for step in report.steps if step["status"] == "skip")
    print(f"\n{passed} passed, {skipped} skipped (permission), {report.failed} failed")
    if args.json:
        print(json.dumps(report.steps, ensure_ascii=False, indent=2))
    if report.failed:
        print(
            "Hint: run `nini-computer-use --doctor` for the permission deeplinks; "
            "grant them to the app hosting this process (Terminal/iTerm2/Nini).",
            file=sys.stderr,
        )
        return 1
    if skipped:
        bypass = os.environ.get("NINI_CU_SKIP_PERMISSION_PRECHECK", "")
        print(
            f"Note: NINI_CU_SKIP_PERMISSION_PRECHECK={bypass!r} only bypasses the "
            "preflight; the OS still drops unpermitted events."
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
