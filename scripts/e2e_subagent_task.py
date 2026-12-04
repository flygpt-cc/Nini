#!/usr/bin/env python3
"""E2E: the `task` tool against a **real** nini-service (contract §33).

`scripts/e2e_three_ends.py` proves the transport; `examples/subagent-task/demo.py`
proves the orchestrator in-process. Neither runs the fan-out through the HTTP API
that Web/Mobile actually speak, so this script closes that gap: a real service
with the real `nini_core` runtime, a scripted model that calls `task`, and a
human approving it over `POST /api/permissions/{id}`.

What is checked (each step prints its own PASS line):

  1. real service boots, `/api/info` says `runtime: nini_core`
  2. `task` needs human approval — the parent turn blocks on
     `permission.requested(tool=task)` and nothing is spawned before the allow
  3. approving it really spawns a child session (a row, not an inner loop)
  4. `GET /sessions/{id}/children` reports it with `kind=subagent` + label
  5. the child is hidden from the default list and shows under `include=all`
  6. the parent row carries `subagent_summary` (badge data, §33.1)
  7. the parent's transcript holds the *summary*, not the child's transcript
  8. no traceback in the service log

    uv run python scripts/e2e_subagent_task.py
    uv run python scripts/e2e_subagent_task.py --verbose

Exit code 0 only when every check passed; the service is always killed.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import websockets

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))

# Reuse the proven harness pieces instead of keeping a second copy of them.
from e2e_three_ends import (  # noqa: E402
    FakeModel,
    Step,
    _chunk,
    _last_user,
    _text_deltas,
    drain,
    free_port,
    spawn,
    wait_http,
)

CHILD_PROMPT = "CHILD-PROMPT: list the config files"
CHILD_REPLY = "child says: 3 config files, see nini.toml"
PARENT_REPLY = "delegated, done."


class TaskModel(FakeModel):
    """Parent turn calls `task`; the child turn answers with plain text."""

    def turn(self, payload: dict[str, Any]) -> tuple[list[dict[str, Any]], float]:
        messages = payload.get("messages") or []
        self.requests.append(payload)
        last = messages[-1] if messages else {}
        if last.get("role") == "tool":
            return _text_deltas(PARENT_REPLY), 0.0
        content = _last_user(messages)
        if content.startswith("CHILD-PROMPT"):
            return _text_deltas(CHILD_REPLY), 0.0
        if content.startswith("DELEGATE"):
            return (
                [
                    _chunk(
                        {
                            "role": "assistant",
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "call_task",
                                    "type": "function",
                                    "function": {"name": "task", "arguments": ""},
                                }
                            ],
                        }
                    ),
                    _chunk(
                        {
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "function": {
                                        "arguments": json.dumps(
                                            {"tasks": [{"prompt": CHILD_PROMPT, "label": "config"}]}
                                        )
                                    },
                                }
                            ]
                        }
                    ),
                    _chunk({}, "tool_calls"),
                ],
                0.0,
            )
        return _text_deltas(f"nini: {content}"), 0.0


def http_json(url: str, payload: Any = None, token: str | None = None, method: str | None = None):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        request.add_header("content-type", "application/json")
    if token:
        request.add_header("authorization", f"Bearer {token}")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=15) as response:
            body = response.read().decode("utf-8", errors="replace")
            return response.status, (json.loads(body) if body.strip() else None)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            return exc.code, json.loads(body) if body.strip() else None
        except ValueError:
            return exc.code, body


class Recorder:
    """Collects the service's `/ws` frames so we can wait on specific types."""

    def __init__(self, url: str, raw_sink: list[str] | None = None) -> None:
        self.url = url
        self.events: list[dict[str, Any]] = []
        # Every frame exactly as the daemon sent it, for `--dump-events`.
        self.raw_sink = raw_sink if raw_sink is not None else []
        self.error: str | None = None
        self._task: asyncio.Task[None] | None = None
        self._stop = asyncio.Event()

    async def __aenter__(self) -> Recorder:
        self._task = asyncio.create_task(self._read())
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        """Stop the reader, and stay callable twice (step 8 *and* the `finally`).

        `gather(..., return_exceptions=True)` is what makes this safe: awaiting a
        cancelled task re-raises `CancelledError`, which is a `BaseException` and
        so walks straight through any `suppress(Exception)` around the call.
        """
        self._stop.set()
        task, self._task = self._task, None
        if task is None:
            return
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    async def _read(self) -> None:
        # Never wrap `recv()` in `wait_for`: cancelling it is unsupported and
        # silently drops frames (which is exactly how `session.created` on a
        # brand-new child went missing here). Read unconditionally and let
        # `__aexit__` stop us by closing the socket.
        try:
            async with websockets.connect(self.url) as socket:
                async for raw in socket:
                    if self._stop.is_set():
                        return
                    self.raw_sink.append(raw if isinstance(raw, str) else raw.decode())
                    try:
                        frame = json.loads(raw)
                    except ValueError:
                        continue
                    for event in frame.get("events") or [frame]:
                        if isinstance(event, dict) and event.get("type"):
                            self.events.append(event)
            self.error = f"closed code={socket.close_code} reason={socket.close_reason!r}"
        except Exception as exc:  # noqa: BLE001 - recorded, surfaced on failure
            self.error = f"{exc.__class__.__name__}: {exc}"

    async def wait_for(self, predicate: Any, timeout: float = 30.0) -> dict[str, Any] | None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for event in self.events:
                if predicate(event):
                    return event
            await asyncio.sleep(0.05)
        return None


