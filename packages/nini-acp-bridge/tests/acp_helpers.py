"""Shared test doubles: a fake ACP command and a transport-free bridge harness."""

from __future__ import annotations

import asyncio
import json
import sys
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from nini_acp_bridge.bridge import AcpBridge
from nini_adapter.protocol import encode, request

FAKE_AGENT = Path(__file__).with_name("fake_agent.py")


def fake_command(
    log: Path,
    *,
    mode: str = "normal",
    no_list: bool = False,
    own_sessions: int = 0,
    own_cwd: str | None = None,
    child_sessions: int = 0,
    foreign_sessions: int = 0,
    no_cwd: int = 0,
    history: int = 0,
    no_load: bool = False,
    load_any: bool = False,
    load_frames: int = 0,
    no_model_config: bool = False,
    fail_new: bool = False,
    die_once: Path | None = None,
    advertise_auth: str | None = None,
    require_auth: bool = False,
    auth_url: bool = False,
    auth_block: bool = False,
    auth_delay: float = 0.0,
    auth_fail: bool = False,
    reject_prompts: int = 0,
    prompt_delay: float = 0.0,
    progress_interval: float = 0.0,
    silent_methods: str | None = None,
    record_calls: Path | None = None,
) -> list[str]:
    command = [sys.executable, str(FAKE_AGENT), "--mode", mode, "--log", str(log)]
    if no_list:
        command.append("--no-list")
    if own_sessions:
        command.extend(["--own-sessions", str(own_sessions)])
    if own_cwd:
        command.extend(["--own-cwd", own_cwd])
    if child_sessions:
        command.extend(["--child-sessions", str(child_sessions)])
    if foreign_sessions:
        command.extend(["--foreign-sessions", str(foreign_sessions)])
    if no_cwd:
        command.extend(["--no-cwd", str(no_cwd)])
    if history:
        command.extend(["--history", str(history)])
    if no_load:
        command.append("--no-load")
    if load_any:
        command.append("--load-any")
    if load_frames:
        command.extend(["--load-frames", str(load_frames)])
    if no_model_config:
        command.append("--no-model-config")
    if fail_new:
        command.append("--fail-new")
    if die_once is not None:
        command.extend(["--die-once", str(die_once)])
    if advertise_auth:
        command.extend(["--advertise-auth", advertise_auth])
    if require_auth:
        command.append("--require-auth")
    if auth_url:
        command.append("--auth-url")
    if auth_block:
        command.append("--auth-block")
    if auth_delay:
        command.extend(["--auth-delay", str(auth_delay)])
    if auth_fail:
        command.append("--auth-fail")
    if reject_prompts:
        command.extend(["--reject-prompts", str(reject_prompts)])
    if prompt_delay:
        command.extend(["--prompt-delay", str(prompt_delay)])
    if progress_interval:
        command.extend(["--progress-interval", str(progress_interval)])
    if silent_methods:
        command.extend(["--silent-methods", silent_methods])
    if record_calls is not None:
        command.extend(["--record-calls", str(record_calls)])
    return command


#: Marker ``cwd`` for a canned row: resolved to the bridge's own workspace, so a
#: test can say "this row is in the workspace" without knowing ``tmp_path``.
IN_WORKSPACE = "<bridge-workspace>"


@asynccontextmanager
async def bridge_with_rows(
    tmp_path: Path,
    rows: Sequence[Mapping[str, Any]],
    *,
    list_remote: bool = False,
) -> AsyncIterator[tuple[AcpBridge, Harness]]:
    """An ``AcpBridge`` whose ``session/list`` is *rows* — no agent process."""
    # `IN_WORKSPACE` becomes this bridge's own workspace, so a test can say
    # "this row is inside the workspace" without knowing ``tmp_path``.
    resolved = [
        {**row, "cwd": str(tmp_path) if row.get("cwd") == IN_WORKSPACE else row.get("cwd")}
        for row in rows
    ]

    async def _ensure_agent() -> None:  # nothing to hand-shake
        return None

    async def _acp_session_rows() -> list[Mapping[str, Any]]:
        return [dict(row) for row in resolved]

    bridge = AcpBridge(
        command=[sys.executable, "-c", "pass"],
        state_dir=tmp_path / "state",
        cwd=str(tmp_path),
        list_remote=list_remote,
    )
    bridge._ensure_agent = _ensure_agent  # type: ignore[method-assign]
    bridge._acp_session_rows = _acp_session_rows  # type: ignore[method-assign]
    bridge.capabilities = {
        **bridge.capabilities,
        "sessions.remote": True,
        "sessions.adopt": True,
    }
    harness = Harness(bridge)
    try:
        yield bridge, harness
    finally:
        await bridge.on_shutdown()


