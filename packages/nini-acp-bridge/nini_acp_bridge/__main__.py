"""``python -m nini_acp_bridge --acp-command "opencode acp"``.

stdout carries the Nini adapter frames (contract §25); the ACP agent's own stdout
is a private pipe. Logs go to stderr only, so one stray ``print`` can never poison
the host connection.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import sys

from . import __version__
from .bridge import (
    DEFAULT_ABORT_TIMEOUT,
    DEFAULT_PERMISSION_TIMEOUT,
    DEFAULT_REQUEST_TIMEOUT,
    AcpBridge,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="nini-acp-bridge",
        description="Drive an ACP agent (e.g. `opencode acp`) as a Nini Personal Agent",
    )
    parser.add_argument(
        "--acp-command",
        default="opencode acp",
        help="command that starts the ACP agent on stdio (default: 'opencode acp')",
    )
    parser.add_argument("--cwd", default=None, help="default workspace for new sessions")
    parser.add_argument(
        "--model",
        default=None,
        help="default ACP model id applied to new sessions (e.g. provider/model)",
    )
    parser.add_argument(
        "--state-dir",
        default=None,
        help="where seq.json lives (default: ~/.nini/acp-bridge)",
    )
    parser.add_argument("--seq-path", default=None, help="override the durable seq file")
    parser.add_argument(
        "--request-timeout",
        type=float,
        default=DEFAULT_REQUEST_TIMEOUT,
        help="seconds to wait for one ACP request (default: 30)",
    )
    parser.add_argument(
        "--permission-timeout",
        type=float,
        default=DEFAULT_PERMISSION_TIMEOUT,
        help="seconds before an unanswered approval is denied (default: 120)",
    )
    parser.add_argument(
        "--abort-timeout",
        type=float,
        default=DEFAULT_ABORT_TIMEOUT,
        help="seconds to wait for ACP to honour session/cancel (default: 10)",
    )
    parser.add_argument(
        "--max-restarts", type=int, default=3, help="restarts allowed per window (default: 3)"
    )
    parser.add_argument(
        "--restart-window",
        type=float,
        default=300.0,
        help="restart budget window in seconds (default: 300)",
    )
    parser.add_argument(
        "--allow-fs",
        action="store_true",
        help="advertise and serve ACP fs/read_text_file + fs/write_text_file (default: off)",
    )
    parser.add_argument(
        "--list-remote",
        action="store_true",
        help=(
            "debug only: merge ACP session/list (the agent's own global history) into "
            "sessions.list (default: off; those sessions have no Nini transcript)"
        ),
    )
    parser.add_argument("--name", default="OpenCode (ACP)", help="adapter name reported to Nini")
    parser.add_argument("--version", dest="adapter_version", default=__version__)
    parser.add_argument("--verbose", "-v", action="store_true", help="debug logging on stderr")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        stream=sys.stderr,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    bridge = AcpBridge(
        command=args.acp_command,
        cwd=args.cwd,
        state_dir=args.state_dir,
        seq_path=args.seq_path,
        name=args.name,
        version=args.adapter_version,
        request_timeout=args.request_timeout,
        permission_timeout=args.permission_timeout,
        abort_timeout=args.abort_timeout,
        default_model=args.model,
        allow_fs=args.allow_fs,
        list_remote=args.list_remote,
        max_restarts=args.max_restarts,
        restart_window=args.restart_window,
    )
    try:
        asyncio.run(bridge.run_stdio())
    except KeyboardInterrupt:  # pragma: no cover - operator Ctrl-C
        return 130
    return 0


if __name__ == "__main__":  # pragma: no cover - module entry
    raise SystemExit(main())
