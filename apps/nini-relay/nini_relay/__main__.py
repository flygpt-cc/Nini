"""Run the relay with `python -m nini_relay --port 4097` or `nini-relay`."""

from __future__ import annotations

import argparse
import os
import signal
import sys

import uvicorn

from nini_relay.app import create_app
from nini_relay.logging_ import configure_access_log, configure_logging, log_event
from nini_relay.settings import Settings


def _default_port() -> int:
    return int(os.environ.get("NINI_RELAY_PORT", "4097"))


def main(argv: list[str] | None = None) -> int:
    settings = Settings.from_env()
    parser = argparse.ArgumentParser(prog="nini-relay", description="Nini public relay")
    parser.add_argument("--host", default=os.environ.get("NINI_RELAY_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=_default_port())
    parser.add_argument("--log-level", default=settings.log_level)
    parser.add_argument("--text-logs", action="store_true", help="human logs instead of JSON")
    parser.add_argument(
        "--access-log",
        action="store_true",
        help="uvicorn access log (client address masked to a network prefix)",
    )
    args = parser.parse_args(argv)

    configure_logging(args.log_level, json_logs=not args.text_logs)
    access_log = args.access_log or settings.access_log
    if access_log:
        # Never a full client address, even here: only a network prefix.
        configure_access_log()
    app = create_app(settings)
    log_event(
        "relay.starting",
        host=args.host,
        port=args.port,
        ping_interval_s=settings.ping_interval,
        pong_timeout_s=settings.pong_timeout,
        rate_limit_per_min=settings.rate_limit_per_min,
        max_payload_bytes=settings.max_payload_bytes,
        max_message_bytes=settings.frame_limit(),
        access_log=access_log,
        client_address_policy="memory-only rate-limit key; never logged or persisted",
        share_peer=settings.share_peer,
    )
    if settings.share_peer:
        log_event(
            "relay.peer_shared",
            level=30,
            hint="NINI_RELAY_SHARE_PEER=1: the open frame carries the client address",
        )

    if args.host not in {"127.0.0.1", "localhost", "::1"}:
        log_event(
            "relay.public_bind",
            level=30,
            host=args.host,
            hint="enable TLS at the edge; V1 has no end-to-end encryption",
        )

    config = uvicorn.Config(
        app,
        host=args.host,
        port=args.port,
        log_level=args.log_level.lower(),
        access_log=access_log,
        log_config=None,
        ws_ping_interval=settings.ping_interval or None,
        ws_ping_timeout=settings.pong_timeout,
        # Keep the protocol-level limit aligned with our own frame guard so a
        # 8 MiB payload (~11 MiB of base64) is accepted and oversize is refused
        # with the same 1009 close code.
        ws_max_size=settings.frame_limit(),
    )
    server = uvicorn.Server(config)
    # SIGTERM (docker stop) should shut down like Ctrl-C.
    signal.signal(signal.SIGTERM, lambda *_: setattr(server, "should_exit", True))
    server.run()
    log_event("relay.stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