def history_row(
    session_id: str,
    *,
    updated_at: str,
    cwd: str | None = IN_WORKSPACE,
    **extra: Any,
) -> dict[str, Any]:
    """One ACP ``session/list`` row, in the shape ``opencode acp`` returns."""
    row: dict[str, Any] = {
        "sessionId": session_id,
        "title": session_id,
        "cwd": cwd,
        "updatedAt": updated_at,
    }
    row.update(extra)
    return row


def item_ids(items: Sequence[Mapping[str, Any]]) -> list[str]:
    return [str(item["id"]) for item in items]


def read_calls(path: Path) -> list[str]:
    """The ``--record-calls`` file: one received method name per line, in order."""
    if not path.exists():
        return []
    return [line.strip() for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def read_log(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    rows: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            rows.append(json.loads(line))
    return rows


class Harness:
    """Drive a bridge without a transport: NDJSON in, frames out."""

    def __init__(self, bridge: AcpBridge) -> None:
        self.bridge = bridge
        self.sent: list[dict[str, Any]] = []
        bridge._attach(self._send)

    async def _send(self, text: str) -> None:
        self.sent.append(json.loads(text))

    async def call(
        self, method: str, params: dict[str, Any] | None = None, id_: int = 1
    ) -> dict[str, Any]:
        start = len(self.sent)
        await self.bridge._on_line(encode(request(id_, method, params or {})))
        return next(frame for frame in self.sent[start:] if frame.get("id") == id_)

    async def result(self, method: str, params: dict[str, Any] | None = None) -> Any:
        frame = await self.call(method, params)
        assert "error" not in frame, frame
        return frame["result"]

    async def error(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        frame = await self.call(method, params)
        assert "error" in frame, frame
        return frame["error"]

    def events(self, start: int = 0) -> list[dict[str, Any]]:
        return [frame["params"] for frame in self.sent[start:] if frame.get("method") == "event"]

    def event_types(self, start: int = 0) -> list[str]:
        return [event["type"] for event in self.events(start)]

    async def wait_events(
        self,
        predicate: Callable[[list[dict[str, Any]]], bool],
        *,
        start: int = 0,
        timeout: float = 5.0,
    ) -> list[dict[str, Any]]:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while True:
            events = self.events(start)
            if predicate(events):
                return events
            if loop.time() > deadline:
                raise AssertionError(
                    f"timed out waiting for events; got {[event['type'] for event in events]}"
                )
            await asyncio.sleep(0.01)

    async def wait_type(
        self, type_: str, *, start: int = 0, timeout: float = 5.0
    ) -> list[dict[str, Any]]:
        return await self.wait_events(
            lambda events: any(event["type"] == type_ for event in events),
            start=start,
            timeout=timeout,
        )

    def find(self, type_: str, start: int = 0) -> dict[str, Any] | None:
        for event in self.events(start):
            if event["type"] == type_:
                return event
        return None


@asynccontextmanager
async def running_bridge(
    tmp_path: Path,
    command: list[str],
    **kwargs: Any,
) -> AsyncIterator[tuple[AcpBridge, Harness]]:
    kwargs.setdefault("request_timeout", 3.0)
    kwargs.setdefault("permission_timeout", 1.0)
    kwargs.setdefault("abort_timeout", 3.0)
    kwargs.setdefault("backoff", (0.01, 0.02, 0.05))
    kwargs.setdefault("restart_window", 60.0)
    bridge = AcpBridge(
        command=command,
        state_dir=tmp_path / "state",
        **kwargs,
    )
    harness = Harness(bridge)
    try:
        yield bridge, harness
    finally:
        await bridge.on_shutdown()


__all__ = [
    "FAKE_AGENT",
    "IN_WORKSPACE",
    "Harness",
    "bridge_with_rows",
    "fake_command",
    "history_row",
    "item_ids",
    "read_calls",
    "read_log",
    "running_bridge",
]
