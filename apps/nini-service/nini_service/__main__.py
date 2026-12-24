"""Run the daemon with `python -m nini_service --port 4096`."""

from __future__ import annotations

import argparse
import asyncio
import json
import socket
import sys

import uvicorn

from nini_service import __version__
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.events_maintenance import run_once_cli
from nini_service.media_token import install_log_redaction


def lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.0.2.1", 9))  # TEST-NET-1, never sends a packet
            return str(probe.getsockname()[0])
    except OSError:
        return "127.0.0.1"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="nini-service", description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="bind address (default: loopback)")
    parser.add_argument("--port", type=int, default=4096)
    parser.add_argument(
        "--workspace", default=None, help="root the file API and PTYs are scoped to"
    )
    parser.add_argument("--home", default=None, help="state dir (default: ~/.nini)")
    parser.add_argument("--no-watch", action="store_true", help="disable the workspace watcher")
    parser.add_argument("--heartbeat", type=float, default=30.0, help="WS heartbeat seconds")
    parser.add_argument(
        "--events-maintenance-once",
        action="store_true",
        help="archive/trim old events once, print the JSON report, and exit",
    )
    parser.add_argument("--log-level", default="info")
    return parser


def e2e_warning(settings: Settings) -> list[str]:
    """T904: loud startup warning when `NINI_E2E=off` (contract §49.3).

    With E2E off the daemon runs no §17 handshake, so revoking a pairing code
    only drops the code record: an already-paired `?ct=` reconnect is still
    accepted. That is a silent failure of a security action unless the operator
    and the UI are told — `/api/info.e2e` carries the same fact to clients.
    """
    if settings.e2e_required:
        return []
    return [
        "  !!! NINI_E2E=off: end-to-end encryption is disabled.",
        "  !!! Revoking a pairing code only removes its record; an already-paired",
        "  !!! device can still reconnect. Set NINI_E2E=required for production.",
    ]


def public_banner(settings: Settings, token: str) -> list[str]:
    """Warning block printed when the daemon leaves loopback (contract §5)."""
    bind = f"{settings.host}:{settings.port}"
    url = f"http://{lan_ip()}:{settings.port}/?token={token}"
    return [
        "",
        "  !!! nini-service is bound to a non-loopback address.",
        f"  !!! Anyone who can reach {bind} and has the token can run",
        "  !!! commands as you and read your workspace.",
        f"  !!! Open: {url}",
        f"  !!! Token file: {settings.token_path} (chmod 600)",
        "",
    ]


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    settings = Settings.from_env(
        home=args.home,
        workspace=args.workspace,
        host=args.host,
        port=args.port,
        watch=False if args.no_watch else None,
        heartbeat_s=args.heartbeat,
    )
    if args.events_maintenance_once:
        # T1392: operator one-shot — no daemon, no port, just the report.
        report = asyncio.run(run_once_cli(settings))
        print(json.dumps(report.to_dict(), ensure_ascii=False, sort_keys=True))
        return 0 if report.stop_reason == "done" else 1
    app = create_app(settings=settings)

    bind = f"{settings.host}:{settings.port}"
    for line in e2e_warning(settings):
        print(line, file=sys.stderr)
    if settings.is_public:
        for line in public_banner(settings, app.state.token):
            print(line, file=sys.stderr)
    else:
        print(
            f"nini-service {__version__} listening on http://{bind} (token: {settings.token_path})",
            file=sys.stderr,
        )
    # One line so "which relay am I on?" is answerable from the daemon's own
    # output, not just /api/relay/status: `wss://relay.flygpt.cc/v1/agent (default)`.
    relay = getattr(app.state, "relay", None)
    if relay is not None:
        print(f"relay: {relay.config.describe()}", file=sys.stderr)

    # Contract §41.8: a short-lived media token is still a credential, so the
    # access log keeps `path` and drops `mt`.
    install_log_redaction()
    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        log_level=args.log_level,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
