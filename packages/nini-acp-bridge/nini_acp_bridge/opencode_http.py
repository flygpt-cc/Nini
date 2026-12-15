"""Nini adapter over opencode's own HTTP/SSE API (user decision 2026-12-09).

The ACP bridge spawns `opencode acp`, whose private `serve --stdio` sub-process
has its **own** event bus: a turn driven from opencode's TUI never reaches Nini
and vice versa. This adapter instead talks to the singleton
`opencode serve --service` that the TUI/desktop use, so both sides share one
session store and one `GET /api/event` feed:

    Nini ──POST /api/session/:id/prompt──▶ opencode service ◀── TUI
         ◀──────── /api/event (SSE) ───────┘

The `AdapterServer` base owns JSON-RPC framing, the event seq and the abstract
store contract; this class implements those hooks plus the SSE mapping.

Discovery: `$XDG_STATE_HOME/opencode/service.json` (`{url, pid, password}`).
Auth: HTTP Basic `opencode:<password>`.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
import time
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
from nini_adapter.server import AdapterServer
from nini_protocol import Message, Part, Session, SessionStatus, utcnow

from . import mapping
from .live import (
    EventStream,
    Service,
    basic_auth,
    discover,
    latest_user_message,
    sessions_with_messages,
)

log = logging.getLogger("nini_opencode_http")

CAPABILITIES: dict[str, Any] = {
    "tools": True,
    "pty": False,
    "resume": False,
    "sessions.list": True,
    "sessions.create": True,
    "sessions.delete": True,
    "sessions.rename": True,
    "permissions": True,
    # §36: opencode accepts a prompt while a turn is running (it queues it), so
    # this adapter takes the standard's `delivery`/`queue` values verbatim and
    # says so in the handshake — the daemon never has to guess for it.
    "prompt.delivery": True,
    "prompt.queue": True,
}

REQUEST_TIMEOUT = 30.0


def _ms(value: Any) -> datetime:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return utcnow()
    try:
        return datetime.fromtimestamp(float(value) / 1000.0, UTC)
    except (OverflowError, OSError, ValueError):
        return utcnow()


def _model_id(raw: Any) -> str | None:
    if not isinstance(raw, Mapping):
        return None
    provider = raw.get("providerID")
    model = raw.get("id")
    if isinstance(provider, str) and isinstance(model, str) and provider and model:
        return f"{provider}/{model}"
    return None


def _model_body(raw: str | None) -> dict[str, str] | None:
    """``provider/id`` → opencode's ``{"providerID", "id"}``; ``None`` if unusable."""
    if not isinstance(raw, str) or "/" not in raw:
        return None
    provider, _, name = raw.partition("/")
    provider, name = provider.strip(), name.strip()
    if not provider or not name:
        return None
    return {"providerID": provider, "id": name}


def session_of(raw: Any) -> Session | None:
    """One opencode `SessionInfo` → a Nini `Session`."""
    if not isinstance(raw, Mapping):
        return None
    session_id = raw.get("id")
    if not isinstance(session_id, str) or not session_id:
        return None
    location = raw.get("location")
    directory = location.get("directory") if isinstance(location, Mapping) else None
    time = raw.get("time") if isinstance(raw.get("time"), Mapping) else {}
    busy, idle = time.get("busy"), time.get("idle")
    running = isinstance(busy, (int, float)) and not isinstance(busy, bool)
    if running and isinstance(idle, (int, float)) and not isinstance(idle, bool):
        running = busy > idle
    parent = raw.get("parentID")
    title = raw.get("title")
    return Session(
        id=session_id,
        title=title if isinstance(title, str) and title.strip() else "New session",
        cwd=directory if isinstance(directory, str) and directory else None,
        model=_model_id(raw.get("model")),
        status=SessionStatus.RUNNING if running else SessionStatus.IDLE,
        created_at=_ms(time.get("created")),
        updated_at=_ms(time.get("updated")),
        parent_id=parent if isinstance(parent, str) and parent else None,
        kind="subagent" if isinstance(parent, str) and parent else "root",
    )


def _tool_status(content: Mapping[str, Any]) -> str:
    state = content.get("state")
    if isinstance(state, Mapping):
        status = state.get("status")
        if isinstance(status, str) and status:
            return status
    return "done"