def event_of(recorder: Recorder, session_id: str, type_: str) -> list[dict[str, Any]]:
    return [
        event
        for event in recorder.events
        if event.get("type") == type_ and event.get("session") in (session_id, None)
    ]


# -- reading a transcript ---------------------------------------------------
# `GET /messages` answers `{items: [Message, ...]}`, each message carrying `parts`
# (contract §11.1: the REST shape, the only reliable cold-start source). These
# three helpers flatten that into the parts we can actually assert on.


def _parts_of(history: Any, session_id: str) -> list[dict[str, Any]]:
    items = (history or {}).get("items") if isinstance(history, dict) else history
    parts: list[dict[str, Any]] = []
    for message in items or []:
        if not isinstance(message, dict):
            continue
        if message.get("session") not in (None, session_id):
            continue
        parts.extend(part for part in message.get("parts") or [] if isinstance(part, dict))
    return parts


def _tool_name(part: dict[str, Any]) -> str | None:
    """`tool` is the bare name *or* a full object — both spellings are legal."""
    tool = part.get("tool")
    if isinstance(tool, str):
        return tool
    if isinstance(tool, dict):
        name = tool.get("name")
        return name if isinstance(name, str) else None
    return None


def _tool_status(part: dict[str, Any]) -> str | None:
    state = part.get("state")
    if isinstance(state, str):
        return state
    if isinstance(state, dict):
        status = state.get("status")
        return status if isinstance(status, str) else None
    return None


def _tool_output(part: dict[str, Any]) -> str:
    state = part.get("state")
    if not isinstance(state, dict):
        return ""
    value = state.get("output")
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False) if value is not None else ""


