"""Run the gateway with ``python -m nini_game_room --port 4098`` or ``nini-game-room``."""

from __future__ import annotations

import argparse
import os
import signal
import sys

import uvicorn

from nini_game_room import __version__
from nini_game_room.app import create_app
from nini_game_room.settings import Settings


def main(argv: list[str] | None = None) -> int:
    settings = Settings.from_env()
    parser = argparse.ArgumentParser(prog="nini-game-room", description="NGE game room gateway")
    parser.add_argument("--host", default=os.environ.get("NINI_GAME_ROOM_HOST", "127.0.0.1"))
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("NINI_GAME_ROOM_PORT", "4098"))
    )
    parser.add_argument("--log-level", default=settings.log_level)
    args = parser.parse_args(argv)

    app = create_app(settings)
    print(f"nini-game-room {__version__} listening on ws://{args.host}:{args.port}/v1/game/ws")
    config = uvicorn.Config(
        app,
        host=args.host,
        port=args.port,
        log_level=args.log_level.lower(),
        ws_max_size=settings.max_message_bytes * 2,
    )
    server = uvicorn.Server(config)
    signal.signal(signal.SIGTERM, lambda *_: setattr(server, "should_exit", True))
    server.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
