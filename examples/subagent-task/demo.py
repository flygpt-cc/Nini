#!/usr/bin/env python
"""Live demo of the `task` tool (ADR-0020 "agent as tool").

No client, no daemon config, no new app: this drives the same ``nini_core``
runtime the daemon runs, with the provider already configured in
``~/.nini/providers.json``.

    uv run python examples/subagent-task/demo.py             # real model
    uv run python examples/subagent-task/demo.py --offline   # scripted, no network

What you should see, in order:

1. the root prompt goes in and the model decides to delegate;
2. one ``task`` call fans out N children — each a **real session** running a
   **real turn** with the same tools and the same workspace;
3. the children's transcripts stay in their own sessions; only the ≤500-token
   summary lands in the parent's tool card.

The last line of the report is the point of the feature: the parent paid for a
summary, not for N transcripts.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import tempfile
import time
from pathlib import Path
from typing import Any

from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.provider import provider_from_env

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "task"}

#: A workspace big enough that "where is X" is a real search, and small enough to
#: read in a screen. The three questions below live in three different files, so
#: a fan-out actually buys parallelism.
FILES = {
    "shop/__init__.py": '"""A tiny shop service, used as the demo workspace."""\n',
    "shop/config.py": '''"""Configuration loading."""

from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(slots=True)
class Config:
    database_url: str
    currency: str
    cache_ttl: int


def load_config() -> Config:
    """Read the shop configuration out of the environment."""
    return Config(
        database_url=os.environ.get("SHOP_DATABASE_URL", "sqlite:///shop.db"),
        currency=os.environ.get("SHOP_CURRENCY", "EUR"),
        cache_ttl=int(os.environ.get("SHOP_CACHE_TTL", "60")),
    )
''',
    "shop/cache.py": '''"""A tiny TTL cache, keyed by string."""

from __future__ import annotations

import time
from typing import Any


class Cache:
    """Store values for ``ttl`` seconds; ``get`` returns ``None`` once stale."""

    def __init__(self, ttl: int = 60) -> None:
        self.ttl = ttl
        self._rows: dict[str, tuple[float, Any]] = {}

    def get(self, key: str) -> Any | None:
        row = self._rows.get(key)
        if row is None:
            return None
        stored_at, value = row
        if time.monotonic() - stored_at > self.ttl:
            del self._rows[key]
            return None
        return value

    def put(self, key: str, value: Any) -> None:
        self._rows[key] = (time.monotonic(), value)
''',
    "shop/orders.py": '''"""Order lookups, cached because the upstream API is slow."""

from __future__ import annotations

from .cache import Cache
from .config import Config


class OrderBook:
    def __init__(self, config: Config) -> None:
        self.config = config
        self.cache = Cache(ttl=config.cache_ttl)

    def total(self, order_id: str) -> float:
        cached = self.cache.get(f"order:{order_id}")
        if cached is not None:
            return float(cached)
        total = float(len(order_id) * 3)  # stands in for the upstream call
        self.cache.put(f"order:{order_id}", total)
        return total
''',
    "README.md": (
        "# shop\n\nA tiny shop service: configuration, a TTL cache and cached order lookups.\n"
    ),
}

QUESTION = (
    "Answer three independent questions about this repository:\n"
    "1. Where is `load_config` defined, and which environment variables does it read?\n"
    "2. Where is `Cache` used, and with what TTL?\n"
    "3. Which module turns an order id into a total, and what does it cache?\n\n"
    "Use the `task` tool to fan out one subagent per question, in a single call, "
    "then combine their three answers into one short summary."
)

OFFLINE_SCRIPT = [
    tool_turn(
        call(
            "task",
            {
                "tasks": [
                    {"prompt": "where is load_config defined?", "label": "config"},
                    {"prompt": "where is Cache used?", "label": "cache"},
                    {"prompt": "how is an order total computed?", "label": "orders"},
                ]
            },
        )
    ),
    text_turn(
        "`load_config` is in shop/config.py and reads SHOP_DATABASE_URL, "
        "SHOP_CURRENCY, SHOP_CACHE_TTL."
    ),
    text_turn("`Cache` is used by shop/orders.py with `ttl=config.cache_ttl` (default 60s)."),
    text_turn("`OrderBook.total` in shop/orders.py caches `order:<id>` for that TTL."),
    text_turn(
        "Three answers: config in shop/config.py, cache in shop/orders.py, "
        "totals in OrderBook.total."
    ),
]


def make_workspace(root: Path) -> Path:
    ws = root / "ws"
    for rel, body in FILES.items():
        path = ws / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body)
    return ws


class Printer:
    """Turn the event stream into a readable trace, one line per thing that happens."""

    def __init__(self) -> None:
        self.names: dict[str, str] = {}
        self.streaming: dict[str, list[str]] = {}
        self.t0 = time.monotonic()

    def name(self, session_id: str | None) -> str:
        if not session_id:
            return "system"
        return self.names.get(session_id, session_id[:10])

    def say(self, session_id: str | None, text: str) -> None:
        depth = 0
        name = self.name(session_id)
        if name != "root":
            depth = 1
        print(f"{time.monotonic() - self.t0:6.2f}s {'  ' * depth}{text}")

    async def run(self, sub: Any, done: asyncio.Event) -> None:
        async for event in sub:
            if done.is_set() and event.type == "session.subagents":
                continue
            await self.handle(event)

    async def handle(self, event: Any) -> None:
        kind, session, data = event.type, event.session, event.data or {}
        if kind == "session.created":
            row = data.get("session") or {}
            sid = row.get("id")
            label = row.get("label") or "root"
            self.names[sid] = label
            if row.get("parent_id"):
                self.say(
                    sid,
                    f"＋ child session '{label}' is born (parent = {self.name(row['parent_id'])})",
                )
            return
        if kind == "turn.started":
            self.say(session, "▶ turn started")
            return
        if kind == "part.delta":
            self.streaming.setdefault(session, []).append(data.get("delta") or "")
            return
        if kind == "tool.call":
            args = json.dumps(data.get("input") or {}, ensure_ascii=False)
            self.say(session, f"⚙ {data.get('tool')} {args[:150]}")
            return
        if kind == "tool.result":
            status = data.get("status")
            mark = "✔" if status == "completed" else "✘"
            self.say(
                session, f"{mark} {data.get('tool', '')}{status} in {data.get('duration_ms')}ms"
            )
            return
        if kind == "session.subagents":
            labels = ", ".join(
                f"{c.get('label')}({c.get('status')})" for c in (data.get("children") or [])
            )
            self.say(session, f"· parent sees {data.get('total')} child(ren): {labels}")
            return
        if kind == "turn.finished":
            text = "".join(self.streaming.pop(session, [])).strip()
            if text:
                self.say(session, f"💬 {text[:200]}")
            self.say(session, f"■ turn finished ({data.get('reason')})")
            return
        if kind == "error":
            self.say(session, f"! {data.get('message') or data}")


async def wait_idle(runtime: SqliteRuntime, session_id: str, timeout: float = 300.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not runtime.agent.is_running(session_id):
            return
        await asyncio.sleep(0.05)
    raise TimeoutError(f"{session_id} still running after {timeout}s")


async def report(runtime: SqliteRuntime, parent_id: str) -> None:
    """Print what the parent got and what each session actually paid for."""

    parent = await runtime.store.get_session(parent_id)
    assert parent is not None
    children, _ = await runtime.store.list_sessions_page(include_all=True, parent_id=parent_id)

    print("\n── sessions ────────────────────────────────────────────────────────────")
    print(f"root   {parent['id']}  status={parent['status']}")
    for child in children:
        print(f" └─ {child['label']:10s} {child['id']}  status={child['status']}")

    parts = await runtime.store.list_parts_for_session(parent_id)
    task_parts = [p for p in parts if p.get("type") == "tool" and p["tool"]["name"] == "task"]
    print("\n── what the parent received ────────────────────────────────────────────")
    if not task_parts:
        print("(the model did not call `task` this run — see the question prompt)")
        return
    for part in task_parts:
        print(f"task call status = {part['state']['status']}")
        payload = json.loads(part["state"].get("output") or "[]")
        print(json.dumps(payload, ensure_ascii=False, indent=2))

    print("\n── transcript isolation ────────────────────────────────────────────────")
    for row in [parent, *children]:
        messages = await runtime.store.list_messages(row["id"])
        chars = 0
        for message in messages:
            for p in await runtime.store.list_parts_for_session(row["id"]):
                if p.get("message_id") == message["id"] and p.get("type") == "text":
                    chars += len(p.get("text") or "")
        label = row.get("label") or "root"
        print(f"{label:10s} messages={len(messages):2d}  text_chars={chars}")
    child_chars = 0
    for child in children:
        for p in await runtime.store.list_parts_for_session(child["id"]):
            if p.get("type") == "text":
                child_chars += len(p.get("text") or "")
    summary_chars = sum(len(p["state"].get("output") or "") for p in task_parts)
    print(
        f"\nthe parent's tool card holds {summary_chars} chars of summary. "
        f"The children wrote {child_chars} chars of transcript into their own "
        "sessions — the parent's context never sees one of them."
    )
    if summary_chars > child_chars:
        # Worth saying out loud in a 5-file workspace: `fit()` keeps 500 tokens
        # per child, and on a toy repo that cap is *bigger* than the transcript.
        # The saving is asymptotic, not a constant — it shows up once each child
        # actually reads a lot.
        print(
            "Note: on a workspace this small the per-child cap is larger than the "
            "transcript itself, so the summary is the bigger number. The point is "
            "what the parent's context *cannot* grow with, not what it saves here."
        )


async def main() -> int:
    parser = argparse.ArgumentParser(prog="subagent-task-demo")
    parser.add_argument("--offline", action="store_true", help="scripted provider, no network")
    parser.add_argument("--keep", action="store_true", help="keep the temp workspace")
    parser.add_argument("--question", default=QUESTION)
    args = parser.parse_args()

    root = Path(tempfile.mkdtemp(prefix="nini-subagent-"))
    ws = make_workspace(root)
    provider = EchoProvider(OFFLINE_SCRIPT) if args.offline else provider_from_env()
    print(f"provider : {type(provider).__name__} ({getattr(provider, 'source', 'script')})")
    print(f"workspace: {ws}\n")

    runtime = SqliteRuntime(
        root / "nini.db",
        workspace=ws,
        provider=provider,
        auto_allow=AUTO_ALL,
    )
    await runtime.start()

    printer = Printer()
    done = asyncio.Event()
    events, sub = await runtime.bus.open_stream(0)
    for event in events:
        await printer.handle(event)

    pump = asyncio.create_task(printer.run(sub, done))
    try:
        parent = await runtime.create_session("root")
        printer.names[parent.id] = "root"
        print(f"❯ {args.question.splitlines()[0]} …\n")
        await runtime.prompt(parent.id, args.question)
        await wait_idle(runtime, parent.id)
        # Let the last fan-out events land before the report reads the store.
        await asyncio.sleep(0.2)
        done.set()
        await report(runtime, parent.id)
    finally:
        done.set()
        pump.cancel()
        await runtime.stop()
        if args.keep:
            print(f"\nworkspace kept at {root}")
        else:
            import shutil

            shutil.rmtree(root, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
