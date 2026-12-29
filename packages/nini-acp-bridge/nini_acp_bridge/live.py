"""Live mirror of opencode's own event stream (user decision 2026-12-09).

ACP is point-to-point: `session/update` only reaches the client that called
`session/prompt`, so a turn driven by opencode's TUI/CLI never reaches Nini's
bridge. opencode also runs a local HTTP service (`opencode serve --service`)
that publishes a **complete** live feed at `GET /api/event` (SSE):

    session.status            running / idle
    session.execution.*       started / succeeded / failed / interrupted
    session.text.delta        body chunks
    session.reasoning.delta   reasoning chunks
    session.tool.*            tool calls and results
    permission.asked          approvals
    permission.replied        approvals settled outside Nini (TUI/desktop)

Discovery: opencode writes `$XDG_STATE_HOME/opencode/service.json`
(`{url, pid, password, ...}` by default `~/.local/state/opencode/service.json`).
Auth is HTTP Basic `opencode:<password>` (the same scheme its own client uses).

This module only **reads** that stream. It never starts or stops the service.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import sqlite3
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
from nini_protocol import trust_env_for_url

DEFAULT_BACKOFF: tuple[float, ...] = (0.5, 1.0, 2.0, 4.0, 8.0, 15.0)
CONNECT_TIMEOUT = 10.0


@dataclass(frozen=True, slots=True)
class Service:
    """One running opencode HTTP service."""

    url: str
    password: str
    pid: int = 0


def state_dir(environ: Mapping[str, str] | None = None) -> Path:
    env = os.environ if environ is None else environ
    raw = (env.get("XDG_STATE_HOME") or "").strip()
    base = Path(raw).expanduser() if raw else Path.home() / ".local" / "state"
    return base / "opencode"


def data_dir(environ: Mapping[str, str] | None = None) -> Path:
    env = os.environ if environ is None else environ
    raw = (env.get("XDG_DATA_HOME") or "").strip()
    base = Path(raw).expanduser() if raw else Path.home() / ".local" / "share"
    return base / "opencode"


def db_path(environ: Mapping[str, str] | None = None) -> Path:
    return data_dir(environ) / "opencode.db"


def sessions_with_messages(
    session_ids: list[str] | tuple[str, ...],
    *,
    path: Path | None = None,
) -> set[str] | None:
    """Which of *session_ids* have at least one `session_message` row.

    `None` when the sqlite store cannot be read (an unknown answer must not hide
    every session); an empty set means every candidate is genuinely empty.
    """

    ids = [value for value in session_ids if isinstance(value, str) and value]
    if not ids:
        return set()
    target = path or db_path()
    try:
        connection = sqlite3.connect(f"file:{target}?mode=ro", uri=True, timeout=1.0)
    except sqlite3.Error:
        return None
    try:
        placeholders = ",".join("?" for _ in ids)
        rows = connection.execute(
            f"select distinct session_id from session_message where session_id in ({placeholders})",
            ids,
        ).fetchall()
    except sqlite3.Error:
        return None
    finally:
        connection.close()
    return {str(row[0]) for row in rows}


def latest_user_message(
    session_id: str,
    *,
    path: Path | None = None,
) -> tuple[str, str] | None:
    """The newest `type='user'` message of *session_id*, from opencode's sqlite.

    opencode's `/api/event` stream carries assistant deltas and tool/status
    frames but **not** the user's prompt (its own TUI already has it). The row is
    persisted before the turn starts, so a targeted read at turn start is what
    makes the user's input appear in Nini's transcript.
    """

    if not session_id:
        return None
    target = path or db_path()
    try:
        connection = sqlite3.connect(f"file:{target}?mode=ro", uri=True, timeout=1.0)
    except sqlite3.Error:
        return None
    try:
        row = connection.execute(
            "select id, data from session_message "
            "where session_id = ? and type = 'user' order by seq desc limit 1",
            (session_id,),
        ).fetchone()
    except sqlite3.Error:
        return None
    finally:
        connection.close()
    if not row:
        return None
    try:
        data = json.loads(row[1])
    except (TypeError, ValueError):
        return None
    text = data.get("text") if isinstance(data, Mapping) else None
    if not isinstance(text, str) or not text.strip():
        return None
    return str(row[0]), text


def discover(
    environ: Mapping[str, str] | None = None,
    state: Path | None = None,
) -> Service | None:
    """Read the newest `service.json`; `None` when nothing usable is registered."""

    path = (state or state_dir(environ)) / "service.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, Mapping):
        return None
    url = raw.get("url")
    password = raw.get("password")
    if not isinstance(url, str) or not url.startswith(("http://", "https://")):
        return None
    if not isinstance(password, str) or not password:
        return None
    pid = raw.get("pid")
    return Service(
        url=url.rstrip("/"),
        password=password,
        pid=int(pid) if isinstance(pid, (int, float)) else 0,
    )


def basic_auth(password: str) -> str:
    token = base64.b64encode(f"opencode:{password}".encode()).decode("ascii")
    return f"Basic {token}"


class EventStream:
    """One reconnecting subscription to `GET {url}/api/event`."""

    def __init__(
        self,
        service: Service,
        *,
        backoff: tuple[float, ...] = DEFAULT_BACKOFF,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.service = service
        self.backoff = tuple(backoff) or (1.0,)
        self._client = client

    async def events(self) -> AsyncIterator[dict[str, Any]]:
        attempt = 0
        while True:
            try:
                async for event in self._once():
                    attempt = 0
                    yield event
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - any failure means "redial"
                delay = self.backoff[min(attempt, len(self.backoff) - 1)]
                attempt += 1
                await asyncio.sleep(delay)

    async def _once(self) -> AsyncIterator[dict[str, Any]]:
        headers = {
            "accept": "text/event-stream",
            "authorization": basic_auth(self.service.password),
        }
        timeout = httpx.Timeout(CONNECT_TIMEOUT, read=None)
        client = self._client
        if client is None:
            async with httpx.AsyncClient(
                timeout=timeout,
                # opencode serve listens on loopback; never proxy it.
                trust_env=trust_env_for_url(self.service.url),
            ) as owned:
                async with owned.stream(
                    "GET", f"{self.service.url}/api/event", headers=headers
                ) as response:
                    async for event in _events(response):
                        yield event
            return
        async with client.stream(
            "GET", f"{self.service.url}/api/event", headers=headers
        ) as response:
            async for event in _events(response):
                yield event


async def _events(response: httpx.Response) -> AsyncIterator[dict[str, Any]]:
    """Decode SSE frames into their `data:` JSON objects (comments ignored)."""

    if response.status_code != 200:
        body = (await response.aread())[:200]
        raise RuntimeError(f"opencode event stream HTTP {response.status_code}: {body!r}")
    data: list[str] = []
    async for line in response.aiter_lines():
        if not line:
            if data:
                payload = "\n".join(data)
                data.clear()
                try:
                    event = json.loads(payload)
                except ValueError:
                    continue
                if isinstance(event, dict):
                    yield event
            continue
        if line.startswith(":"):  # heartbeat
            continue
        if line.startswith("data:"):
            data.append(line[5:].lstrip())
    if data:
        try:
            event = json.loads("\n".join(data))
        except ValueError:
            return
        if isinstance(event, dict):
            yield event


__all__ = [
    "DEFAULT_BACKOFF",
    "EventStream",
    "Service",
    "basic_auth",
    "data_dir",
    "db_path",
    "discover",
    "latest_user_message",
    "sessions_with_messages",
    "state_dir",
]
