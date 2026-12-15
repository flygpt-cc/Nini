"""``python -m nini_acp_bridge --acp-command "opencode acp"`` (stdio) or
``python -m nini_acp_bridge --acp-http http://127.0.0.1:7789`` (streamable HTTP).

stdout carries the Nini adapter frames (contract §25); the ACP agent's own stdout
is a private pipe (stdio mode), and HTTP mode never writes to process stdout.
Logs go to stderr only, so one stray ``print`` can never poison the host
connection.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
import os
import signal
import sys

from . import __version__
from .bridge import (
    DEFAULT_ABORT_TIMEOUT,
    DEFAULT_AUTH_TIMEOUT,
    DEFAULT_PERMISSION_TIMEOUT,
    DEFAULT_PROMPT_IDLE_TIMEOUT,
    DEFAULT_REQUEST_TIMEOUT,
    AcpBridge,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="nini-acp-bridge",
        description=(
            "Drive an ACP agent (stdio command or streamable HTTP) as a Nini Personal Agent"
        ),
    )
    source = parser.add_mutually_exclusive_group()
    source.add_argument(
        "--acp-command",
        default=None,
        help="command that starts the ACP agent on stdio (e.g. 'opencode acp')",
    )
    source.add_argument(
        "--acp-http",
        default=None,
        metavar="URL",
        help="base URL of an ACP agent served over streamable HTTP (e.g. http://127.0.0.1:7789)",
    )
    parser.add_argument(
        "--acp-connect",
        default=None,
        metavar="PATH",
        help="HTTP only: connection endpoint, POSTed once before the first request",
    )
    parser.add_argument(
        "--acp-header",
        action="append",
        default=None,
        metavar="K: V",
        help="HTTP only: extra request header (repeatable), e.g. 'x-codebuddy-request: 1'",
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
        help=(
            "where seq.json and sessions.json (pin / title override / model) live "
            "(default: ~/.nini/acp-bridge); transcripts stay in memory"
        ),
    )
    parser.add_argument("--seq-path", default=None, help="override the durable seq file")
    parser.add_argument(
        "--request-timeout",
        type=float,
        default=DEFAULT_REQUEST_TIMEOUT,
        help=(
            "seconds to wait for one ACP request (default: 30). Applies to the "
            "short calls (initialize, session/new, session/load, ...); a turn "
            "(session/prompt) is governed by --prompt-timeout instead"
        ),
    )
    parser.add_argument(
        "--prompt-timeout",
        type=float,
        default=DEFAULT_PROMPT_IDLE_TIMEOUT,
        metavar="SECONDS",
        help=(
            "idle seconds a turn may go without progress before it fails "
            "(default: 120). The clock restarts on every session/update frame "
            "for that session, so a long turn that keeps streaming (a model "
            "thinking, tools running) is never cut off; only real silence fails "
            "it. 0 disables the idle check (a turn then waits indefinitely)"
        ),
    )
    parser.add_argument(
        "--permission-timeout",
        type=float,
        default=DEFAULT_PERMISSION_TIMEOUT,
        help=(
            f"seconds before an unanswered approval is denied "
            f"(default: {DEFAULT_PERMISSION_TIMEOUT:g}; must be less than --prompt-timeout)"
        ),
    )
    parser.add_argument(
        "--abort-timeout",
        type=float,
        default=DEFAULT_ABORT_TIMEOUT,
        help="seconds to wait for ACP to honour session/cancel (default: 10)",
    )
    parser.add_argument(
        "--acp-auth",
        default=None,
        metavar="METHOD_ID",
        help=(
            "ACP authMethods[].id to authenticate with when a turn needs it "
            "(e.g. 'internal' for WorkBuddy). Default: never call authenticate "
            "(opencode acp behaviour). Passive calls (initialize, sessions.list, "
            "snapshot, ...) never log in."
        ),
    )
    parser.add_argument(
        "--acp-auth-timeout",
        type=float,
        default=DEFAULT_AUTH_TIMEOUT,
        help=(
            "seconds to wait for ACP authenticate (default: 1800) — a browser "
            "login can take a long time, so this is separate from the request timeout"
        ),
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
        "--auto-approve",
        action="store_true",
        help=(
            "answer every session/request_permission with the agent's allow option "
            "instead of forwarding a dialog (opencode 不设限)"
        ),
    )
    parser.add_argument(
        "--live",
        action="store_true",
        help=(
            "mirror opencode's own /api/event SSE so turns driven by its TUI/CLI "
            "show live status, text and reasoning here"
        ),
    )
    parser.add_argument(
        "--list-remote",
        action="store_true",
        help=(
            "deprecated no-op: sessions.list now always includes the agent's own "
            "sessions (the agent is the source of truth)"
        ),
    )
    parser.add_argument(
        "--session-db",
        default=None,
        metavar="PATH",
        help=(
            "read-only sqlite index of the agent's own sessions, for an agent that "
            "keeps history in sqlite but does not implement ACP session/list "
            "(WorkBuddy: ~/.workbuddy/workbuddy.db). Enables sessions.remote / "
            "sessions.adopt; the bridge only ever SELECTs from it"
        ),
    )
    parser.add_argument("--name", default="OpenCode (ACP)", help="adapter name reported to Nini")
    parser.add_argument("--version", dest="adapter_version", default=__version__)
    parser.add_argument("--verbose", "-v", action="store_true", help="debug logging on stderr")
    return parser


def _parse_headers(values: list[str] | None) -> dict[str, str]:
    headers: dict[str, str] = {}
    for raw in values or []:
        name, sep, value = raw.partition(":")
        if not sep or not name.strip():
            raise ValueError(f"--acp-header expects 'K: V', got {raw!r}")
        headers[name.strip()] = value.strip()
    return headers


async def _serve(bridge: AcpBridge) -> None:
    """``run_stdio`` with a graceful SIGTERM/SIGINT.

    Default signal handling kills the bridge without running ``on_shutdown``,
    which is how ``codebuddy --acp`` children were left behind with ``PPID=1``
    (and kept re-initiating their login). Cancelling the main task instead lets
    ``run_stdio``'s ``finally`` → ``on_shutdown`` → ``supervisor.close()`` run:
    the agent's process group gets SIGTERM, then SIGKILL.
    """
    loop = asyncio.get_running_loop()
    main_task = asyncio.current_task()
    assert main_task is not None
    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError, RuntimeError, ValueError):
            loop.add_signal_handler(sig, main_task.cancel)
    # opencode live mirror (option 3): a background SSE subscription. It is a
    # side channel only — a failure there never takes the ACP stdio server down.
    live_task = asyncio.create_task(bridge.run_live(), name="opencode-live")
    try:
        await bridge.run_stdio()
    except asyncio.CancelledError:
        live_task.cancel()
        # `run_stdio`'s finally already awaited `on_shutdown`; nothing to add.
        logging.getLogger("nini_acp_bridge").info("bridge stopped by signal; ACP child reaped")
        # `run_stdio` reads stdin from a *daemon* thread that is still blocked in
        # `readline()`; letting the interpreter finalize the stdio buffers on that
        # path aborts the process (`Fatal Python error: _enter_buffered_busy …
        # could not acquire lock … at interpreter shutdown` → SIGABRT). The bridge
        # is done either way, so flush what is ours and leave with a clean 0.
        for stream in (sys.stdout, sys.stderr):
            with contextlib.suppress(Exception):
                stream.flush()
        os._exit(0)


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not args.acp_command and not args.acp_http:
        parser.error("one of --acp-command or --acp-http is required")
    if args.acp_connect and not args.acp_http:
        parser.error("--acp-connect requires --acp-http")
    if args.acp_header and not args.acp_http:
        parser.error("--acp-header requires --acp-http")
    try:
        headers = _parse_headers(args.acp_header)
    except ValueError as exc:
        parser.error(str(exc))
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        stream=sys.stderr,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    bridge = AcpBridge(
        command=args.acp_command,
        http_url=args.acp_http,
        http_connect=args.acp_connect,
        http_headers=headers,
        cwd=args.cwd,
        state_dir=args.state_dir,
        seq_path=args.seq_path,
        name=args.name,
        version=args.adapter_version,
        request_timeout=args.request_timeout,
        prompt_timeout=args.prompt_timeout,
        permission_timeout=args.permission_timeout,
        abort_timeout=args.abort_timeout,
        default_model=args.model,
        allow_fs=args.allow_fs,
        auto_approve=args.auto_approve,
        live=args.live,
        list_remote=args.list_remote,
        session_db=args.session_db,
        auth_method=args.acp_auth,
        auth_timeout=args.acp_auth_timeout,
        max_restarts=args.max_restarts,
        restart_window=args.restart_window,
    )
    try:
        asyncio.run(_serve(bridge))
    except KeyboardInterrupt:  # pragma: no cover - operator Ctrl-C
        return 130
    return 0


if __name__ == "__main__":  # pragma: no cover - module entry
    raise SystemExit(main())