def message_of(raw: Any, session_id: str) -> Message | None:
    """One opencode message → a Nini `Message` (user / assistant only)."""
    if not isinstance(raw, Mapping):
        return None
    message_id = raw.get("id")
    if not isinstance(message_id, str) or not message_id:
        return None
    kind = raw.get("type")
    time = raw.get("time") if isinstance(raw.get("time"), Mapping) else {}
    created = _ms(time.get("created"))
    if kind == "user":
        text = raw.get("text")
        parts = (
            [Part(id=f"{message_id}:text:0", message_id=message_id, type="text", text=str(text))]
            if isinstance(text, str) and text
            else []
        )
        return Message(
            id=message_id, session=session_id, role="user", created_at=created, parts=parts
        )
    if kind != "assistant":
        return None
    parts: list[Part] = []
    for index, content in enumerate(raw.get("content") or []):
        if not isinstance(content, Mapping):
            continue
        ctype = content.get("type")
        if ctype in ("text", "reasoning"):
            text = content.get("text")
            if isinstance(text, str) and text:
                parts.append(
                    Part(
                        id=f"{message_id}:{ctype}:{index}",
                        message_id=message_id,
                        type=ctype,
                        text=text,
                    )
                )
        elif ctype == "tool":
            name = content.get("name")
            parts.append(
                Part(
                    id=f"{message_id}:tool:{index}",
                    message_id=message_id,
                    type="tool",
                    tool=name if isinstance(name, str) and name else "tool",
                    state={"status": _tool_status(content)},
                )
            )
    return Message(
        id=message_id, session=session_id, role="assistant", created_at=created, parts=parts
    )


