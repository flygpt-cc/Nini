"""Listen on `/ws` until one of the expected event types shows up.

Used by `scripts/smoke_service.sh` (and handy when debugging a client):

    uv run python apps/nini-service/scripts/ws_probe.py \
        --url 'ws://127.0.0.1:4096/ws?since=0&token=...' \
        --expect message.completed --timeout 20
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys

import websockets


async def probe(url: str, since: int, expected: set[str], timeout: float) -> int:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    async with websockets.connect(url) as socket:
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                print(f"ws_probe: timed out waiting for {sorted(expected)}", file=sys.stderr)
                return 1
            raw = await asyncio.wait_for(socket.recv(), remaining)
            try:
                event = json.loads(raw)
            except json.JSONDecodeError:
                continue
            print(json.dumps({"seq": event.get("seq"), "type": event.get("type")}), flush=True)
            if event.get("type") in expected:
                return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--since", type=int, default=0)
    parser.add_argument("--expect", default="message.completed")
    parser.add_argument("--timeout", type=float, default=20.0)
    args = parser.parse_args(argv)
    expected = {item.strip() for item in args.expect.split(",") if item.strip()}
    url = args.url
    if "since=" not in url:
        separator = "&" if "?" in url else "?"
        url = f"{url}{separator}since={args.since}"
    return asyncio.run(probe(url, args.since, expected, args.timeout))


if __name__ == "__main__":
    raise SystemExit(main())
