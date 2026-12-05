#!/usr/bin/env python3
"""Baseline: event-bus ``publish -> subscriber`` latency, and what degrades it.

Pure stdlib + ``nini_core``. No provider credentials, no network, no ``~/.nini``:
every run builds its own sqlite runtime inside ``tempfile.mkdtemp()``.

Each run is **self-controlled**: one turn emits 400 paced ``TextDelta``s (2 ms
apart). The first 200 deltas run with nothing else on the loop (control
window); the side load of the scenario starts exactly when delta #201 is
produced and overlaps the remaining 200 (loaded window). Comparing the two
windows of the *same* run cancels host drift, which on this machine is larger
than the effect being measured (load average 4-7 while benchmarking).

Scenarios (3 runs each, rotating order):
A. ``idle``    no side load at all — its second window is a drift control.
B. ``replay``  a second connection calls ``EventBus.open_stream(since=0)`` on a
               bus holding 6000 persisted events (the replay path).
C. ``grep``    one real ``nini_core.tools.grep.GrepTool`` run over ~1000 x 2 KB
               files (fully synchronous, so it blocks the event loop).

Every scenario starts from the same 6000-event history, so the only difference
between A and B/C is the side load itself.

Metrics (all ``time.monotonic_ns()``):
* ``publish_to_receive`` (headline): subscriber yields ``part.delta`` minus the
  stamp taken in a wrapper just *before* ``EventBus.publish`` enters its critical
  section — lock wait, sqlite write, fan-out and scheduling included.
* ``deliver``: same minus the sqlite write (``t_durable -> receive``), i.e. the
  part of the bus path after the row is durable.
* ``delta_gap``: arrival gap between two consecutive ``part.delta`` frames. This
  is the only metric that can see a *synchronous* block: a 45 ms grep freezes the
  loop before the next delta can even be produced, so no single event's latency
  carries the stall — it shows up as a hole in the stream.
* ``emit_to_receive`` (helper): fake-provider stamp before it yields the delta.
  It cannot see a block that happened before the delta was emitted.

Stamps are matched to events by the delta's unique payload text, so no file under
``packages/`` is patched; only ``bus.publish`` / ``store.append_event`` on the
runtime instance under test are wrapped.

Usage::

    .venv/bin/python scripts/bench_event_latency.py
    .venv/bin/python scripts/bench_event_latency.py --runs 5 --out /tmp/b.json

JSON goes to stdout (and to ``--out``); a human table goes to stderr. Any failure
prints its reason to stderr and exits non-zero.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import platform
import shutil
import statistics
import sys
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from nini_core.provider.base import Done, TextDelta, Usage
from nini_core.runtime import SqliteRuntime
from nini_core.tools.base import ToolContext
from nini_core.tools.grep import GrepTool

DELTAS = 400
LOAD_AT = 200
DELTA_INTERVAL_S = 0.002
FILLER_EVENTS = 6000
GREP_FILES = 1000
GREP_FILE_BYTES = 2048
REPLAY_LIMIT = 12000  # > FILLER_EVENTS, so `since=0` really replays instead of resyncing
TURN_TIMEOUT_S = 60.0
DEFAULT_OUT = Path(
    "~/skill-workstation/docs/arch-design/analysis/data/bench-event-latency-20261206.json"
).expanduser()

SCENARIOS = ("idle", "replay", "grep")


# --------------------------------------------------------------------------
# fake provider: paced TextDeltas, no network, stamps its yield time
# --------------------------------------------------------------------------
class PacedProvider:
    """Minimal offline ``Provider``: N deltas at a fixed cadence, then ``Done``."""

    name = "bench-paced"

    def __init__(
        self,
        *,
        tag: str,
        deltas: int = DELTAS,
        interval: float = DELTA_INTERVAL_S,
        load_gate: asyncio.Event | None = None,
        load_at: int = LOAD_AT,
    ) -> None:
        self.tag = tag
        self.deltas = int(deltas)
        self.interval = float(interval)
        self.load_gate = load_gate
        self.load_at = int(load_at)
        self.emitted_ns: dict[str, int] = {}

    async def stream(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        *,
        model: str | None = None,
    ):
        for i in range(self.deltas):
            if i == self.load_at and self.load_gate is not None:
                # Side load starts exactly when the loaded window opens.
                self.load_gate.set()
            await asyncio.sleep(self.interval)
            token = f"{self.tag}-{i:04d};"
            self.emitted_ns[token] = time.monotonic_ns()
            yield TextDelta(text=token)
        yield Done(usage=Usage(input_tokens=8, output_tokens=self.deltas))


# --------------------------------------------------------------------------
# publish-side stamps (instance-level wrappers only)
# --------------------------------------------------------------------------
class PublishStamps:
    """Record ``t_publish`` (bus.publish entry) and ``t_durable`` per event.

    Stamps are attached by the delta's unique text, so concurrent publishes from
    other tasks cannot be mismatched.
    """

    def __init__(self, bus: Any) -> None:
        self.bus = bus
        #: part.delta payload text -> monotonic ns just before publish() took the lock
        self.publish_ns: dict[str, int] = {}
        #: sequence number -> monotonic ns once the sqlite row was durable
        self.durable_ns: dict[int, int] = {}
        self._orig_publish = bus.publish
        store = getattr(bus, "_store", None)
        self._store = store
        self._orig_append = getattr(store, "append_event", None)

    def install(self) -> None:
        orig_publish = self._orig_publish
        publish_ns = self.publish_ns

        async def publish(
            type: str,
            session: str | None = None,
            data: dict[str, Any] | None = None,
            **kwargs: Any,
        ) -> int:
            if type == "part.delta" and isinstance(data, dict):
                token = data.get("delta")
                if isinstance(token, str):
                    publish_ns[token] = time.monotonic_ns()
            return await orig_publish(type, session, data, **kwargs)

        self.bus.publish = publish  # type: ignore[method-assign]

        if self._orig_append is not None:
            orig_append = self._orig_append
            durable_ns = self.durable_ns

            async def append_event(*args: Any, **kwargs: Any) -> Any:
                result = await orig_append(*args, **kwargs)
                seq = kwargs.get("seq")
                if seq is None and args:
                    seq = args[0]
                if seq is not None:
                    durable_ns[int(seq)] = time.monotonic_ns()
                return result

            self._store.append_event = append_event  # type: ignore[method-assign]


# --------------------------------------------------------------------------
# subscriber
# --------------------------------------------------------------------------
async def drain(
    sub: Any,
    session_id: str,
    stamps: PublishStamps,
    emitted_ns: dict[str, int],
    samples: dict[str, list[dict[str, float]]],
    gaps_ms: dict[str, list[float]],
    state: dict[str, Any],
) -> None:
    seen = 0
    async for event in sub:
        now = time.monotonic_ns()
        etype = event.get("type")
        if etype == "part.delta" and event.get("session") == session_id:
            data = event.get("data") or {}
            token = data.get("delta")
            if isinstance(token, str):
                t_pub = stamps.publish_ns.pop(token, None)
                t_emit = emitted_ns.pop(token, None)
                if t_pub is not None:
                    seq = int(event.get("seq") or 0)
                    t_dur = stamps.durable_ns.get(seq)
                    sample: dict[str, float] = {
                        "publish_to_receive_ms": (now - t_pub) / 1e6,
                        "write_ms": (t_dur - t_pub) / 1e6 if t_dur is not None else math.nan,
                    }
                    if t_dur is not None:
                        sample["deliver_ms"] = (now - t_dur) / 1e6
                    if t_emit is not None:
                        sample["emit_to_receive_ms"] = (now - t_emit) / 1e6
                    phase = "control" if seen < LOAD_AT else "loaded"
                    samples[phase].append(sample)
                    if seen > 0:
                        gaps_ms[phase].append((now - state["last_delta_ns"]) / 1e6)
                    state["last_delta_ns"] = now
                    seen += 1
        elif etype == "turn.finished" and event.get("session") == session_id:
            state["finished_ns"] = now
            break


# --------------------------------------------------------------------------
# side loads (both wait for the loaded window to open)
# --------------------------------------------------------------------------
async def replay_second_connection(bus: Any, *, gate: asyncio.Event) -> dict[str, Any]:
    """Open a second stream with ``since=0`` — the replay / reconnect path."""
    await gate.wait()
    started = time.monotonic_ns()
    events, sub = await bus.open_stream(0)
    opened = time.monotonic_ns()
    first_type = events[0].get("type") if events else None
    # A real connection would now write the backlog out; touching every event
    # keeps the list materialised (core already built it in `open_stream`).
    for _event in events:
        pass
    await sub.aclose()
    return {
        "replay_ms": (opened - started) / 1e6,
        "replayed_events": len(events),
        "resync": first_type == "resync.required",
    }


def write_grep_corpus(workspace: Path) -> Path:
    """~1000 x 2 KB ASCII files; no line matches the benchmark pattern."""
    root = workspace / "corpus"
    root.mkdir(parents=True, exist_ok=True)
    for i in range(GREP_FILES):
        lines: list[str] = []
        size = 0
        j = 0
        while size < GREP_FILE_BYTES:
            line = (
                f"def handler_{i}_{j}(request, context):  # row {i}-{j} payload\n"
                f"    value = request.value * {j} + {i}\n"
                f"    return value\n"
            )
            lines.append(line)
            size += len(line)
            j += 1
        (root / f"mod_{i:04d}.py").write_text("".join(lines)[:GREP_FILE_BYTES], encoding="utf-8")
    return root


async def run_grep(workspace: Path, *, gate: asyncio.Event) -> dict[str, Any]:
    """One real, fully synchronous grep over the corpus (blocks the loop)."""
    await gate.wait()
    tool = GrepTool()
    ctx = ToolContext(workspace=workspace)
    started = time.monotonic_ns()
    result = await tool.run(
        {"pattern": r"ZQX_NO_MATCH_[0-9]{6}", "path": "corpus", "max_results": 50},
        ctx,
    )
    finished = time.monotonic_ns()
    return {
        "grep_ms": (finished - started) / 1e6,
        "ok": result.ok,
        "tool_duration_ms": result.duration_ms,
        "matches": result.meta.get("matches"),
    }


# --------------------------------------------------------------------------
# stats helpers
# --------------------------------------------------------------------------
def _pct(values: list[float], p: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    k = max(1, math.ceil(p / 100.0 * len(ordered)))
    return ordered[min(k, len(ordered)) - 1]


def _summary(values: list[float]) -> dict[str, float | int | None]:
    clean = [v for v in values if not math.isnan(v)]
    if not clean:
        return {"n": 0, "p50_ms": None, "p99_ms": None, "max_ms": None, "mean_ms": None}
    return {
        "n": len(clean),
        "p50_ms": _pct(clean, 50),
        "p99_ms": _pct(clean, 99),
        "max_ms": max(clean),
        "mean_ms": statistics.fmean(clean),
    }


def _phase_summary(samples: list[dict[str, float]], gaps: list[float]) -> dict[str, Any]:
    return {
        "n": len(samples),
        "publish": _summary([s["publish_to_receive_ms"] for s in samples]),
        "deliver": _summary([s["deliver_ms"] for s in samples if "deliver_ms" in s]),
        "emit": _summary([s["emit_to_receive_ms"] for s in samples if "emit_to_receive_ms" in s]),
        "write": _summary([s["write_ms"] for s in samples]),
        "gap": _summary(gaps),
    }


def _ratio(value: float | None, base: float | None) -> float | None:
    if value is None or base is None or base == 0:
        return None
    return value / base


def _median(values: list[float | None]) -> float | None:
    clean = [v for v in values if v is not None and not math.isnan(v)]
    return statistics.median(clean) if clean else None


# --------------------------------------------------------------------------
# one run: control window + loaded window, same process, same db
# --------------------------------------------------------------------------
async def run_once(scenario: str, run_index: int) -> dict[str, Any]:
    workdir = Path(tempfile.mkdtemp(prefix=f"nini-bench-{scenario}-{run_index}-"))
    if str(workdir.resolve()).startswith(str(Path("~/.nini").expanduser())):
        raise RuntimeError(f"refusing to use {workdir}")
    workspace = workdir / "ws"
    workspace.mkdir(parents=True)
    if scenario == "grep":
        # Build the corpus before the turn: 1000 fresh files would otherwise leave
        # dirty pages that slow the sqlite writes of the turn itself (setup cost
        # leaking into the measurement).
        write_grep_corpus(workspace)

    gate = asyncio.Event()
    provider = PacedProvider(tag=f"{scenario}{run_index}", load_gate=gate, load_at=LOAD_AT)
    runtime = SqliteRuntime(
        workdir / "nini.db",
        workspace=workspace,
        provider=provider,
        replay_limit=REPLAY_LIMIT,
    )
    try:
        await runtime.start()
        session = await runtime.create_session(title=f"bench {scenario}")
        # Every scenario starts from the same 6000-event history, so the only
        # difference between A and B is B's extra `open_stream(since=0)` and
        # between A and C is C's extra grep. (Without this, a fresh-db run pays
        # page growth on its first inserts and the comparison measures that.)
        for i in range(FILLER_EVENTS):
            await runtime.bus.publish("bench.filler", None, {"i": i})

        stamps = PublishStamps(runtime.bus)
        stamps.install()
        sub = runtime.bus.subscribe()

        samples: dict[str, list[dict[str, float]]] = {"control": [], "loaded": []}
        gaps_ms: dict[str, list[float]] = {"control": [], "loaded": []}
        state: dict[str, Any] = {}
        drain_task = asyncio.create_task(
            drain(sub, session.id, stamps, provider.emitted_ns, samples, gaps_ms, state)
        )

        prompt_started = time.monotonic_ns()
        await runtime.prompt(session.id, "stream, please")

        side: asyncio.Task[dict[str, Any]] | None = None
        if scenario == "replay":
            side = asyncio.create_task(replay_second_connection(runtime.bus, gate=gate))
        elif scenario == "grep":
            side = asyncio.create_task(run_grep(workspace, gate=gate))

        await asyncio.wait_for(drain_task, timeout=TURN_TIMEOUT_S)
        side_result = await asyncio.wait_for(side, timeout=TURN_TIMEOUT_S) if side else None

        turn_ms = (state.get("finished_ns", time.monotonic_ns()) - prompt_started) / 1e6
        await sub.aclose()

        if len(samples["control"]) < int(LOAD_AT * 0.9):
            raise RuntimeError(
                f"scenario {scenario} run {run_index}: only "
                f"{len(samples['control'])}/{LOAD_AT} control-window samples captured"
            )
        if len(samples["loaded"]) < int((DELTAS - LOAD_AT) * 0.9):
            raise RuntimeError(
                f"scenario {scenario} run {run_index}: only "
                f"{len(samples['loaded'])}/{DELTAS - LOAD_AT} loaded-window samples captured"
            )
        if scenario == "replay" and side_result and side_result["resync"]:
            raise RuntimeError(
                f"scenario replay run {run_index}: got resync.required, not a replay"
            )
        if scenario == "grep" and side_result and not side_result["ok"]:
            raise RuntimeError(f"scenario grep run {run_index}: grep failed: {side_result}")

        control = _phase_summary(samples["control"], gaps_ms["control"])
        loaded = _phase_summary(samples["loaded"], gaps_ms["loaded"])
        return {
            "run": run_index,
            "control": control,
            "loaded": loaded,
            "ratio": {
                "publish_p50_x": _ratio(loaded["publish"]["p50_ms"], control["publish"]["p50_ms"]),
                "publish_p99_x": _ratio(loaded["publish"]["p99_ms"], control["publish"]["p99_ms"]),
                "deliver_p99_x": _ratio(loaded["deliver"]["p99_ms"], control["deliver"]["p99_ms"]),
                "gap_p99_x": _ratio(loaded["gap"]["p99_ms"], control["gap"]["p99_ms"]),
                "gap_max_x": _ratio(loaded["gap"]["max_ms"], control["gap"]["max_ms"]),
            },
            "turn_ms": turn_ms,
            "loadavg": round(os.getloadavg()[0], 2),
            "side": side_result,
            # Popped by bench(): pooled across runs, never written to the JSON.
            "_samples": samples,
            "_gaps": gaps_ms,
        }
    finally:
        await runtime.stop()
        shutil.rmtree(workdir, ignore_errors=True)


# --------------------------------------------------------------------------
# aggregation / main
# --------------------------------------------------------------------------
def aggregate(scenario: str, runs: list[dict[str, Any]], pooled: dict[str, Any]) -> dict[str, Any]:
    def phase_col(phase: str, *path: str) -> list[float | None]:
        out: list[float | None] = []
        for item in runs:
            value: Any = item[phase]
            for key in path:
                value = value[key]
            out.append(value)
        return out

    median = {
        "control_publish_p50_ms": _median(phase_col("control", "publish", "p50_ms")),
        "control_publish_p99_ms": _median(phase_col("control", "publish", "p99_ms")),
        "loaded_publish_p50_ms": _median(phase_col("loaded", "publish", "p50_ms")),
        "loaded_publish_p99_ms": _median(phase_col("loaded", "publish", "p99_ms")),
        "loaded_publish_max_ms": _median(phase_col("loaded", "publish", "max_ms")),
        "control_deliver_p50_ms": _median(phase_col("control", "deliver", "p50_ms")),
        "control_deliver_p99_ms": _median(phase_col("control", "deliver", "p99_ms")),
        "loaded_deliver_p99_ms": _median(phase_col("loaded", "deliver", "p99_ms")),
        "control_gap_p50_ms": _median(phase_col("control", "gap", "p50_ms")),
        "control_gap_max_ms": _median(phase_col("control", "gap", "max_ms")),
        "loaded_gap_p99_ms": _median(phase_col("loaded", "gap", "p99_ms")),
        "loaded_gap_max_ms": _median(phase_col("loaded", "gap", "max_ms")),
        "ratio_p50_x": _median([r["ratio"]["publish_p50_x"] for r in runs]),
        "ratio_p99_x": _median([r["ratio"]["publish_p99_x"] for r in runs]),
        "ratio_gap_max_x": _median([r["ratio"]["gap_max_x"] for r in runs]),
        "turn_ms": _median([r["turn_ms"] for r in runs]),
    }
    side = next((r["side"] for r in runs if r.get("side")), None)
    return {
        "scenario": scenario,
        "runs": runs,
        "median": median,
        "pooled": {
            "control": _phase_summary(pooled["control"], pooled["control_gaps"]),
            "loaded": _phase_summary(pooled["loaded"], pooled["loaded_gaps"]),
        },
        "side_load": side,
    }


async def bench(runs: int) -> dict[str, Any]:
    # Round-robin with a rotating order: idle/replay/grep, then grep/idle/replay,
    # then replay/grep/idle … so neither a load burst nor a warm-up effect lands
    # on one scenario only.
    collected: dict[str, list[dict[str, Any]]] = {scenario: [] for scenario in SCENARIOS}
    pooled: dict[str, dict[str, list[Any]]] = {
        scenario: {"control": [], "loaded": [], "control_gaps": [], "loaded_gaps": []}
        for scenario in SCENARIOS
    }
    for index in range(1, runs + 1):
        offset = (index - 1) % len(SCENARIOS)
        for scenario in SCENARIOS[offset:] + SCENARIOS[:offset]:
            result = await run_once(scenario, index)
            run_samples = result.pop("_samples")
            run_gaps = result.pop("_gaps")
            for phase in ("control", "loaded"):
                pooled[scenario][phase] += run_samples[phase]
                pooled[scenario][f"{phase}_gaps"] += run_gaps[phase]
            collected[scenario].append(result)
            print(
                f"  {scenario:6s} run {index}: "
                f"control p50={result['control']['publish']['p50_ms']:.3f} "
                f"p99={result['control']['publish']['p99_ms']:.3f} ms | "
                f"loaded p50={result['loaded']['publish']['p50_ms']:.3f} "
                f"p99={result['loaded']['publish']['p99_ms']:.3f} ms | "
                f"x_p50={result['ratio']['publish_p50_x']:.2f} "
                f"x_p99={result['ratio']['publish_p99_x']:.2f} | "
                f"gap max ctl={result['control']['gap']['max_ms']:.1f} "
                f"ld={result['loaded']['gap']['max_ms']:.1f} ms | "
                f"turn={result['turn_ms']:.0f}ms load={result['loadavg']:.1f}"
                + (f" | side={result['side']}" if result.get("side") else ""),
                file=sys.stderr,
            )

    results = {
        scenario: aggregate(scenario, collected[scenario], pooled[scenario])
        for scenario in SCENARIOS
    }
    idle = results["idle"]["median"]
    comparisons = {}
    for scenario in ("replay", "grep"):
        med = results[scenario]["median"]
        comparisons[scenario] = {
            # self-controlled: loaded window vs the same run's own control window
            "self_p50_x": med["ratio_p50_x"],
            "self_p99_x": med["ratio_p99_x"],
            "self_gap_max_x": med["ratio_gap_max_x"],
            # absolute: loaded window vs the idle scenario's control window
            "vs_idle_p50_x": _ratio(med["loaded_publish_p50_ms"], idle["control_publish_p50_ms"]),
            "vs_idle_p99_x": _ratio(med["loaded_publish_p99_ms"], idle["control_publish_p99_ms"]),
            "vs_idle_gap_max_x": _ratio(med["loaded_gap_max_ms"], idle["control_gap_max_ms"]),
        }

    return {
        "generated_at": datetime.now(UTC).isoformat(),
        "config": {
            "runs_per_scenario": runs,
            "deltas_per_turn": DELTAS,
            "control_window": f"deltas 0..{LOAD_AT - 1} (no side load)",
            "loaded_window": f"deltas {LOAD_AT}..{DELTAS - 1} (side load starts at #{LOAD_AT})",
            "delta_interval_ms": DELTA_INTERVAL_S * 1000,
            "filler_events_per_run": FILLER_EVENTS,
            "replay_limit": REPLAY_LIMIT,
            "grep_files": GREP_FILES,
            "grep_file_bytes": GREP_FILE_BYTES,
            "storage": "SqliteRuntime in tempfile.mkdtemp() (WAL), never ~/.nini",
            "provider": "PacedProvider (offline fake, no network)",
            "metric": (
                "publish_to_receive = t(subscriber yields part.delta) - t(bus.publish "
                "entry, before lock); deliver = t_durable -> receive; delta_gap = "
                "arrival gap between consecutive part.delta frames; emit_to_receive = "
                "fake-provider yield -> receive"
            ),
            "host": {
                "platform": platform.platform(),
                "python": platform.python_version(),
                "machine": platform.machine(),
            },
        },
        "scenarios": results,
        "degradation": comparisons,
    }


def _print_table(payload: dict[str, Any]) -> None:
    idle = payload["scenarios"]["idle"]["median"]
    print(
        "\n=== publish -> subscriber (median of runs, ms); x = loaded / own control ===",
        file=sys.stderr,
    )
    print(
        f"{'scenario':8s} {'ctl p50':>8s} {'ctl p99':>8s} {'ld p50':>8s} {'ld p99':>8s} "
        f"{'x_p50':>6s} {'x_p99':>6s}",
        file=sys.stderr,
    )
    for scenario in SCENARIOS:
        med = payload["scenarios"][scenario]["median"]
        print(
            f"{scenario:8s} {med['control_publish_p50_ms']:8.3f} "
            f"{med['control_publish_p99_ms']:8.3f} "
            f"{med['loaded_publish_p50_ms']:8.3f} {med['loaded_publish_p99_ms']:8.3f} "
            f"{med['ratio_p50_x']:6.2f} {med['ratio_p99_x']:6.2f}",
            file=sys.stderr,
        )

    print(
        "\n=== part.delta arrival gap (median of runs, ms; cadence 2.0 ms) ===",
        file=sys.stderr,
    )
    print(
        f"{'scenario':8s} {'ctl p99':>8s} {'ctl max':>8s} {'ld p99':>8s} {'ld max':>8s} "
        f"{'x_max':>6s} {'turn_ms':>8s}",
        file=sys.stderr,
    )
    for scenario in SCENARIOS:
        med = payload["scenarios"][scenario]["median"]
        print(
            f"{scenario:8s} {med['control_gap_p50_ms']:8.3f} {med['control_gap_max_ms']:8.3f} "
            f"{med['loaded_gap_p99_ms']:8.3f} {med['loaded_gap_max_ms']:8.3f} "
            f"{med['ratio_gap_max_x']:6.2f} {med['turn_ms']:8.0f}",
            file=sys.stderr,
        )

    print(
        "\n=== pooled over all runs (ms) ===",
        file=sys.stderr,
    )
    for scenario in SCENARIOS:
        pool = payload["scenarios"][scenario]["pooled"]
        ctl, ld = pool["control"], pool["loaded"]
        print(
            f"{scenario:8s} control n={ctl['n']:4d} p50={ctl['publish']['p50_ms']:6.3f} "
            f"p99={ctl['publish']['p99_ms']:6.3f} | loaded n={ld['n']:4d} "
            f"p50={ld['publish']['p50_ms']:6.3f} p99={ld['publish']['p99_ms']:6.3f} "
            f"max={ld['publish']['max_ms']:8.3f} | gap max ctl/ld="
            f"{ctl['gap']['max_ms']:6.2f}/{ld['gap']['max_ms']:6.2f}",
            file=sys.stderr,
        )

    print(
        "\n=== helper: durable write -> subscriber, and provider-yield -> subscriber ===",
        file=sys.stderr,
    )
    for scenario in SCENARIOS:
        med = payload["scenarios"][scenario]["median"]
        print(
            f"{scenario:8s} deliver ctl p50/p99={med['control_deliver_p50_ms']:5.3f}/"
            f"{med['control_deliver_p99_ms']:5.3f} ld p99={med['loaded_deliver_p99_ms']:5.3f}",
            file=sys.stderr,
        )
    for scenario in ("replay", "grep"):
        print(
            f"  {scenario} side load: {json.dumps(payload['scenarios'][scenario]['side_load'])}",
            file=sys.stderr,
        )
    print(
        f"  idle control baseline: p50={idle['control_publish_p50_ms']:.3f} ms "
        f"p99={idle['control_publish_p99_ms']:.3f} ms",
        file=sys.stderr,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--runs", type=int, default=3, help="runs per scenario (default 3)")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="JSON output path")
    args = parser.parse_args(argv)

    if args.runs < 1:
        print("--runs must be >= 1", file=sys.stderr)
        return 2
    try:
        payload = asyncio.run(bench(args.runs))
    except Exception as exc:  # noqa: BLE001 - report, then fail loudly
        print(f"benchmark failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1

    try:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(
            json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    except OSError as exc:
        print(f"could not write {args.out}: {exc}", file=sys.stderr)
        return 1
    _print_table(payload)
    print(f"\nwrote {args.out}", file=sys.stderr)
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