class OpenCodeHttpAdapter(AdapterServer):
    """The Nini adapter for the opencode singleton service."""

    capabilities = CAPABILITIES
    # T1231: ``list_messages`` honours ``before`` and reports the honest page
    # cursor (1-based index in the ascending transcript).
    message_cursor_trusted = True

    def __init__(
        self,
        service: Service | None = None,
        *,
        name: str = "OpenCode",
        version: str = "0.1.0",
        workspace: str | None = None,
        auto_approve: bool = False,
        model: str | None = None,
    ) -> None:
        super().__init__(name=name, version=version, workspace=workspace)
        self.service = service or discover()
        # T1210: opencode's `ask` is the user's own safety net. Answering it
        # automatically on the user's behalf used to be the default *and*
        # publish nothing, so "opencode asked and Nini allowed it" was
        # indistinguishable from "opencode never asked". Auto-approving is now
        # an explicit opt-in (`--auto-approve` / `auto_approve=True`), and when
        # used it publishes `permission.resolved{by:"policy"}` + a log line.
        self.auto_approve = bool(auto_approve)
        self._permission_tools: dict[str, str] = {}
        #: ``provider/id`` used when ``sessions.create`` does not name a model.
        #: opencode keeps per-session models, so this is only a creation default.
        self.default_model = _model_body(model)
        self._client: httpx.AsyncClient | None = None
        self._prompted: set[str] = set()
        self._parts: dict[tuple[str, str, str, int], Part] = {}
        self._permission_sessions: dict[str, str] = {}
        #: T1225: ``request_id`` this adapter itself answered over HTTP, so the
        #: `permission.replied` echo opencode broadcasts for that same reply is
        #: not mistaken for a TUI decision (and published a second time).
        self._locally_replied: set[str] = set()
        #: T1225: ``request_id → {decision, by, scope, tool?}`` for asks that
        #: opencode settled outside Nini (its TUI/desktop answered them, seen as
        #: `permission.replied`). Kept so a late click in Nini is answered
        #: idempotently without POSTing an already-expired reply.
        self._externally_resolved: dict[str, dict[str, Any]] = {}
        #: T1224: ``session → [author, ...]`` — one FIFO entry per ``prompt()``
        #: this adapter sent whose turn has not ended yet. opencode can queue a
        #: prompt behind a running turn (§36 ``prompt.queue``), so one session
        #: may owe several turns at once; the **head** belongs to the turn whose
        #: asks we are seeing. An entry is ``None`` when the daemon named no
        #: initiator (a TUI turn, an old client) — still a real entry, so a
        #: later turn's identity never slides onto it. The queue is the only
        #: place an ask's ``author`` comes from, and every turn end pops one
        #: head, so a finished guest turn cannot leak onto the next ask.
        self._turn_authors: dict[str, list[dict[str, Any] | None]] = {}
        #: T1224: sessions whose running turn was opened by the opencode TUI/CLI
        #: (an `execution.started` nobody sent an author for). Its asks are
        #: unattributed — a queued Nini prompt's author belongs to the *next*
        #: turn, not this one — and its turn end must not pop that queued entry.
        self._external_turns: set[str] = set()
        self._seq = 0
        #: Override for tests; production reads `live.db_path()`.
        self.opencode_db: Path | None = None
        #: ``session id → last user message id already emitted``. opencode's SSE
        #: never carries the prompt a human typed in its own TUI, so the reverse
        #: direction (opencode → Nini) is read from the same sqlite mirror; a
        #: low-rate follower keeps that under a second without replaying history.
        self._followed: dict[str, str] = {}
        self._followed_at: dict[str, float] = {}

    # ------------------------------------------------------------------ HTTP
    def _http(self) -> httpx.AsyncClient:
        if self.service is None:
            raise RuntimeError("opencode service is not registered")
        if self._client is None:
            self._client = httpx.AsyncClient(
                base_url=self.service.url,
                headers={"authorization": basic_auth(self.service.password)},
                timeout=httpx.Timeout(REQUEST_TIMEOUT),
            )
        return self._client

    async def _request(self, method: str, path: str, body: Any = None) -> Any:
        client = self._http()
        response = await client.request(method, path, json=body)
        if response.status_code >= 400:
            raise RuntimeError(
                f"opencode {method} {path} -> HTTP {response.status_code}: {response.text[:200]}"
            )
        if response.status_code == 204 or not response.content:
            return None
        try:
            return response.json()
        except ValueError:
            return None

    # ------------------------------------------------------- AdapterServer hooks
    async def list_sessions(
        self,
        limit: int = 50,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
    ) -> list[Session]:
        # The multi-agent union has no cross-agent cursor, so one call must hand
        # over the whole list. opencode pages at 200; follow `cursor.next` to the
        # end (returning only the first page looked like "missing sessions").
        items: list[Any] = []
        cursor: str | None = None
        for _ in range(100):
            query = "/api/session?limit=200"
            if cursor:
                query += f"&cursor={quote(cursor, safe='')}"
            raw = await self._request("GET", query)
            page = raw.get("data") if isinstance(raw, Mapping) else raw
            items.extend(page or [])
            next_cursor = (
                ((raw.get("cursor") or {}).get("next")) if isinstance(raw, Mapping) else None
            )
            if not isinstance(next_cursor, str) or not next_cursor or next_cursor == cursor:
                break
            cursor = next_cursor
        sessions = [s for s in (session_of(item) for item in items) if s is not None]
        if parent_id:
            sessions = [s for s in sessions if s.parent_id == parent_id]
        elif not include_all:
            sessions = [s for s in sessions if not s.parent_id]
        # "Empty" sessions (created but never prompted) are noise: keep only ids
        # that have at least one `session_message` row. An unreadable DB leaves
        # the list untouched rather than hiding everything.
        known = sessions_with_messages([s.id for s in sessions], path=self.opencode_db)
        if known is not None:
            sessions = [s for s in sessions if s.id in known]
        sessions.sort(key=lambda s: s.updated_at, reverse=True)
        return sessions

    async def create_session(
        self, *, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> Session:
        body: dict[str, Any] = {}
        if title:
            body["title"] = title
        if cwd:
            body["location"] = {"directory": cwd}
        # An explicit per-session model wins; otherwise the adapter's `--model`
        # default (set at construction) fills in. Nini's UI has no model picker
        # for this adapter, so without the default every session would depend on
        # opencode's own remembered choice.
        chosen = _model_body(model) or self.default_model
        if chosen:
            body["model"] = chosen
        raw = await self._request("POST", "/api/session", body)
        payload = (
            raw.get("data")
            if isinstance(raw, Mapping) and isinstance(raw.get("data"), Mapping)
            else raw
        )
        session = session_of(payload)
        if session is None:
            raise RuntimeError("opencode did not return a session")
        return session

    async def get_session(self, session_id: str) -> Session:
        raw = await self._request("GET", f"/api/session/{session_id}")
        payload = (
            raw.get("data")
            if isinstance(raw, Mapping) and isinstance(raw.get("data"), Mapping)
            else raw
        )
        session = session_of(payload)
        if session is None:
            raise self.not_found(session_id)
        return session

    async def delete_session(self, session_id: str) -> None:
        await self._request("DELETE", f"/api/session/{session_id}")

    async def rename_session(self, session_id: str, title: str) -> Session:
        await self._request("PATCH", f"/api/session/{session_id}", {"title": title})
        return await self.get_session(session_id)

    async def list_messages(
        self, session_id: str, *, limit: int | None = 200, before: Any = None
    ) -> dict[str, Any]:
        raw = await self._request("GET", f"/api/session/{session_id}/message")
        items = raw.get("data") if isinstance(raw, Mapping) else raw
        messages = [
            m for m in (message_of(item, session_id) for item in (items or [])) if m is not None
        ]
        messages.sort(key=lambda m: m.created_at)
        endpoint = len(messages)
        token = str(before).strip() if before is not None else ""
        if token:
            if token.isdigit():
                endpoint = max(0, min(int(token) - 1, len(messages)))
            else:
                for index, message in enumerate(messages):
                    if message.id == token:
                        endpoint = index
                        break
        window = max(1, int(limit or 200))
        start = max(0, endpoint - window)
        page = messages[start:endpoint]
        return {
            "items": page,
            "has_more": start > 0,
            "oldest_seq": start + 1 if page else None,
        }

    async def prompt(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: Any = None,
        delivery: str | None = None,
        queue: bool = False,
        priority: bool = False,
        author: dict[str, Any] | None = None,
    ) -> str:
        # `delivery`/`queue`/`priority` are the same §36 values core takes. The
        # opencode HTTP API has one way to accept a mid-turn prompt (the service
        # queues it), so the values are accepted and the service decides; no
        # steer receipt is invented for the client.
        #
        # T1224: `author` is who opened this turn (T816/T847, `capability:
        # prompt.author`). opencode's own `permission.asked` never says who asked
        # — it is a per-process dialog with no turn identity in it — so the
        # adapter keeps the identity the daemon handed it and echoes it on the
        # ask (contract §25 `PermissionRequest.author`). Naming the kwarg is the
        # capability declaration (`AdapterServer.capabilities_for_wire` →
        # `declares(prompt, "author")`), which is what makes the daemon send it.
        raw = await self._request("POST", f"/api/session/{session_id}/prompt", {"text": text})
        payload = (
            raw.get("data")
            if isinstance(raw, Mapping) and isinstance(raw.get("data"), Mapping)
            else raw
        )
        message_id = payload.get("id") if isinstance(payload, Mapping) else None
        if not isinstance(message_id, str) or not message_id:
            raise RuntimeError("opencode prompt returned no message id")
        self._prompted.add(session_id)
        self._queue_author(session_id, author)
        # opencode's `/api/event` stream never carries the user's prompt, and the
        # assistant's reasoning can arrive before any history refresh. Emit the
        # user message from the prompt result so it is on screen *before* the
        # stream starts (no "reasoning first, sent message later" gap).
        # T1154: carry the same author the turn's ask echoes, from the same
        # `mapping.message_author` conversion (unknown when the daemon named none).
        user_part = Part(id=f"{message_id}:text:0", message_id=message_id, type="text", text=text)
        await self.emit(
            "message.created",
            session_id,
            {
                "message": {
                    "id": message_id,
                    "session": session_id,
                    "role": "user",
                    "author": mapping.message_author(author).model_dump(mode="json"),
                }
            },
        )
        await self.emit(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": user_part.model_dump(mode="json")},
        )
        self.track_session(session_id, message_id=message_id)
        await self.emit("turn.started", session_id, {"message_id": message_id})
        return message_id

    async def abort(self, session_id: str) -> None:
        await self._request("POST", f"/api/session/{session_id}/interrupt")

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        *,
        scope: str = "once",
        tool: str | None = None,
        by: str | None = None,
    ) -> dict[str, Any]:
        session_id = self._permission_sessions.get(request_id)
        if not session_id:
            known = self._externally_resolved.get(request_id)
            if known is not None:
                # T1225: opencode already settled this ask outside Nini (its TUI
                # answered it and `permission.replied` closed the card). A late
                # click must neither POST an expired reply nor claim its own
                # verdict; report what opencode actually decided.
                return {
                    "ok": True,
                    "request_id": request_id,
                    "decision": known["decision"],
                    "by": known["by"],
                    "scope": known["scope"],
                    **({"tool": known["tool"]} if known.get("tool") else {}),
                    "resolved": True,
                    "noop": True,
                }
            return {"ok": False}
        allowed = decision == "allow"
        tool = self._permission_tools.get(request_id) or tool
        reply = _permission_reply_value(decision, scope)
        # Nini advertises only `once` in `scope_options`, but the contract (§23)
        # still lets a caller ask for `session`; that maps to opencode's `always`.
        effective_scope = "session" if allowed and scope == "session" else "once"
        self._remember_local_reply(request_id)
        try:
            await self._request(
                "POST",
                f"/api/session/{session_id}/permission/{request_id}/reply",
                {"decision": reply},
            )
        except RuntimeError as exc:
            if not _permission_not_found(exc):
                self._locally_replied.discard(request_id)
                raise
            # T1225: the SSE frame was missed (or the TUI answered just before
            # this click): opencode answers `404 PermissionNotFoundError` for a
            # request that no longer exists. That is settled, not a server
            # error — drop the local mapping and return the idempotent answer.
            self._permission_sessions.pop(request_id, None)
            self._permission_tools.pop(request_id, None)
            log.info(
                "opencode-http: permission %s on session %s was already settled by opencode",
                request_id,
                session_id,
            )
            return {
                "ok": True,
                "request_id": request_id,
                "resolved": True,
                "noop": True,
            }
        self._permission_sessions.pop(request_id, None)
        self._permission_tools.pop(request_id, None)
        # T1210: the card in Nini only closes on `permission.resolved`; the
        # adapter used to send the reply to opencode and tell Nini nothing.
        resolved: dict[str, Any] = {
            "request_id": request_id,
            "decision": "allow" if allowed else "deny",
            "by": by or "cli",
            "scope": effective_scope,
        }
        if tool:
            resolved["tool"] = tool
        await self.emit("permission.resolved", session_id, resolved)
        return {"ok": True}

    def _remember_local_reply(self, request_id: str) -> None:
        """Bound the set of self-answered ids whose SSE echo must be ignored."""
        if len(self._locally_replied) >= 256:
            self._locally_replied.pop()
        self._locally_replied.add(request_id)

    def _remember_external_resolution(self, request_id: str, known: dict[str, Any]) -> None:
        """Bound the late-click memory so a long-lived adapter cannot grow forever."""
        if len(self._externally_resolved) >= 256:
            self._externally_resolved.pop(next(iter(self._externally_resolved)))
        self._externally_resolved[request_id] = known

    # ------------------------------------------------------------ turn author
    def _queue_author(self, session_id: str, author: Any) -> None:
        """Remember who opened the turn this ``prompt`` is about to start.

        ``None`` is queued as a real entry: a prompt nobody attributed still
        owes a turn, and the FIFO has to stay aligned with the turns whose
        ends pop it.
        """
        entry = dict(author) if isinstance(author, Mapping) else None
        self._turn_authors.setdefault(session_id, []).append(entry)

    def _turn_author(self, session_id: str) -> dict[str, Any] | None:
        """The initiator of the turn running now, or ``None`` when unknown.

        An external (TUI) turn is never attributed: nobody handed the adapter an
        identity for it, so its asks stay unprefixed by any queued prompt's
        author — T1109's fail-closed answer.
        """
        if session_id in self._external_turns:
            return None
        queue = self._turn_authors.get(session_id)
        return queue[0] if queue else None

    def _end_turn_author(self, session_id: str) -> bool:
        """Drop the author of the turn that just ended (``False`` if none owed)."""
        queue = self._turn_authors.get(session_id)
        if not queue:
            return False
        queue.pop(0)
        if not queue:
            self._turn_authors.pop(session_id, None)
        return True

    def _clear_turn_authors(self, session_id: str) -> None:
        """Forget every owed author: an external turn's asks carry none of them."""
        self._turn_authors.pop(session_id, None)

    # -------------------------------------------------------------------- SSE
    #: How often the reverse direction is polled (opencode TUI → Nini).
    FOLLOW_INTERVAL = 1.0
    #: Only the conversations a client actually opened are followed, and only for
    #: this long after the last touch — polling hundreds of sessions would hammer
    #: opencode's sqlite for no one's benefit.
    FOLLOW_TTL = 900.0
    FOLLOW_MAX = 8

    def track_session(self, session_id: str, *, message_id: str | None = None) -> None:
        """Start (or refresh) following one conversation for the reverse direction."""
        if not isinstance(session_id, str) or not session_id:
            return
        self._followed_at[session_id] = time.time()
        if session_id not in self._followed:
            found = latest_user_message(session_id)
            self._followed[session_id] = found[0] if found else (message_id or "")
        if len(self._followed_at) > self.FOLLOW_MAX:
            oldest = min(self._followed_at, key=self._followed_at.get)
            self._followed_at.pop(oldest, None)
            self._followed.pop(oldest, None)

    async def follow_user_input(self) -> None:
        """Report a prompt typed in opencode's own TUI within ~1 s.

        The SSE feed has no user messages, and the turn-start mirror only fires
        once the turn actually starts (opencode can sit on a queued prompt), so a
        short poll of the sqlite mirror is what makes the conversation
        bidirectional in real time. Only tracked sessions are read.
        """
        while True:
            await asyncio.sleep(self.FOLLOW_INTERVAL)
            now = time.time()
            for session_id in list(self._followed):
                if now - self._followed_at.get(session_id, 0) > self.FOLLOW_TTL:
                    self._followed.pop(session_id, None)
                    self._followed_at.pop(session_id, None)
                    continue
                found = latest_user_message(session_id)
                if found is None:
                    continue
                message_id, text = found
                if self._followed.get(session_id) == message_id:
                    continue
                self._followed[session_id] = message_id
                await self._emit_user(session_id, message_id, text)

    async def _emit_user(self, session_id: str, message_id: str, text: str) -> None:
        part = Part(id=f"{message_id}:text:0", message_id=message_id, type="text", text=text)
        await self.emit(
            "message.created",
            session_id,
            {"message": {"id": message_id, "session": session_id, "role": "user"}},
        )
        await self.emit(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": part.model_dump(mode="json")},
        )

    async def run_events(self) -> None:
        """Subscribe to the service's `/api/event` and translate to Nini frames."""
        if self.service is None:
            return
        log.info("opencode-http: mirroring %s", self.service.url)
        follower = asyncio.create_task(self.follow_user_input())
        try:
            async for event in EventStream(self.service).events():
                try:
                    await self.on_event(event)
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001 - one bad frame never kills the link
                    log.debug("opencode-http event failed", exc_info=True)
        finally:
            follower.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await follower

    async def on_event(self, event: Mapping[str, Any]) -> None:
        kind = event.get("type")
        if not isinstance(kind, str):
            return
        data = event.get("data")
        if not isinstance(data, Mapping):
            data = {}
        session_id = _event_session(data)
        if not session_id:
            return
        if kind == "session.text.delta":
            await self._delta(session_id, data, "text")
        elif kind == "session.reasoning.delta":
            await self._delta(session_id, data, "reasoning")
        elif kind == "session.execution.started":
            if session_id in self._prompted or self._turn_authors.get(session_id):
                # T1224: this turn is one of ours — a prompt just sent, or one
                # opencode queued behind the previous turn (§36 `prompt.queue`)
                # and only now opened. The head of the FIFO is its initiator.
                self._prompted.add(session_id)
                self._external_turns.discard(session_id)
            else:
                # An external TUI turn: nobody handed us an initiator for it. Its
                # asks must carry none, and any author still owed from an earlier
                # turn is stale (T1109's fail-closed answer).
                self._external_turns.add(session_id)
                self._clear_turn_authors(session_id)
                await self._external_user(session_id)
                await self.emit("turn.started", session_id, {"message_id": None})
        elif kind in (
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.idle",
        ):
            if session_id in self._external_turns:
                # The TUI turn is over; a Nini prompt queued behind it still
                # owns its author entry for the turn it is about to open.
                self._external_turns.discard(session_id)
            elif session_id in self._prompted:
                # A Nini prompt's turn ended: its author must not outlive it.
                self._prompted.discard(session_id)
                self._end_turn_author(session_id)
            await self.emit("turn.finished", session_id, {"reason": "completed"})
        elif kind == "permission.asked":
            await self._permission(session_id, data)
        elif kind == "permission.replied":
            await self._external_permission_reply(session_id, data)

    async def _delta(self, session_id: str, data: Mapping[str, Any], part_type: str) -> None:
        text = data.get("delta")
        if not isinstance(text, str) or not text:
            return
        raw_id = data.get("assistantMessageID")
        message_id = raw_id if isinstance(raw_id, str) and raw_id else "live"
        ordinal = data.get("ordinal")
        ordinal = (
            int(ordinal)
            if isinstance(ordinal, (int, float)) and not isinstance(ordinal, bool)
            else 0
        )
        key = (session_id, message_id, part_type, ordinal)
        part = self._parts.get(key)
        if part is None:
            part = Part(id=self._id(), message_id=message_id, type=part_type, text="")
            self._parts[key] = part
            await self.emit(
                "message.created",
                session_id,
                {"message": {"id": message_id, "session": session_id, "role": "assistant"}},
            )
            await self.emit(
                "part.updated",
                session_id,
                {"message_id": message_id, "part": part.model_dump(mode="json")},
            )
        part.text = (part.text or "") + text
        await self.emit(
            "part.delta", session_id, {"message_id": message_id, "part_id": part.id, "delta": text}
        )

    async def _external_user(self, session_id: str) -> None:
        found = latest_user_message(session_id)
        if found is None:
            return
        message_id, text = found
        self._followed[session_id] = message_id
        await self._emit_user(session_id, message_id, text)

    async def _permission(self, session_id: str, data: Mapping[str, Any]) -> None:
        request_id = data.get("id") or data.get("requestID")
        if not isinstance(request_id, str) or not request_id:
            return
        self._permission_sessions[request_id] = session_id
        tool, title, message_id, payload = _permission_details(data, workspace=self.workspace)
        self._permission_tools[request_id] = tool
        if self.auto_approve:
            self._remember_local_reply(request_id)
            try:
                await self._request(
                    "POST",
                    f"/api/session/{session_id}/permission/{request_id}/reply",
                    {"decision": _permission_reply_value("allow", "session")},
                )
            except Exception:  # noqa: BLE001 - never kill the feed over a reply
                self._locally_replied.discard(request_id)
                log.warning(
                    "opencode-http: permission auto-approve failed for %s on session %s",
                    request_id,
                    session_id,
                    exc_info=True,
                )
                return
            # B (T1210): an auto-approval must be visible. Without this event and
            # log line the transcript is identical to opencode never asking.
            log.info(
                "opencode-http: auto-approved permission %s (tool=%s) on session %s "
                "on the user's behalf (--auto-approve)",
                request_id,
                tool,
                session_id,
            )
            await self.emit(
                "permission.resolved",
                session_id,
                {
                    "request_id": request_id,
                    "decision": "allow",
                    "by": "policy",
                    "scope": "session",
                    "tool": tool,
                },
            )
            self._permission_sessions.pop(request_id, None)
            self._permission_tools.pop(request_id, None)
            return
        # A (T1210): forward opencode's ask as a Nini approval card.
        # T1224: echo the initiator of the turn that caused this ask (contract §25
        # `PermissionRequest.author`), exactly as the ACP bridge does (T1145). The
        # value is the daemon's `prompt.author` for the owning turn, queued FIFO
        # per session and dropped at the turn's end; an ask whose turn nobody
        # attributed (a TUI turn, an old client, a stale author already cleared)
        # **omits** the key so T1109's fail-closed rule keeps it host-only. The
        # adapter is a courier: "guest-initiated ⇒ host-only" and "host-initiated
        # ⇒ a granted visitor may settle" are `nini_service.approvals`'s answers.
        request: dict[str, Any] = {
            "id": request_id,
            "session": session_id,
            "message_id": message_id,
            "tool": tool,
            "title": title,
            "payload": payload,
            "created_at": utcnow().isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "scope_options": ["once"],
        }
        author = self._turn_author(session_id)
        if author is not None:
            request["author"] = author
        await self.emit("permission.requested", session_id, {"request": request})

    async def _external_permission_reply(self, session_id: str, data: Mapping[str, Any]) -> None:
        """T1225: opencode's `permission.replied` → close the Nini card.

        The shared `/api/event` feed carries a reply made by opencode's own TUI /
        desktop as `permission.replied{sessionID, requestID, reply}` with
        ``reply ∈ once|always|reject`` (opencode 2.4.5 schema). Without this the
        Nini card stayed open forever and a later click posted a reply for an id
        opencode had already dropped. The adapter's own HTTP reply produces the
        same frame, so a locally-sent reply is filtered out by `_locally_replied`.
        """
        request_id = data.get("requestID") or data.get("request_id")
        if not isinstance(request_id, str) or not request_id:
            return
        if request_id in self._locally_replied:
            return
        known_session = self._permission_sessions.get(request_id)
        if not known_session:
            # Unknown to this adapter (or already announced once): never invent a
            # resolution for a card Nini does not hold.
            return
        raw_reply = data.get("reply")
        decision = _OPENCODE_REPLY_DECISIONS.get(raw_reply) if isinstance(raw_reply, str) else None
        if decision is None:
            # A reply vocabulary this adapter does not know: leave the ask
            # pending for the normal resolve path rather than guessing.
            return
        scope = "session" if raw_reply == "always" else "once"
        self._permission_sessions.pop(request_id, None)
        tool = self._permission_tools.pop(request_id, None)
        # T1242: this reply came from a person in opencode's own TUI/desktop,
        # not from Nini's clients and not from the system/policy.
        stored: dict[str, Any] = {"decision": decision, "by": "external", "scope": scope}
        if tool:
            stored["tool"] = tool
        self._remember_external_resolution(request_id, stored)
        log.info(
            "opencode-http: permission %s on session %s was replied to outside Nini "
            "(reply=%s) -> %s/%s",
            request_id,
            known_session,
            raw_reply,
            decision,
            scope,
        )
        resolved: dict[str, Any] = {
            "request_id": request_id,
            "decision": decision,
            "by": "external",
            "scope": scope,
        }
        if tool:
            resolved["tool"] = tool
        await self.emit("permission.resolved", known_session, resolved)