async def run(verbose: bool, dump_events: Path | None = None) -> int:
    total = 8
    port = free_port(48100, 48499)
    home = Path(tempfile.mkdtemp(prefix="nini-task-home-"))
    workspace = Path(tempfile.mkdtemp(prefix="nini-task-ws-"))
    (workspace / "nini.toml").write_text("name = 'nini'\n", encoding="utf-8")
    model = TaskModel().start()
    service = None
    recorder: Recorder | None = None
    raw_sink: list[str] = []
    try:
        with Step(1, total, "spawn a real nini-service on the real runtime", verbose) as step:
            service = spawn(
                "nini_service",
                [
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(port),
                    "--home",
                    str(home),
                    "--workspace",
                    str(workspace),
                    "--no-watch",
                    "--log-level",
                    "info",
                ],
                {
                    "NINI_RUNTIME": "core",
                    "NINI_BASE_URL": model.base_url,
                    "NINI_MODEL": "nini-e2e",
                    "NINI_API_KEY": "e2e",
                    "NO_PROXY": "127.0.0.1,localhost",
                },
            )  # type: ignore[assignment]
            await wait_http(f"http://127.0.0.1:{port}/health")
            token = (home / "token").read_text(encoding="utf-8").strip()
            api = f"http://127.0.0.1:{port}"
            status, info = http_json(f"{api}/api/info", token=token)
            step.check("/api/info 200", status == 200, f"{status} {info}")
            step.check(
                "runtime is real nini_core, not the stub",
                isinstance(info, dict) and info.get("runtime") == "nini_core",
                info.get("runtime") if isinstance(info, dict) else info,
            )
            step.note(f"service :{port}  workspace {workspace}")

        with Step(2, total, "`task` waits for human approval before spawning", verbose) as step:
            status, session = http_json(
                f"{api}/api/sessions", {"title": "fan-out"}, token, method="POST"
            )
            step.check("created a parent session", status == 201, f"{status} {session}")
            sid = session["id"]
            since = http_json(f"{api}/api/sessions/{sid}/snapshot", token=token)[1]["last_seq"]
            recorder = Recorder(f"ws://127.0.0.1:{port}/ws?since={since}&token={token}", raw_sink)
            await recorder.__aenter__()
            status, _ = http_json(
                f"{api}/api/sessions/{sid}/prompt", {"text": "DELEGATE this"}, token, "POST"
            )
            step.check("prompt accepted", status == 200, str(status))
            pending = await recorder.wait_for(
                lambda event: event.get("type") == "permission.requested", timeout=30
            )
            step.check("saw permission.requested", pending is not None, "no event in 30s")
            request = (pending.get("data") or {}).get("request") or pending.get("data") or {}
            step.check(
                "the approval names the `task` tool",
                request.get("tool") == "task",
                request.get("tool"),
            )
            # Nothing may exist yet: the tool has not run.
            _, children = http_json(f"{api}/api/sessions/{sid}/children", token=token)
            step.check(
                "no child exists before the allow",
                (children or {}).get("total") == 0,
                children,
            )
            status, resolved = http_json(
                f"{api}/api/permissions/{request.get('id')}",
                {"decision": "allow", "by": "web"},
                token,
                "POST",
            )
            step.check("approval accepted", status == 200, f"{status} {resolved}")

        with Step(3, total, "the allow really spawns a child session", verbose) as step:
            child: dict[str, Any] | None = None
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                _, listing = http_json(f"{api}/api/sessions?include=all&limit=50", token=token)
                for item in (listing or {}).get("items") or []:
                    if item.get("parent_id") == sid:
                        child = item
                        break
                if child is not None:
                    break
                await asyncio.sleep(0.1)
            step.check("a child session row appeared", child is not None, "none in 60s")
            step.check("child.kind is subagent", child.get("kind") == "subagent", child.get("kind"))
            step.check(
                "child.label is the one we asked for",
                child.get("label") == "config",
                child.get("label"),
            )
            # The parent turn has to finish on its own (the tool returns a summary).
            # Wait on `turn.finished`, not on `message.completed`: the parent
            # completes a *first* message before it calls the tool, so that wait
            # would be satisfied before the fan-out even started.
            done = await recorder.wait_for(
                lambda event: event.get("type") == "turn.finished" and event.get("session") == sid,
                timeout=60,
            )
            step.check("the parent turn completed after the fan-out", done is not None)

        with Step(4, total, "GET /children reports the subagent tree", verbose) as step:
            status, children = http_json(f"{api}/api/sessions/{sid}/children", token=token)
            step.check("/children 200", status == 200, status)
            step.check("total == 1", children.get("total") == 1, children.get("total"))
            step.check(
                "descendants counts below the parent",
                children.get("descendants") == 1,
                children.get("descendants"),
            )
            ids = [item.get("id") for item in children.get("children") or []]
            step.check("the child we saw in the list is the one listed", child["id"] in ids, ids)
            step.check(
                "children carry a status, not just an id",
                all(item.get("status") for item in children.get("children") or []),
                children.get("children"),
            )

        with Step(5, total, "the child is hidden from the root list", verbose) as step:
            _, roots = http_json(f"{api}/api/sessions?limit=50", token=token)
            root_ids = [item.get("id") for item in (roots or {}).get("items") or []]
            step.check("parent is in the default list", sid in root_ids, root_ids)
            step.check("child is not", child["id"] not in root_ids, root_ids)
            _, everything = http_json(f"{api}/api/sessions?include=all&limit=50", token=token)
            all_ids = [item.get("id") for item in (everything or {}).get("items") or []]
            step.check("child appears under include=all", child["id"] in all_ids, all_ids)

        with Step(6, total, "the parent carries the §33 badge data", verbose) as step:
            _, one = http_json(f"{api}/api/sessions/{sid}", token=token)
            summary = (one or {}).get("subagent_summary")
            step.check("parent has subagent_summary", isinstance(summary, dict), summary)
            step.check("summary.total >= 1", (summary or {}).get("total", 0) >= 1, summary)
            _, bare = http_json(f"{api}/api/sessions/{child['id']}", token=token)
            step.check(
                "a child has no subagent_summary of its own",
                "subagent_summary" not in (bare or {}),
                bare,
            )

        with Step(7, total, "only the summary reaches the parent transcript", verbose) as step:
            # The contract is precise (runtime.py:545): the parent never sees the
            # child's transcript, it gets the child's last assistant text as
            # `conclusion` on one tool card. So "the child's reply" is *expected*
            # to show up — once, inside the tool result, and nowhere else.
            _, history = http_json(f"{api}/api/sessions/{sid}/messages?limit=50", token=token)
            parent = _parts_of(history, sid)
            task_cards = [part for part in parent if _tool_name(part) == "task"]
            step.check(
                "the parent transcript has one `task` tool card",
                len(task_cards) == 1,
                len(task_cards),
            )
            card = task_cards[0]
            step.check(
                "the card finished ok",
                _tool_status(card) in ("ok", "completed", "done"),
                _tool_status(card),
            )
            output = _tool_output(card)
            step.check(
                "the card carries the child's conclusion", CHILD_REPLY in output, output[:300]
            )
            step.check("the card carries the child's label", '"config"' in output, output[:300])
            leaked = [
                part
                for part in parent
                if part is not card
                and part.get("type") == "text"
                and CHILD_REPLY in (part.get("text") or "")
            ]
            step.check(
                "and never as the parent's own words", leaked == [], [p.get("text") for p in leaked]
            )
            own = [
                p.get("text")
                for p in parent
                if p.get("type") == "text" and PARENT_REPLY in (p.get("text") or "")
            ]
            step.check("the parent spoke for itself", own, parent)

            # The transcript really does live in the child session.
            _, child_history = http_json(
                f"{api}/api/sessions/{child['id']}/messages?limit=50", token=token
            )
            child_parts = _parts_of(child_history, child["id"])
            step.check(
                "the child's transcript is in the child session",
                any(
                    part.get("type") == "text" and CHILD_REPLY in (part.get("text") or "")
                    for part in child_parts
                ),
                child_parts,
            )
            # §33 fan-out rides the parent's stream, children's events stay theirs.
            # Wait for the badge rather than peeking: the stream is live, and a
            # bare list comprehension here races the daemon's fan-out.
            await recorder.wait_for(
                lambda event: (
                    event.get("type") == "session.subagents" and event.get("session") == sid
                ),
                timeout=30,
            )
            badge = [
                event
                for event in recorder.events
                if event.get("type") == "session.subagents" and event.get("session") == sid
            ]
            step.check(
                "session.subagents fired on the parent stream",
                badge,
                f"seen: {sorted({str(e.get('type')) for e in recorder.events})}"
                f" close={recorder.error}",
            )
            seqs = [
                event.get("seq") for event in recorder.events if isinstance(event.get("seq"), int)
            ]
            step.check("event seq never goes backwards", seqs == sorted(seqs), seqs[:12])
            snapshot = http_json(f"{api}/api/sessions/{sid}/snapshot", token=token)[1]
            step.note(f"parent last_seq={snapshot.get('last_seq')}")

        with Step(8, total, "the service log is clean and it stops", verbose) as step:
            if recorder is not None:
                with contextlib.suppress(Exception):
                    await recorder.__aexit__(None, None, None)
            tail = drain(service, lines=40)
            service = None
            step.check("no traceback in the service log", "Traceback" not in tail, tail[-600:])
            step.check("no 500s logged", " 500 " not in tail, tail[-600:])

        print("\nall steps PASS — `task` fans out through the real HTTP API")
        return 0
    finally:
        if dump_events is not None and raw_sink:
            dump_events.write_text("\n".join(raw_sink) + "\n", encoding="utf-8")
            print(f"raw ws frames -> {dump_events}", file=sys.stderr)
        if recorder is not None:
            with contextlib.suppress(Exception):
                await recorder.__aexit__(None, None, None)
        model.stop()
        if service is not None:
            drain(service, lines=20)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verbose", "-v", action="store_true")
    parser.add_argument(
        "--dump-events",
        type=Path,
        metavar="PATH",
        help="write every raw /ws frame as JSONL (debugging dropped events)",
    )
    args = parser.parse_args()
    try:
        return asyncio.run(run(args.verbose, args.dump_events))
    except AssertionError as exc:
        print(f"\nFAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
