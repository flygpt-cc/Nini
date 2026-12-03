"""Measure the TUI's data-loading lifecycle against a *real* service.

The acceptance numbers for "列表加载不等于内容加载" are request counts, time to a
usable screen and resident memory — measured here, in a fresh interpreter per
mode so RSS is not polluted by the other mode.

    uv run python apps/nini-cli/scripts/tui_lazy_bench.py \
        --service http://127.0.0.1:4096 --token-file ~/.nini/workspaces/default/token --runs 3

Two modes, same process shape, same service:

* ``lazy``  — what ships now: ``info`` + ``sessions?limit=30`` at startup, then
  one ``snapshot?limit=50`` per session opened, ``messages?before=`` on scroll,
  LRU(3) transcripts, 500-message cap per session.
* ``eager`` — a faithful reproduction of the *pre-fix* startup: the newest
  session's **whole** transcript is fetched with an unpaged ``snapshot`` and laid
  out before the app is usable (no cap, every message measured).

Numbers are printed as a table; ``--json`` prints the raw runs instead. The child
process emits one JSON line (``NINI_LAZY_BENCH_CHILD=1``), the parent aggregates
the median.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import resource
import statistics
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

CHILD_ENV = "NINI_LAZY_BENCH_CHILD"
ROWS, COLS = 34, 110


def rss_mb() -> float:
    """Resident set size of this process (``ru_maxrss`` is bytes on macOS)."""

    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return round(peak / (1024 * 1024), 1)
    return round(peak / 1024, 1)


def read_token(path: str | None) -> str | None:
    if not path:
        return os.environ.get("NINI_TOKEN") or None
    try:
        return Path(path).expanduser().read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


async def pick_biggest_session(service: str, token: str | None) -> tuple[str | None, int]:
    """The session with the longest history among the newest 30 (probe, then reset)."""

    from nini_cli.tui.client import make_client

    probe = make_client(service, token=token)
    best: tuple[str | None, int] = (None, 0)
    try:
        sessions = await probe.list_sessions(limit=30)
        for item in sessions:
            sid = str(item.get("id") or "")
            if not sid:
                continue
            payload = await probe.snapshot_page(sid, limit=1)
            total = payload.get("total")
            score = int(total) if isinstance(total, int) else (1 if payload.get("has_more") else 0)
            if score > best[1]:
                best = (sid, score)
    except Exception:  # noqa: BLE001 — the probe is best effort
        return best
    finally:
        try:
            await probe.aclose()
        except Exception:  # noqa: BLE001
            pass
    return best


# --------------------------------------------------------------------- child
async def run_child(
    mode: str, service: str, token: str | None, target: str | None = None
) -> dict[str, Any]:
    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.client import make_client
    from nini_cli.tui.keymap import Keymap

    started = time.perf_counter()
    if target is None:
        target, probed = await pick_biggest_session(service, token)
    client = make_client(service, token=token)
    app = NiniTUIApp(client=client, keymap=Keymap.default(), flush_interval=0.02)
    result: dict[str, Any] = {"mode": mode, "service": service, "stages": {}}

    target_sid = target
    async with app.run_test(size=(COLS, ROWS)) as pilot:
        # ---------------------------------------------------------- startup
        await app.wait_bootstrap()
        await pilot.pause()
        startup_ms = round((time.perf_counter() - started) * 1000, 1)
        result["startup"] = {
            "ms": startup_ms,
            "requests": client.requests.snapshot(),
            "total_requests": client.requests.total,
            "sessions_listed": len(app.store.sessions),
            "sessions_with_transcript": app.store.cached_sessions(),
            "loaded_messages": sum(
                app.store.loaded_count(sid) for sid in app.store.session_order
            ),
            "rss_mb": rss_mb(),
        }

        if mode == "eager":
            # Pre-fix: newest session, whole transcript, everything laid out.
            if not app.store.session_order:
                result["error"] = "the service has no sessions to open"
                return result
            sid = target_sid or app.store.session_order[0]
            result["target"] = sid
            app.store.message_limit = 100_000  # pre-fix had no per-session cap
            payload = await client.snapshot(sid)  # unpaged: the whole window
            app.store.load_snapshot(payload, session_id=sid)
            app.store.activate(sid)
            app._refresh_all(force=True)  # noqa: SLF001 — the app's own refresh path
            await app.wait_layout()
            await pilot.pause()
            result["startup"]["ms"] = round((time.perf_counter() - started) * 1000, 1)
            result["startup"]["requests"] = client.requests.snapshot()
            result["startup"]["total_requests"] = client.requests.total
            result["startup"]["sessions_with_transcript"] = app.store.cached_sessions()
            result["startup"]["loaded_messages"] = sum(
                app.store.loaded_count(sid) for sid in app.store.session_order
            )
            result["startup"]["rss_mb"] = rss_mb()
            result["startup"]["messages_delivered"] = len(payload.get("messages") or [])
            return result

        # ------------------------------------------------------------- lazy
        order = list(app.store.session_order)
        if not order:
            result["error"] = "the service has no sessions to open"
            return result
        if target_sid:
            # A forced id may be older than the newest 30; opening it by id still
            # works and the sidebar row is upserted from the snapshot payload.
            order = [target_sid] + [sid for sid in order if sid != target_sid]
        result["target"] = order[0]

        before = client.requests.total
        await app.open_session(order[0])
        await pilot.pause()
        result["stages"]["open_first"] = {
            "requests": client.requests.snapshot(),
            "new_requests": client.requests.total - before,
            "loaded_messages": app.store.loaded_count(order[0]),
            "rss_mb": rss_mb(),
        }

        snapshots_before = client.requests.get("snapshot")
        for sid in order[:5]:
            await app.open_session(sid)
        await pilot.pause()
        result["stages"]["switch_five"] = {
            "requests": client.requests.snapshot(),
            "snapshots": client.requests.get("snapshot") - snapshots_before,
            "cached_sessions": app.store.cached_sessions(),
            "cache_size": app.store.cache_size,
            "loaded_total": sum(app.store.loaded_count(sid) for sid in app.store.cached_sessions()),
            "rss_mb": rss_mb(),
        }

        # ------------------------------------------------ one older page
        await app.open_session(order[0])
        await app.wait_layout()
        window = app.store.window(order[0])
        pages_before = client.requests.get("messages")
        await app.load_earlier_now()
        await pilot.pause()
        result["stages"]["load_earlier"] = {
            "requests": client.requests.snapshot(),
            "page_requests": client.requests.get("messages") - pages_before,
            "loaded_messages": app.store.loaded_count(order[0]),
            "has_more": app.store.has_more_older(order[0]),
            "oldest_seq_before": window.oldest_seq if window else None,
            "rss_mb": rss_mb(),
        }

        # ------------------------------------------- scroll through the cap
        loaded_before = app.store.loaded_count(order[0])
        for _ in range(20):
            if not app.store.has_more_older(order[0]):
                break
            if not await app.load_earlier_now():
                break
        await pilot.pause()
        result["stages"]["cap"] = {
            "loaded_messages": app.store.loaded_count(order[0]),
            "limit": app.store.message_limit,
            "has_more": app.store.has_more_older(order[0]),
            "dropped": app.store.window(order[0]).dropped if app.store.window(order[0]) else 0,
            "grew_from": loaded_before,
            "rss_mb": rss_mb(),
        }

    result["wall_ms"] = round((time.perf_counter() - started) * 1000, 1)
    return result


# -------------------------------------------------------------------- parent
def spawn(mode: str, service: str, token: str | None) -> dict[str, Any]:
    env = dict(os.environ)
    env[CHILD_ENV] = "1"
    argv = [sys.executable, __file__, "--mode", mode, "--service", service]
    if os.environ.get("NINI_LAZY_BENCH_SESSION"):
        argv += ["--session", os.environ["NINI_LAZY_BENCH_SESSION"]]
    if token:
        env["NINI_TOKEN"] = token
    completed = subprocess.run(argv, capture_output=True, text=True, env=env, check=False)
    if completed.returncode != 0:
        raise SystemExit(f"{mode} run failed:\n{completed.stdout}\n{completed.stderr}")
    line = [row for row in completed.stdout.splitlines() if row.startswith("{")]
    if not line:
        raise SystemExit(f"{mode} run produced no JSON:\n{completed.stdout}")
    payload = json.loads(line[-1])
    return payload


def median_of(runs: list[dict[str, Any]], path: list[str]) -> Any:
    values = []
    for run in runs:
        node: Any = run
        for key in path:
            if not isinstance(node, dict) or key not in node:
                node = None
                break
            node = node[key]
        if isinstance(node, (int, float)):
            values.append(float(node))
    if not values:
        return None
    return round(statistics.median(values), 1)


def table(runs: dict[str, list[dict[str, Any]]]) -> str:
    rows = [
        ("启动 → 可用（ms）", ["startup", "ms"]),
        ("启动请求数", ["startup", "total_requests"]),
        ("其中 snapshot", ["startup", "requests", "snapshot"]),
        ("启动后 RSS（MB）", ["startup", "rss_mb"]),
        ("启动后已加载消息", ["startup", "loaded_messages"]),
    ]
    widths = (28, 12, 12)
    out = [
        f"{'指标':<{widths[0]}}{'修复前（eager）':<{widths[1]}}{'现在（lazy）':<{widths[2]}}",
        "-" * sum(widths),
    ]
    for label, path in rows:
        eager = median_of(runs.get("eager", []), path)
        lazy = median_of(runs.get("lazy", []), path)
        out.append(f"{label:<{widths[0]}}{str(eager):<{widths[1]}}{str(lazy):<{widths[2]}}")
    lazy_run = (runs.get("lazy") or [{}])[0]
    stages = lazy_run.get("stages", {})
    if stages:
        out.append("")
        out.append("| lazy 阶段 | 新请求 | 已加载消息 | snapshot | messages | RSS |")
        out.append("| --- | --- | --- | --- | --- | --- |")
        for name, stage in stages.items():
            requests = stage.get("requests") or {}
            out.append(
                f"| {name} | {stage.get('new_requests', '—')} | "
                f"{stage.get('loaded_messages', stage.get('loaded_total', '—'))} | "
                f"{requests.get('snapshot', 0)} | {requests.get('messages', 0)} | "
                f"{stage.get('rss_mb')} MB |"
            )
        if lazy_run.get("target"):
            out.append("")
            out.append(f"目标会话：{lazy_run['target']}")
        switch = stages.get("switch_five", {})
        if switch:
            out.append("")
            out.append(
                f"切换 5 个会话后缓存：{switch.get('cached_sessions')} "
                f"（上限 {switch.get('cache_size')}）"
            )
        cap = stages.get("cap", {})
        if cap:
            out.append(
                f"滚到上限：{cap.get('grew_from')} → {cap.get('loaded_messages')} 条"
                f"（上限 {cap.get('limit')}，已释放 {cap.get('dropped')}，"
                f"has_more={cap.get('has_more')}）"
            )
    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser(description="TUI lazy-loading benchmark (real service)")
    parser.add_argument("--service", default="http://127.0.0.1:4096")
    parser.add_argument("--token-file", default=None)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--mode", choices=("lazy", "eager"), default=None, help=argparse.SUPPRESS)
    parser.add_argument("--session", default=None, help="force one session id to open/scoll")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    token = read_token(args.token_file)
    if args.session:
        os.environ["NINI_LAZY_BENCH_SESSION"] = args.session

    if os.environ.get(CHILD_ENV):
        result = asyncio.run(
            run_child(args.mode or "lazy", args.service, token, args.session)
        )
        print(json.dumps(result, ensure_ascii=False))
        return 0

    runs: dict[str, list[dict[str, Any]]] = {"eager": [], "lazy": []}
    for index in range(max(1, args.runs)):
        for mode in ("eager", "lazy"):
            started = time.perf_counter()
            payload = spawn(mode, args.service, token)
            payload["process_ms"] = round((time.perf_counter() - started) * 1000, 1)
            runs[mode].append(payload)
            print(f"run {index + 1}/{args.runs} {mode}: {payload.get('wall_ms')} ms in-process",
                  file=sys.stderr)

    if args.json:
        print(json.dumps(runs, ensure_ascii=False, indent=2))
    else:
        print(table(runs))
        print()
        print(f"service: {args.service} · runs: {args.runs} · 110x34 · median")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
