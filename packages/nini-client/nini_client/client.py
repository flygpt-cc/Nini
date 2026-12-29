"""Async Python client for ``nini-service`` (mirror of the TS SDK surface).

Covers every REST route in contract v1 §3, the WS main channel (§4) with
automatic ``since=`` reconnect, and the PTY socket (§3).

    async with NiniClient("http://127.0.0.1:4096", token=...) as nini:
        session = await nini.create_session("hello")
        await nini.prompt(session["id"], "hi")
        async for event in nini.events(since=0):
            print(event)

Auth: ``token`` argument, else ``$NINI_TOKEN``, else ``~/.nini/token``.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode, urlsplit, urlunsplit

import httpx
import websockets
from nini_protocol import trust_env_for_url
from websockets.asyncio.client import ClientConnection, connect

from .errors import NiniConnectionError, NiniHTTPError

log = logging.getLogger("nini_client")

DEFAULT_BASE_URL = "http://127.0.0.1:4096"
MAX_RECONNECT_BACKOFF = 30.0


class PromptResult(str):
    """The prompt response's ``message_id`` *plus* the new delivery fields.

    Backward compatible by construction: it **is** the ``message_id`` string, so
    ``await prompt(...) == "msg_...`` keeps working for every pre-ADR-0007
    caller, while ``.delivered`` / ``.aborted`` / ``.queued_next`` / … expose the
    optional fields of ``POST /prompt`` without changing the return shape.

    Absent fields stay ``None`` — nothing is invented for a service that never
    sent them (ADR-0007 §5: an older service's response is byte-for-byte the
    old one).
    """

    def __new__(cls, message_id: str = "", data: dict[str, Any] | None = None) -> PromptResult:
        obj = super().__new__(cls, message_id or "")
        body = dict(data or {})
        obj.data = body
        obj.message_id = str(body.get("message_id") or message_id or "")
        obj.delivered = body.get("delivered")
        obj.delivery_state = body.get("delivery_state")
        obj.aborted = body.get("aborted")
        obj.queued_next = body.get("queued_next")
        obj.kept_partial = body.get("kept_partial")
        return obj

    def as_dict(self) -> dict[str, Any]:
        """The fields the TUI renders, spelled out (no invented defaults)."""

        return {
            "message_id": self.message_id,
            "delivered": self.delivered,
            "delivery_state": self.delivery_state,
            "aborted": self.aborted,
            "queued_next": self.queued_next,
            "kept_partial": self.kept_partial,
        }


def read_token(path: str | Path | None = None) -> str | None:
    token_path = Path(path).expanduser() if path else Path("~/.nini/token").expanduser()
    try:
        token = token_path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return token or None


def _ws_url(base_url: str, path: str) -> str:
    parts = urlsplit(base_url)
    scheme = "wss" if parts.scheme == "https" else "ws"
    prefix = parts.path.rstrip("/")
    return urlunsplit((scheme, parts.netloc, f"{prefix}{path}", "", ""))


class PtySession:
    """Bidirectional PTY socket: text frames are input, dict frames are control."""

    def __init__(self, url: str, headers: dict[str, str] | None = None) -> None:
        self.url = url
        self.headers = headers or {}
        self._ws: ClientConnection | None = None

    async def __aenter__(self) -> PtySession:
        self._ws = await connect(self.url, additional_headers=self.headers, proxy=None)
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._ws is not None:
            await self._ws.close()
            self._ws = None

    @property
    def ws(self) -> ClientConnection:
        if self._ws is None:
            raise RuntimeError("PTY session is not connected")
        return self._ws

    async def send(self, data: str) -> None:
        await self.ws.send(data)

    async def resize(self, cols: int, rows: int) -> None:
        await self.ws.send(json.dumps({"resize": {"cols": cols, "rows": rows}}))

    async def recv(self, timeout: float | None = None) -> Any:
        raw = await (asyncio.wait_for(self.ws.recv(), timeout) if timeout else self.ws.recv())
        if isinstance(raw, bytes):
            return raw
        try:
            return json.loads(raw)
        except ValueError:
            return raw

    async def __aiter__(self) -> AsyncIterator[Any]:
        async for raw in self.ws:
            if isinstance(raw, bytes):
                yield raw
                continue
            try:
                yield json.loads(raw)
            except ValueError:
                yield raw


class NiniClient:
    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        token: str | None = None,
        *,
        timeout: float = 30.0,
        token_path: str | Path | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = (
            token if token is not None else os.environ.get("NINI_TOKEN") or read_token(token_path)
        )
        self.timeout = float(timeout)
        self._client = http_client
        self._owns_client = http_client is None
        self._closed = False

    # -- lifecycle ---------------------------------------------------------
    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=self.timeout,
                # A local service must bypass system/env proxies; remote
                # services keep the default proxy behaviour.
                trust_env=trust_env_for_url(self.base_url),
            )
        return self._client

    async def aclose(self) -> None:
        self._closed = True
        if self._client is not None and self._owns_client:
            await self._client.aclose()
            self._client = None

    async def __aenter__(self) -> NiniClient:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.aclose()

    # -- plumbing ----------------------------------------------------------
    def _headers(self, *, auth: bool) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if auth and self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        *,
        auth: bool = True,
        json_body: Any = None,
        params: dict[str, Any] | None = None,
    ) -> Any:
        url = f"{self.base_url}{path}"
        try:
            response = await self._http().request(
                method,
                url,
                json=json_body,
                params=params,
                headers=self._headers(auth=auth),
                timeout=self.timeout,
            )
        except httpx.HTTPError as exc:
            raise NiniConnectionError(f"{type(exc).__name__}: {exc}") from exc
        if response.status_code >= 400:
            raise NiniHTTPError(response.status_code, response.text, url=url)
        if response.status_code == 204 or not response.content:
            return None
        try:
            return response.json()
        except ValueError:
            return response.text

    # -- health / info -----------------------------------------------------
    async def health(self) -> dict[str, Any]:
        data = await self._request("GET", "/health", auth=False)
        return data if isinstance(data, dict) else {"raw": data}

    async def info(self) -> dict[str, Any]:
        return await self._request("GET", "/api/info") or {}

    # -- sessions ----------------------------------------------------------
    async def list_sessions(
        self, limit: int = 50, before: str | None = None
    ) -> list[dict[str, Any]]:
        """Newest-first list; `before` is the opaque cursor from `next_before`.

        Kept as a plain list for backward compatibility. Use
        :meth:`list_sessions_page` when you need `has_more` / `next_before`.
        """
        data = await self._request(
            "GET", "/api/sessions", params=self._session_query(limit, before)
        )
        return _as_list(data, "sessions")

    async def list_sessions_page(
        self, limit: int = 30, before: str | None = None
    ) -> dict[str, Any]:
        """One page of sessions (contract §27): `{items, has_more, next_before}`.

        `next_before` is opaque — pass it back as `before` to walk older pages;
        it is `None` on the last page. A service that predates cursors answers
        `{items: [...]}` without the paging fields, which this normalises to
        `has_more: False`.
        """
        data = await self._request(
            "GET", "/api/sessions", params=self._session_query(limit, before)
        )
        if not isinstance(data, dict):
            return {"items": _as_list(data, "sessions"), "has_more": False, "next_before": None}
        next_before = data.get("next_before")
        return {
            "items": _as_list(data, "sessions"),
            "pinned": data.get("pinned") if isinstance(data.get("pinned"), list) else [],
            "has_more": bool(data.get("has_more")) if "has_more" in data else False,
            "next_before": next_before if isinstance(next_before, str) and next_before else None,
        }

    @staticmethod
    def _session_query(limit: int, before: str | None) -> dict[str, Any]:
        params: dict[str, Any] = {"limit": limit}
        if before:
            params["before"] = before
        return params

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> dict[str, Any]:
        body = {
            k: v for k, v in {"title": title, "cwd": cwd, "model": model}.items() if v is not None
        }
        return await self._request("POST", "/api/sessions", json_body=body) or {}

    async def get_session(self, session_id: str) -> dict[str, Any]:
        return await self._request("GET", f"/api/sessions/{_seg(session_id)}") or {}

    # ---------------------------------------------------------------- roots
    async def list_workspaces(self) -> dict[str, Any]:
        """`GET /api/workspaces` → `{roots: [...], workspace: "..."}` (R1)."""
        return await self._request("GET", "/api/workspaces") or {}

    async def register_workspace(self, path: str) -> dict[str, Any]:
        """`POST /api/workspaces {"path"}` — make a directory writable (R1).

        Idempotent on the daemon (same real path never forks a row); a service
        older than R1 answers 404, which callers treat as "no such feature".
        """
        return await self._request("POST", "/api/workspaces", json_body={"path": path}) or {}

    async def delete_workspace(self, path: str, *, force: bool = False) -> dict[str, Any]:
        """`DELETE /api/workspaces?path=…` — drop a root (R4.1).

        → ``{"ok", "removed", "path", "root"}``; idempotent (an unregistered path
        answers ``removed: false``). The daemon refuses its own workspace
        (``409 workspace_not_removable``) and a root that still holds sessions
        (``409 root_in_use`` with the first five in ``details.sessions``) unless
        ``force`` is set — and even then no session is deleted or moved. An older
        service answers 404: no such endpoint.
        """
        params: dict[str, Any] = {"path": path}
        if force:
            params["force"] = "true"
        return await self._request("DELETE", "/api/workspaces", params=params) or {}

    async def update_session(
        self,
        session_id: str,
        *,
        title: str | None = None,
        cwd: str | None = None,
    ) -> dict[str, Any]:
        """Rename and/or move a session: ``PATCH /api/sessions/{id}``.

        Returns the session dump (same shape as :meth:`get_session`). ``title``
        and ``cwd`` are independent; at least one is required (``422
        invalid_patch``). Only those fields change — `updated_at` / `pinned_at` /
        `status` are untouched by the service, so the history order and paging
        cursors stay valid. ``cwd`` moves the *future* turns only and must be a
        directory inside the daemon's writable roots (``403 root_not_allowed``
        otherwise; the 403 body carries ``hint``). A blank or >200-character
        title raises :class:`~nini_client.errors.NiniHTTPError` with status 422.
        """
        payload: dict[str, Any] = {}
        if title is not None:
            payload["title"] = title
        if cwd is not None:
            payload["cwd"] = cwd
        data = await self._request("PATCH", f"/api/sessions/{_seg(session_id)}", json_body=payload)
        return _unwrap_session(data)

    async def set_pin(self, session_id: str, pinned: bool = True) -> dict[str, Any]:
        """Pin/unpin a session (contract §32), idempotently.

        ``POST /api/sessions/{id}/pin`` pins, ``DELETE`` unpins. Returns the
        session dump; `pinned_at` carries the stored (first-write) timestamp.
        """
        method = "POST" if pinned else "DELETE"
        data = await self._request(method, f"/api/sessions/{_seg(session_id)}/pin")
        return _unwrap_session(data)

    async def delete_session(self, session_id: str) -> None:
        await self._request("DELETE", f"/api/sessions/{_seg(session_id)}")

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict[str, Any]]:
        data = await self._request(
            "GET", f"/api/sessions/{_seg(session_id)}/messages", params={"limit": limit}
        )
        return _as_list(data, "messages")

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        """Cold start payload (contract v1.1 §11.2): session + messages + last_seq."""
        return await self._request("GET", f"/api/sessions/{_seg(session_id)}/snapshot") or {}

    # -- prompt / abort / permissions --------------------------------------
    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None = None,
        *,
        queue: bool = False,
        delivery: str | None = None,
    ) -> PromptResult:
        """Send one prompt.

        ``queue=True`` asks the service to enqueue it when a turn is already
        running (contract §28).  A busy service then answers ``202`` with a
        queue receipt and ``message_id: null`` (this returns ``""``); a legacy
        service ignores the field and still answers ``409 session_busy``.

        ``delivery`` is ADR-0007's optional mid-turn delivery mode
        (``auto`` / ``queue`` / ``steer`` / ``break``).  It is written to the
        body **only when given**, so a caller that never passes it sends the
        exact same bytes it did before.  The returned :class:`PromptResult`
        stays a ``str`` (the ``message_id``) and additionally carries
        ``delivered`` / ``delivery_state`` / ``aborted`` / ``queued_next`` /
        ``kept_partial`` when the service answered with them.
        """
        body: dict[str, Any] = {"text": text}
        if attachments:
            body["attachments"] = attachments
        if queue:
            body["queue"] = True
        if delivery is not None:
            body["delivery"] = delivery
        data = await self._request(
            "POST", f"/api/sessions/{_seg(session_id)}/prompt", json_body=body
        )
        payload = data if isinstance(data, dict) else {}
        return PromptResult(str(payload.get("message_id") or ""), payload)

    async def break_turn(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None = None,
    ) -> PromptResult:
        """Interrupt the running turn and let ``text`` take over (ADR-0007).

        This is **not** :meth:`abort` (``POST /abort`` clears the queue): a
        break keeps the queue and puts its own message at the head, reporting
        ``aborted`` / ``queued_next`` / ``kept_partial`` on the response.  It is
        the same ``POST /prompt`` verb with ``delivery="break"`` — callers must
        not hand-build that body.
        """
        return await self.prompt(session_id, text, attachments, delivery="break")

    async def abort(self, session_id: str) -> None:
        await self._request("POST", f"/api/sessions/{_seg(session_id)}/abort", json_body={})

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        *,
        scope: str = "once",
        tool: str | None = None,
        source: str | None = None,
    ) -> dict[str, Any]:
        """Answer one permission request (contract §21 + §23).

        ``scope`` is ``once`` (default) / ``turn`` / ``session``; ``tool="*"`` with
        ``scope="turn"`` allows every tool for the rest of the turn.  ``source``
        (T815) is ``user`` / ``auto`` / ``yes`` and is only sent when the caller
        asks for it; an interactive approval omits the field (byte-identical to
        the pre-T815 body).  Older services ignore the extra fields, so sending
        them is backward compatible.
        """
        body: dict[str, Any] = {"decision": decision, "scope": scope}
        if tool is not None:
            body["tool"] = tool
        if source is not None:
            body["source"] = source
        data = await self._request("POST", f"/api/permissions/{_seg(request_id)}", json_body=body)
        return data or {}

    # -- files -------------------------------------------------------------
    def _file_params(self, root: str | None, **params: Any) -> dict[str, Any]:
        """`?root=` when the caller names another root (R2.1).

        Omitted => the daemon workspace, which is what every pre-R2 client sends.
        """
        if root is not None and str(root).strip():
            params["root"] = root
        return params

    async def files_tree(self, path: str = ".", depth: int = 2, *, root: str | None = None) -> Any:
        return await self._request(
            "GET", "/api/files/tree", params=self._file_params(root, path=path, depth=depth)
        )

    async def files_content(self, path: str, *, root: str | None = None) -> dict[str, Any]:
        return (
            await self._request(
                "GET", "/api/files/content", params=self._file_params(root, path=path)
            )
            or {}
        )

    async def write_file(
        self,
        path: str,
        content: str,
        expected_hash: str | None = None,
        *,
        root: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"path": path, "content": content}
        if expected_hash is not None:
            body["expected_hash"] = expected_hash
        return (
            await self._request(
                "PUT", "/api/files/content", json_body=body, params=self._file_params(root)
            )
            or {}
        )

    async def files_diff(self, path: str, *, root: str | None = None) -> Any:
        return await self._request(
            "GET", "/api/files/diff", params=self._file_params(root, path=path)
        )

    # -- pty ---------------------------------------------------------------
    async def create_pty(self, cwd: str | None = None, cols: int = 80, rows: int = 24) -> str:
        body: dict[str, Any] = {"cols": cols, "rows": rows}
        if cwd is not None:
            body["cwd"] = cwd
        data = await self._request("POST", "/api/pty", json_body=body)
        return str((data or {}).get("pty_id") or "")

    def pty(self, pty_id: str) -> PtySession:
        return PtySession(
            _ws_url(self.base_url, f"/api/pty/{_seg(pty_id)}"),
            headers=self._headers(auth=True),
        )

    # -- background shell jobs ---------------------------------------------
    async def start_shell_job(
        self,
        command: str,
        *,
        cwd: str | None = None,
        session: str | None = None,
        timeout: float = 0.0,
    ) -> dict[str, Any]:
        """``POST /api/shell/jobs`` — returns at once; output arrives on ``/ws``.

        Unlike :meth:`create_pty` + a one-shot run, this does not wait for the
        command: a caller keeps its prompt and renders ``shell.output`` events.
        """

        body: dict[str, Any] = {"command": command}
        if cwd is not None:
            body["cwd"] = cwd
        if session is not None:
            body["session"] = session
        if timeout:
            body["timeout"] = timeout
        return await self._request("POST", "/api/shell/jobs", json_body=body) or {}

    async def get_shell_job(self, job_id: str, *, limit: int | None = None) -> dict[str, Any]:
        params = {"limit": limit} if limit else None
        return await self._request("GET", f"/api/shell/jobs/{_seg(job_id)}", params=params) or {}

    async def list_shell_jobs(self, *, session: str | None = None) -> list[dict[str, Any]]:
        params = {"session": session} if session else None
        data = await self._request("GET", "/api/shell/jobs", params=params) or {}
        items = data.get("items") if isinstance(data, dict) else None
        return [item for item in items or [] if isinstance(item, dict)]

    async def kill_shell_job(self, job_id: str) -> dict[str, Any]:
        return await self._request("DELETE", f"/api/shell/jobs/{_seg(job_id)}") or {}

    # -- events ------------------------------------------------------------
    def _ws_headers(self) -> dict[str, str]:
        return self._headers(auth=True)

    def _events_url(self, since: int) -> str:
        # T1244: the bearer travels only in the Authorization header
        # (`_ws_headers`), never in the URL query — logs, proxies and browser
        # history keep query strings far longer than headers.
        query = urlencode({"since": int(since)})
        return _ws_url(self.base_url, f"/ws?{query}")

    async def events(
        self,
        since: int = 0,
        *,
        reconnect: bool = True,
        initial_backoff: float = 1.0,
        max_backoff: float = MAX_RECONNECT_BACKOFF,
    ) -> AsyncIterator[dict[str, Any]]:
        """Yield events; reconnects with ``?since=last_seq`` after a drop."""
        last_seq = int(since or 0)
        backoff = max(float(initial_backoff), 0.01)
        attempts = 0
        while not self._closed:
            try:
                async with connect(
                    self._events_url(last_seq),
                    additional_headers=self._ws_headers(),
                    proxy=None,
                    open_timeout=10.0,
                    close_timeout=2.0,
                ) as ws:
                    attempts = 0
                    backoff = max(float(initial_backoff), 0.01)
                    async for raw in ws:
                        try:
                            event = json.loads(raw)
                        except (TypeError, ValueError):
                            continue
                        if not isinstance(event, dict):
                            continue
                        seq = event.get("seq")
                        if isinstance(seq, int) and seq > last_seq:
                            last_seq = seq
                        yield event
            except asyncio.CancelledError:
                raise
            except (OSError, websockets.WebSocketException) as exc:
                if self._closed or not reconnect:
                    return
                attempts += 1
                log.warning("event stream dropped (%s), reconnecting in %.1fs", exc, backoff)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, max_backoff)
            else:
                if not reconnect or self._closed:
                    return
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, max_backoff)


def _seg(value: str) -> str:
    return quote(str(value), safe="")


def _as_list(data: Any, key: str) -> list[dict[str, Any]]:
    if isinstance(data, list):
        return [item for item in data if isinstance(item, dict)]
    if isinstance(data, dict):
        for candidate in (key, "items", "data"):
            value = data.get(candidate)
            if isinstance(value, list):
                return [item for item in value if isinstance(item, dict)]
    return []


def _unwrap_session(data: Any) -> dict[str, Any]:
    """`{ok, session}` / `{session}` / a bare session → the session dict."""
    if isinstance(data, dict):
        session = data.get("session")
        if isinstance(session, dict):
            return session
        return data
    return {}


__all__ = ["DEFAULT_BASE_URL", "NiniClient", "PromptResult", "PtySession", "read_token"]