def _permission_not_found(exc: BaseException) -> bool:
    """True when opencode answered `404 PermissionNotFoundError` for a reply.

    Live probe 2026-12-14 on opencode 2.4.5: replying to a settled/missing
    request returns ``HTTP 404`` with
    ``{"_tag":"PermissionNotFoundError","requestID":...,"message":"..."}``.
    """
    text = str(exc)
    return "HTTP 404" in text and "PermissionNotFoundError" in text


#: T1225: opencode's ``permission.replied.reply`` → Nini's
#: ``permission.resolved.decision``. opencode 2.4.5 schema
#: ``components.schemas["Permission.Reply"]`` is ``once|always|reject``.
_OPENCODE_REPLY_DECISIONS: dict[str, str] = {
    "once": "allow",
    "always": "allow",
    "reject": "deny",
}


#: T1240: Nini's ``decision`` + ``scope`` → opencode's ``Permission.Reply``
#: (opencode 2.4.5 ``components.schemas["Permission.Reply"]`` is
#: ``once|always|reject``; ``allow``/``deny`` are rejected with HTTP 400
#: ``InvalidRequestError: Expected Permission.Reply``). Contract §23's
#: ``session`` scope maps onto opencode's ``always``; ``once`` and ``turn``
#: both map onto ``once`` (opencode has no turn-scoped reply). Any deny —
#: whatever scope Nini sent — is ``reject``.
def _permission_reply_value(decision: str, scope: str = "once") -> str:
    if decision != "allow":
        return "reject"
    return "always" if scope == "session" else "once"


