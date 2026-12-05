"""``python -m nini_computer_use`` — entrypoint for the MCP server.

No arguments: speak MCP over stdio (what ``~/.nini/mcp.json`` starts).
``--info``: print one JSON object describing helper, permissions, tools and the
last audit entries (what a human runs when something does not work).
``--doctor``: same probe with human-readable sentences and a non-zero exit when
a permission is missing.
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
from typing import Any

from . import __version__
from .audit import AuditLog
from .server import McpServer
from .tools import SERVER_NAME, TOOL_NAMES, ComputerUseService


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="nini-computer-use",
        description="Nini computer-use MCP server (macOS screenshot + input injection)",
    )
    parser.add_argument("--version", action="store_true", help="print the version and exit")
    parser.add_argument(
        "--info", action="store_true", help="print helper/permissions/tools as JSON and exit"
    )
    parser.add_argument(
        "--doctor", action="store_true", help="human-readable permission check (exit 1 if missing)"
    )
    parser.add_argument(
        "--no-precompile",
        action="store_true",
        help="do not compile the Swift helper in the background at startup",
    )
    parser.add_argument("--verbose", action="store_true", help="extra diagnostics on stderr")
    return parser


def _precompile(service: ComputerUseService) -> None:
    """Compile the helper eagerly so the first tools/call is not a 15s build."""
    if service.helper.is_mock or service.helper.binary.exists():
        return

    def work() -> None:
        try:
            service.helper.ensure()
        except Exception as exc:  # noqa: BLE001 - reported on first call instead
            print(f"nini-computer-use: helper precompile failed: {exc}", file=sys.stderr)

    threading.Thread(target=work, name="nini-cu-build", daemon=True).start()


def _print_json(payload: Any) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def _doctor(service: ComputerUseService) -> int:
    info = service.info()
    permissions = info["permissions"]
    print(f"{SERVER_NAME} {__version__}")
    print(f"  helper     : {info['helper']['path']} (mock={info['helper']['mock']})")
    print(f"  audit      : {info['audit_path']}")
    print(f"  screenshot : {info['screenshot_path']}")
    print(f"  tools      : {len(TOOL_NAMES)} ({', '.join(TOOL_NAMES)})")
    if not permissions.get("available", True):
        print(f"  probe      : unavailable ({permissions.get('error')})")
        return 1
    missing = 0
    for key, label in (
        ("accessibility", "Accessibility     (mouse / keyboard injection)"),
        ("screen_recording", "Screen Recording  (screenshot, window titles)"),
    ):
        granted = bool(permissions.get(key))
        print(f"  {label:46s} {'granted' if granted else 'MISSING'}")
        if not granted:
            missing += 1

    snapshot = service.probe.snapshot()
    host = permissions.get("host") or {}
    host_label = snapshot.host_label()
    if snapshot.has_gui_host():
        print(f"  host       : TCC attributes to: {host_label} (pid {host.get('pid')})")
        print("               → 在系统设置里给这个 app 授权，不是 nini-cu")
    elif host_label:
        print(f"  host       : {host_label} (pid {host.get('pid')}) — no GUI identity")
    else:
        print("  host       : no GUI app detected in the parent chain")

    if missing:
        for link in permissions.get("deeplinks", []):
            print(f"  grant via  : {link}")
        if snapshot.has_gui_host():
            print(f"  note       : enable it for {host_label}, then restart that app.")
        else:
            print(
                "  note       : no GUI app to enable — start the service from an "
                "authorized Terminal or Nini app instead."
            )
        return 1
    print("  status     : all permissions granted")
    return 0


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.version:
        print(__version__)
        return 0

    service = ComputerUseService(audit=AuditLog())
    if args.info:
        _print_json(service.info())
        return 0
    if args.doctor:
        return _doctor(service)

    if not args.no_precompile:
        _precompile(service)
    if args.verbose:
        print(f"{SERVER_NAME} {__version__}: serving MCP over stdio", file=sys.stderr)
    return McpServer(service).serve_forever()


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
