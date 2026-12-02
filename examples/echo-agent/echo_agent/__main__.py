"""``python -m echo_agent --nini-adapter``.

In ``--nini-adapter`` mode **stdout carries the JSON-RPC frames**: the agent logs
to stderr only. Without the flag the module refuses to start, so an operator who
forgets it cannot silently break the pipe.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import sys

from .agent import EchoAgent


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="echo-agent", description="Minimal Personal Agent speaking the Nini adapter protocol"
    )
    parser.add_argument(
        "--nini-adapter",
        action="store_true",
        help="serve the Nini adapter protocol on stdio (required)",
    )
    parser.add_argument(
        "--ws",
        metavar="URL",
        default=None,
        help="serve/attach over a WebSocket instead of stdio (ws://127.0.0.1:7788/adapter)",
    )
    parser.add_argument(
        "--state-dir",
        default=None,
        help="where MEMORY.md and seq.json live (default: ~/.nini/echo-agent)",
    )
    parser.add_argument("--name", default="echo-agent", help="adapter name reported to Nini")
    parser.add_argument("--version", default="0.1.0", help="adapter version reported to Nini")
    parser.add_argument("--verbose", "-v", action="store_true", help="debug logging on stderr")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        stream=sys.stderr,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    if not args.nini_adapter:
        print(
            "echo-agent: refusing to start without --nini-adapter "
            "(this binary only exists to demo the Nini adapter protocol)",
            file=sys.stderr,
        )
        return 2
    agent = EchoAgent(state_dir=args.state_dir, name=args.name, version=args.version)
    if args.ws:
        asyncio.run(agent.run_ws(args.ws))
    else:
        asyncio.run(agent.run_stdio())
    return 0


if __name__ == "__main__":  # pragma: no cover - module entry
    raise SystemExit(main())