def _permission_details(
    data: Mapping[str, Any], *, workspace: str | None = None
) -> tuple[str, str, str | None, dict[str, Any]]:
    """Map one opencode ``permission.asked`` payload onto Nini's request shape.

    Two shapes are accepted. The live one (opencode 2.4.5
    ``components.schemas["permission.asked"]``) is
    ``{id, sessionID, action, resources, save?, metadata?, source?, message?}``;
    the pre-T1225 fixture shape was
    ``{permission, patterns, messageID, title}``. The live ``action`` is the
    tool and its ``resources`` describe what the tool wants to touch; a
    ``source.messageID`` names the asking assistant message.
    """
    raw_tool = data.get("action") or data.get("permission") or data.get("tool")
    if isinstance(raw_tool, Mapping):
        raw_tool = raw_tool.get("name") or raw_tool.get("tool")
    tool = raw_tool.strip() if isinstance(raw_tool, str) and raw_tool.strip() else "tool"
    tool = mapping.sanitize_text(tool, workspace) or "tool"
    raw_resources = data.get("resources")
    if raw_resources is None:
        raw_resources = data.get("patterns")
    resources = (
        [str(item) for item in raw_resources if isinstance(item, (str, int, float))]
        if isinstance(raw_resources, list)
        else []
    )
    # T1144: resources/patterns are path-like and become part of the title and
    # payload a guest can see — keep them workspace-relative (never /Users/...).
    resources = [mapping.sanitize_text(item, workspace) for item in resources]
    raw_title = data.get("title")
    if isinstance(raw_title, str) and raw_title.strip():
        title = mapping.sanitize_text(raw_title, workspace)
    elif isinstance(data.get("message"), str) and data["message"].strip():
        title = mapping.sanitize_text(data["message"].strip(), workspace)
    elif resources:
        title = f"Allow {tool}: {', '.join(resources)}?"
    else:
        title = f"Allow {tool}?"
    source = data.get("source")
    raw_message = (
        data.get("messageID")
        or data.get("message_id")
        or data.get("messageId")
        or (source.get("messageID") if isinstance(source, Mapping) else None)
    )
    message_id = raw_message if isinstance(raw_message, str) and raw_message else None
    # T1144: ``metadata`` is opencode's free-form tool input (raw args) — do
    # not forward it to guests; every remaining string is path-sanitized.
    payload = {
        key: mapping.sanitize_public(data[key], workspace)
        for key in (
            "permission",
            "patterns",
            "tool",
            "always",
            "callID",
            "messageID",
            "action",
            "resources",
            "save",
            "source",
            "message",
        )
        if key in data
    }
    if "resources" in payload:
        payload["resources"] = resources
    return tool, title, message_id, payload


