"""Background archival/trimming of the core ``events`` table (T1392).

The scheduler is one task started by ``app._lifespan`` when
``settings.events_maintenance`` is true and the runtime store is the sqlite one
(``nini_core.store.SqliteStore``):

* wait ``events_maintenance_delay_s`` (default 5 min) so startup is quick and a
  restart-heavy hour does not run maintenance repeatedly;
* run one retention pass (``nini_core.event_retention.run_event_retention``),
  log a concise single-line JSON result;
* sleep ``events_maintenance_interval_s`` (default 6 h) and repeat;
* stop promptly on the stop event or task cancellation and never raise out of
  the task.

Operators and tests can run a single pass explicitly without the daemon::

    python -m nini_service.events_maintenance --home ~/.nini --once
    nini-service --events-maintenance-once --home ~/.nini

Both print the JSON :class:`RetentionReport` on stdout.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import signal
import sys
from datetime import datetime
from typing import Any

from nini_core.event_retention import (
    RetentionReport,
    RetentionRule,
    run_event_retention,
    supports_event_retention,
)

from nini_service.config import Settings

log = logging.getLogger("nini_service.events_maintenance")


def runtime_store_for(runtime: Any) -> Any:
    """The runtime's sqlite store (core store behind an adapter router), or ``None``.

    2026-12-31 fix: in adapter mode ``state.runtime`` is an ``AgentRouter`` which
    has no ``.store`` — only ``.core_runtime`` holds the in-process core runtime
    (same shape ``app.state.importer`` uses). Without this the lifespan got
    ``store = None``: ``supports_event_retention`` was false so the events
    maintenance task was never started (letting ``part.delta`` grow to millions
    of rows), and the CJK bigram indexer never started either. A stub / single
    runtime still resolves its own ``store``.
    """
    core = getattr(runtime, "core_runtime", None)
    if core is not None:
        store = getattr(core, "store", None)
        if store is not None:
            return store
    return getattr(runtime, "store", None)


def rules_from_settings(settings: Settings) -> tuple[RetentionRule, ...]:
    """The active retention rules for *settings* (``0`` days disables a rule)."""
    rules: list[RetentionRule] = []
    if settings.events_retention_days > 0:
        rules.append(
            RetentionRule(type="part.delta", retention_days=float(settings.events_retention_days))
        )
    if settings.events_part_updated_retention_days > 0:
        rules.append(
            RetentionRule(
                type="part.updated",
                retention_days=float(settings.events_part_updated_retention_days),
            )
        )
    return tuple(rules)


async def run_once(
    store: Any,
    settings: Settings,
    *,
    now: datetime | None = None,
) -> RetentionReport:
    """One retention pass against *store* using *settings* (never raises for
    archive/verify/delete failures — they are reported)."""
    return await run_event_retention(
        store,
        rules=rules_from_settings(settings),
        protect_seq=settings.events_protect_seq,
        batch_size=settings.events_prune_batch,
        archive_dir=settings.event_archive_dir,
        now=now,
    )


def _log_report(report: RetentionReport, logger: logging.Logger = log) -> None:
    payload = json.dumps(report.to_dict(), ensure_ascii=False, sort_keys=True)
    if report.stop_reason == "done":
        logger.info("events maintenance: %s", payload)
    else:
        logger.warning(
            "events maintenance stopped (%s): %s",
            report.stop_reason,
            payload,
        )


async def run_events_maintenance_loop(
    store: Any,
    settings: Settings,
    stop_event: asyncio.Event | None = None,
    *,
    log: logging.Logger = log,
) -> None:
    """Scheduler loop: delay → pass → interval → … until *stop_event*.

    A pass failure is logged and retried next interval; cancellation and the
    stop event both end the task promptly, and nothing is ever raised out of
    the task so a maintenance problem cannot take the daemon down.
    """
    stop = stop_event or asyncio.Event()
    if not settings.events_maintenance:
        log.info("events maintenance disabled by settings")
        return
    if not supports_event_retention(store):
        log.info("events maintenance skipped: store has no sqlite events support")
        return
    try:
        if settings.events_maintenance_delay_s > 0:
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(stop.wait(), timeout=settings.events_maintenance_delay_s)
        while not stop.is_set():
            try:
                report = await run_once(store, settings)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - maintenance must not kill the daemon
                log.warning(
                    "events maintenance pass failed (%s: %s); retrying in %ss",
                    type(exc).__name__,
                    exc,
                    settings.events_maintenance_interval_s,
                )
            else:
                _log_report(report, log)
            if stop.is_set():
                break
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(stop.wait(), timeout=settings.events_maintenance_interval_s)
    except asyncio.CancelledError:
        return
    except Exception:  # noqa: BLE001 - never raise out of the background task
        log.exception("events maintenance loop stopped unexpectedly")


async def run_once_cli(
    settings: Settings,
    *,
    now: datetime | None = None,
) -> RetentionReport:
    """Open `settings.db_path` as a `SqliteStore`, run one pass, close it."""
    from nini_core.store import SqliteStore

    store = SqliteStore(settings.db_path)
    await store.open()
    try:
        return await run_once(store, settings, now=now)
    finally:
        await store.close()


def _print_report(report: RetentionReport) -> None:
    print(json.dumps(report.to_dict(), ensure_ascii=False, sort_keys=True))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m nini_service.events_maintenance",
        description=__doc__,
    )
    parser.add_argument("--home", default=None, help="state dir (default: ~/.nini)")
    parser.add_argument("--workspace", default=None, help="workspace root (default: cwd)")
    parser.add_argument(
        "--once",
        action="store_true",
        help="run a single pass, print the JSON report, and exit",
    )
    parser.add_argument("--log-level", default="INFO")
    return parser


async def _run_loop_cli(settings: Settings) -> int:
    from nini_core.store import SqliteStore

    store = SqliteStore(settings.db_path)
    await store.open()
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError, RuntimeError):
            loop.add_signal_handler(sig, stop.set)
    try:
        await run_events_maintenance_loop(store, settings, stop)
    finally:
        await store.close()
    return 0


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    level = getattr(logging, str(args.log_level).upper(), logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )
    settings = Settings.from_env(home=args.home, workspace=args.workspace, watch=False)
    settings.ensure_home()
    if args.once:
        report = asyncio.run(run_once_cli(settings))
        _print_report(report)
        return 0 if report.stop_reason == "done" else 1
    return asyncio.run(_run_loop_cli(settings))


if __name__ == "__main__":
    raise SystemExit(main())
