"""Run the relay with `python -m nini_relay --port 4097`."""

import argparse

import uvicorn

from nini_relay.app import app


def main() -> None:
    parser = argparse.ArgumentParser(prog="nini-relay")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4097)
    args = parser.parse_args()
    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