def _event_session(data: Mapping[str, Any]) -> str | None:
    for key in ("sessionID", "session_id"):
        value = data.get(key)
        if isinstance(value, str) and value:
            return value
    durable = data.get("durable")
    if isinstance(durable, Mapping):
        for key in ("aggregateID", "aggregate_id"):
            value = durable.get(key)
            if isinstance(value, str) and value:
                return value
    return None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="nini-opencode-http", description="Nini adapter over opencode's HTTP/SSE API"
    )
    parser.add_argument("--workspace", default=None)
    parser.add_argument(
        "--model",
        default=None,
        help="provider/id used for sessions created without an explicit model",
    )
    parser.add_argument("--name", default="OpenCode (HTTP)")
    parser.add_argument("--version", default="0.1.0")
    permission = parser.add_mutually_exclusive_group()
    permission.add_argument(
        "--auto-approve",
        dest="auto_approve",
        action="store_true",
        default=False,
        help=(
            "answer opencode permission asks automatically on the user's behalf "
            "(publishes permission.resolved{by:policy} and logs each approval)"
        ),
    )
    permission.add_argument(
        "--no-auto-approve",
        dest="auto_approve",
        action="store_false",
        help="forward opencode's asks to Nini as approval cards (the default)",
    )
    parser.add_argument("--verbose", "-v", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    import sys

    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        stream=sys.stderr,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    service = discover()
    if service is None:
        print(
            "opencode service is not registered (~/.local/state/opencode/service.json)",
            file=sys.stderr,
        )
        return 2
    adapter = OpenCodeHttpAdapter(
        service,
        name=args.name,
        version=args.version,
        workspace=args.workspace,
        auto_approve=args.auto_approve,
        model=args.model,
    )
    try:
        asyncio.run(adapter.run_stdio(background=adapter.run_events))
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
