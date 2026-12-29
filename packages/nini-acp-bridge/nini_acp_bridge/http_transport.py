"""ACP over *streamable HTTP* — one POST per message, replies carried by SSE.

Some ACP agents are not a child process. WorkBuddy (``codebuddy-lite-wb``, the
CodeBuddy CLI) exposes the same JSON-RPC 2.0 conversation on an HTTP server:

```text
POST /api/v1/acp/connect   → {"connectionId": "...", "sessionToken": "..."}
POST /api/v1/acp           → text/event-stream
    :ok
    event: message
    data: {"jsonrpc":"2.0","id":1,"result":{...}}
```

The transport keeps the same surface as :class:`~nini_acp_bridge.transport.AcpTransport`
so :class:`~nini_acp_bridge.supervisor.AcpSupervisor` and the bridge cannot tell
the difference:

* ``start()`` opens the httpx client and, when ``connect_path`` is set, performs
  the one-time connection handshake;
* ``request()`` posts one JSON-RPC request and returns the correlated ``result``
  (a JSON-RPC ``error`` becomes :class:`AcpError`, a non-2xx status becomes
  :class:`AcpError` carrying the response body, a timeout becomes
  :class:`AcpTimeout`);
* ``notify()`` posts one notification and drains the reply;
* ``session/update`` notifications on the stream go to :attr:`on_notification`,
  exactly like the stdio reader;
* agent→client requests (``session/request_permission`` / ``fs/*``) are answered
  by posting the response frame back to the same endpoint (best effort: it only
  works when the server accepts a second POST while a stream is open — the
  common streamable-HTTP behaviour).

Deliberately not implemented: HTTP/2 push, reconnect/resume of a broken stream,
and multiplexing several JSON-RPC ids on one long-lived POST. Each call owns its
own stream, which is what the ``streamable-http`` ACP profile describes.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections import deque
from collections.abc import Awaitable, Callable, Iterator, Mapping
from typing import Any

import httpx
from nini_protocol import trust_env_for_url

from .transport import (
    DEFAULT_PROMPT_IDLE_TIMEOUT,
    JSONRPC,
    AcpError,
    AcpProcessExited,
    AcpRpcError,
    AcpTimeout,
)

log = logging.getLogger("nini_acp_bridge.http_transport")

DEFAULT_HTTP_PATH = "/api/v1/acp"
DEFAULT_SSE_ACCEPT = "application/json, text/event-stream"
ERROR_TAIL = 20
"""How many HTTP failures stay available for error messages."""

JsonObject = dict[str, Any]
RequestHandler = Callable[[str, JsonObject, "int | str"], Awaitable[Any]]
NotificationHandler = Callable[[str, JsonObject], Awaitable[None] | None]

_STREAM_DONE = object()
"""Sentinel for ``data: [DONE]`` so a legitimate ``result: null`` is not confused."""


def _join_path(path: str | None) -> str | None:
    if path is None:
        return None
    text = path.strip()
    if not text:
        return None
    if text.startswith(("http://", "https://")):
        return text
    return "/" + text.lstrip("/")


async def _maybe_await(value: Any) -> Any:
    if asyncio.iscoroutine(value) or isinstance(value, asyncio.Future):
        return await value
    return value


class AcpHttpTransport:
    """One ACP server spoken to over JSON-RPC + SSE on HTTP."""

    def __init__(
        self,
        base_url: str,
        *,
        path: str = DEFAULT_HTTP_PATH,
        connect_path: str | None = None,
        headers: Mapping[str, str] | None = None,
        timeout: float = 30.0,
        prompt_idle_timeout: float = DEFAULT_PROMPT_IDLE_TIMEOUT,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.path = _join_path(path) or DEFAULT_HTTP_PATH
        self.connect_path = _join_path(connect_path)
        # Header names are case-insensitive on the wire; normalise on the way in
        # so a user header ("Accept") can override the default ("accept") instead
        # of being sent twice.
        self.headers = {
            str(name).lower(): str(value) for name, value in dict(headers or {}).items()
        }
        self.request_timeout = float(timeout)
        self.prompt_idle_timeout = float(prompt_idle_timeout)
        """Idle budget for a streamed call (``session/prompt``): a hard wall would
        cut a healthy turn off at 30s, so the HTTP transport instead bounds the
        *silence between bytes* on the SSE stream."""

        self.on_notification: NotificationHandler | None = None
        self.on_request: RequestHandler | None = None
        self.on_exit: Callable[[str], Awaitable[None] | None] | None = None

        self._client: httpx.AsyncClient | None = None
        self._connection_id: str | None = None
        self._session_token: str | None = None
        self._next_id = 0
        self._closed = False
        self._exit_reason: str | None = None
        self._errors: deque[str] = deque(maxlen=ERROR_TAIL)

    # ------------------------------------------------------------------ state
    @property
    def commandline(self) -> str:
        return self._url(self.path)

    @property
    def pid(self) -> int | None:
        """No child process: kept for interface parity with the stdio transport."""
        return None

    @property
    def alive(self) -> bool:
        return self._client is not None and not self._closed and self._exit_reason is None

    @property
    def exit_reason(self) -> str | None:
        return self._exit_reason

    @property
    def connection_id(self) -> str | None:
        return self._connection_id

    def stderr_text(self, limit: int = 20) -> str:
        return "\n".join(list(self._errors)[-max(1, limit) :])

    # ------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        """Open the client and (when configured) run the connection handshake."""
        if self.alive:
            return
        if self._client is not None:
            await self.close()
        self._closed = False
        self._exit_reason = None
        self._errors.clear()
        self._client = httpx.AsyncClient(
            follow_redirects=False,
            # Loopback ACP servers bypass proxies; remote endpoints keep them.
            trust_env=trust_env_for_url(self.base_url),
        )
        if self.connect_path:
            try:
                await self._connect()
            except Exception:
                await self.close()
                raise

    async def close(self) -> None:
        """Close the httpx client; never raises, safe to call twice."""
        self._closed = True
        client, self._client = self._client, None
        self._connection_id = None
        self._session_token = None
        if client is not None:
            with contextlib.suppress(Exception):
                await client.aclose()

    async def _connect(self) -> None:
        assert self._client is not None
        url = self._url(self.connect_path or DEFAULT_HTTP_PATH)
        headers = self._headers(connect=True)
        try:
            response = await self._client.post(
                url, json={}, headers=headers, timeout=httpx.Timeout(self.request_timeout)
            )
        except httpx.TimeoutException:
            raise AcpTimeout(
                f"ACP HTTP connect did not answer within {self.request_timeout:g}s"
            ) from None
        except httpx.HTTPError as exc:
            self._exit_reason = f"ACP HTTP endpoint unreachable: {exc}"
            raise AcpProcessExited(self._exit_reason) from None
        if response.status_code >= 400:
            await self._raise_status("connect", response)
        try:
            payload = response.json()
        except ValueError:
            text = response.text.strip()
            self._note(f"HTTP connect returned non-JSON: {text[:500]}")
            raise AcpError(
                -32700,
                f"ACP connect returned non-JSON: {text or '<empty>'}",
                {"status": response.status_code, "body": text},
            ) from None
        if not isinstance(payload, Mapping):
            raise AcpError(-32700, "ACP connect returned a non-object", {"body": payload})
        connection_id = payload.get("connectionId") or payload.get("connection_id")
        session_token = payload.get("sessionToken") or payload.get("session_token")
        self._connection_id = str(connection_id) if connection_id else None
        self._session_token = str(session_token) if session_token else None
        log.info(
            "ACP HTTP connected to %s (connectionId=%s, token=%s)",
            self.base_url,
            self._connection_id,
            "yes" if self._session_token else "no",
        )

    # ------------------------------------------------------------------ calls
    def _new_id(self) -> int:
        self._next_id += 1
        return self._next_id

    async def request(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        *,
        timeout: float | None = None,
        idle_timeout: float | None = None,
    ) -> Any:
        """Post one request and return its result (or raise an ACP error).

        ``idle_timeout`` (used by ``session/prompt``) drops the wall clock and
        bounds the gap between two SSE events instead: a turn that keeps
        streaming is never cut off, a silent one fails after ``idle_timeout``.
        """
        if not self.alive:
            raise AcpProcessExited(self._exit_reason or "ACP HTTP transport is not running")
        request_id = self._new_id()
        frame = {
            "jsonrpc": JSONRPC,
            "id": request_id,
            "method": method,
            "params": dict(params or {}),
        }
        budget = self.request_timeout if timeout is None else float(timeout)
        idle = None if idle_timeout is None else float(idle_timeout)
        return await self._post(frame, budget=budget, want_id=request_id, method=method, idle=idle)

    @contextlib.contextmanager
    def hold_idle(self, session_id: str) -> Iterator[None]:
        """Interface parity with the stdio transport's ``hold_idle``.

        This transport enforces the turn's idle budget as httpx's *read* timeout
        on the SSE stream. While `session/request_permission` is handled the
        stream consumer is awaiting that handler, so no read is pending and the
        read clock does not tick: an approval already is not silence here. The
        hook stays so the bridge can hold both transports symmetrically.
        """
        yield

    async def notify(self, method: str, params: Mapping[str, Any] | None = None) -> None:
        """Post one notification (no id, no result awaited)."""
        if not self.alive:
            raise AcpProcessExited(self._exit_reason or "ACP HTTP transport is not running")
        frame = {"jsonrpc": JSONRPC, "method": method, "params": dict(params or {})}
        await self._post(frame, budget=self.request_timeout, want_id=None, method=method)

    # ------------------------------------------------------------------ http
    def _url(self, path: str) -> str:
        if path.startswith(("http://", "https://")):
            return path
        return self.base_url + "/" + path.lstrip("/")

    def _headers(self, *, connect: bool = False) -> dict[str, str]:
        headers = {
            "content-type": "application/json",
            "accept": "application/json" if connect else DEFAULT_SSE_ACCEPT,
        }
        headers.update(self.headers)
        if not connect:
            if self._connection_id:
                headers["acp-connection-id"] = self._connection_id
            if self._session_token:
                headers["authorization"] = f"Bearer {self._session_token}"
        return headers

    def _note(self, text: str) -> None:
        self._errors.append(text)
        log.warning("%s", text)

    async def _raise_status(self, method: str, response: httpx.Response) -> None:
        body = (await response.aread()).decode("utf-8", "replace").strip()
        text = body or f"HTTP {response.status_code}"
        self._note(f"ACP HTTP {method} → {response.status_code}: {body[:500]}")
        raise AcpError(
            int(response.status_code),
            text,
            {"status": response.status_code, "body": body, "acp_method": method},
        )

    async def _post(
        self,
        frame: JsonObject,
        *,
        budget: float,
        want_id: int | None,
        method: str,
        idle: float | None = None,
    ) -> Any:
        client = self._client
        if client is None or self._closed:
            raise AcpProcessExited(self._exit_reason or "ACP HTTP transport is not running")
        url = self._url(self.path)
        # `idle` set → no wall clock at all; httpx's *read* timeout is the idle
        # window, and it restarts on every byte the server sends (each SSE
        # event, and ACP streams `session/update` continuously through a turn).
        wall: float | None = None if idle is not None else budget
        if idle is None:
            stream_timeout = httpx.Timeout(budget)  # flat: one deadline for all
        elif idle > 0:
            stream_timeout = httpx.Timeout(None, read=idle)  # only the silence is bounded
        else:
            stream_timeout = httpx.Timeout(None)  # 0 = no turn limit at all
        try:
            async with asyncio.timeout(wall):
                async with client.stream(
                    "POST",
                    url,
                    json=frame,
                    headers=self._headers(),
                    timeout=stream_timeout,
                ) as response:
                    if response.status_code >= 400:
                        await self._raise_status(method, response)
                    content_type = response.headers.get("content-type", "").lower()
                    if "text/event-stream" in content_type:
                        return await self._consume_sse(response, want_id=want_id, method=method)
                    body = await response.aread()
                    if not body.strip():
                        return None
                    try:
                        payload = json.loads(body)
                    except json.JSONDecodeError:
                        text = body.decode("utf-8", "replace").strip()
                        raise AcpError(
                            -32700,
                            f"ACP {method} returned non-JSON: {text[:500]}",
                            {"body": text},
                        ) from None
                    done, value = await self._handle_frame(payload, want_id=want_id)
                    if want_id is not None and not done:
                        raise AcpError(
                            -32603,
                            f"ACP {method} returned no response for id {want_id}",
                            {"frame": payload},
                        )
                    return value
        except TimeoutError:
            if idle is not None and idle > 0:
                raise AcpTimeout(
                    f"ACP {method} made no progress for {idle:g}s (idle budget)"
                    + (f" (last HTTP error: {self.stderr_text(3)})" if self._errors else "")
                ) from None
            raise AcpTimeout(
                f"ACP {method} did not answer within {budget:g}s"
                + (f" (last HTTP error: {self.stderr_text(3)})" if self._errors else "")
            ) from None
        except httpx.TimeoutException:
            if idle is not None and idle > 0:
                raise AcpTimeout(
                    f"ACP {method} made no progress for {idle:g}s (idle budget, httpx timeout)"
                ) from None
            raise AcpTimeout(
                f"ACP {method} did not answer within {budget:g}s (httpx timeout)"
            ) from None
        except httpx.HTTPError as exc:
            self._exit_reason = f"ACP HTTP endpoint unreachable: {type(exc).__name__}: {exc}"
            raise AcpProcessExited(self._exit_reason) from None

    # ------------------------------------------------------------------- sse
    async def _consume_sse(
        self,
        response: httpx.Response,
        *,
        want_id: int | None,
        method: str,
    ) -> Any:
        """Read ``event: message`` blocks until the correlated response arrives."""
        event_name: str | None = None
        data_lines: list[str] = []
        async for raw in response.aiter_lines():
            line = raw.rstrip("\r")
            if line == "":
                if data_lines:
                    done, value = await self._dispatch_sse(event_name, data_lines, want_id=want_id)
                    event_name = None
                    data_lines = []
                    if done:
                        return self._finish_stream(value, want_id=want_id, method=method)
                else:
                    event_name = None
                continue
            if line.startswith(":"):
                # SSE comment (WorkBuddy opens every stream with ``:ok``).
                continue
            field, _, value = line.partition(":")
            if field == "event":
                event_name = value.strip() or None
            elif field == "data":
                data_lines.append(value[1:] if value.startswith(" ") else value)
            # ``id:`` / ``retry:`` are not used by ACP.
        if data_lines:
            done, value = await self._dispatch_sse(event_name, data_lines, want_id=want_id)
            if done:
                return self._finish_stream(value, want_id=want_id, method=method)
        if want_id is not None:
            raise AcpError(
                -32603,
                f"ACP {method} SSE stream ended without a response for id {want_id}",
            )
        return None

    def _finish_stream(self, value: Any, *, want_id: int | None, method: str) -> Any:
        if value is _STREAM_DONE:
            if want_id is not None:
                raise AcpError(
                    -32603,
                    f"ACP {method} SSE stream ended ([DONE]) without a response for id {want_id}",
                )
            return None
        return value

    async def _dispatch_sse(
        self,
        event_name: str | None,
        data_lines: list[str],
        *,
        want_id: int | None,
    ) -> tuple[bool, Any]:
        text = "\n".join(data_lines).strip()
        if not text:
            return False, None
        if text == "[DONE]":
            return True, _STREAM_DONE
        try:
            payload = json.loads(text)
        except json.JSONDecodeError:
            log.warning("ACP HTTP SSE %r carried non-JSON data: %.200s", event_name, text)
            return False, None
        return await self._handle_frame(payload, want_id=want_id)

    # --------------------------------------------------------------- framing
    async def _handle_frame(self, payload: Any, *, want_id: int | None) -> tuple[bool, Any]:
        if isinstance(payload, list):
            for item in payload:
                done, value = await self._handle_frame(item, want_id=want_id)
                if done:
                    return True, value
            return False, None
        if not isinstance(payload, Mapping):
            return False, None
        method = payload.get("method")
        if isinstance(method, str):
            raw_params = payload.get("params")
            params: JsonObject = dict(raw_params) if isinstance(raw_params, Mapping) else {}
            if "id" in payload:
                await self._handle_request(payload.get("id"), method, params)
            else:
                await self._handle_notification(method, params)
            return False, None
        if "id" not in payload:
            return False, None
        if want_id is None or payload.get("id") != want_id:
            # A response to some other request: each POST owns its stream, so
            # this only happens when a server pushes unsolicited replies.
            return False, None
        error = payload.get("error")
        if isinstance(error, Mapping):
            raise AcpError(
                int(error.get("code", -32603)),
                str(error.get("message", "ACP error")),
                error.get("data"),
            )
        return True, payload.get("result")

    # ------------------------------------------------------------ callbacks
    async def _handle_notification(self, method: str, params: JsonObject) -> None:
        handler = self.on_notification
        if handler is None:
            log.debug("unhandled ACP notification %s", method)
            return
        try:
            await _maybe_await(handler(method, params))
        except Exception:  # noqa: BLE001 - a bad update must not kill the stream
            log.warning("ACP notification handler failed for %s", method, exc_info=True)

    async def _handle_request(
        self, request_id: int | str | None, method: str, params: JsonObject
    ) -> None:
        handler = self.on_request
        if handler is None:
            await self._send_best_effort(
                {
                    "jsonrpc": JSONRPC,
                    "id": request_id,
                    "error": {
                        "code": -32601,
                        "message": f"unsupported ACP client method {method!r}",
                    },
                }
            )
            return
        try:
            value = await _maybe_await(handler(method, params, request_id))
        except AcpRpcError as exc:
            await self._send_best_effort(
                {
                    "jsonrpc": JSONRPC,
                    "id": request_id,
                    "error": _error_payload(exc.code, exc.message, exc.data),
                }
            )
        except Exception as exc:  # noqa: BLE001 - answer rather than hang the agent
            log.exception("ACP request handler failed for %s", method)
            await self._send_best_effort(
                {
                    "jsonrpc": JSONRPC,
                    "id": request_id,
                    "error": _error_payload(-32603, f"{type(exc).__name__}: {exc}"),
                }
            )
        else:
            await self._send_best_effort({"jsonrpc": JSONRPC, "id": request_id, "result": value})

    async def _send_best_effort(self, frame: JsonObject) -> None:
        """Post a response frame; never let a failure kill the reader."""
        with contextlib.suppress(Exception):
            await self._post(
                frame,
                budget=self.request_timeout,
                want_id=None,
                method=str(frame.get("id", "response")),
            )


def _error_payload(code: int, message: str, data: Any = None) -> JsonObject:
    error: JsonObject = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return error


__all__ = [
    "DEFAULT_HTTP_PATH",
    "DEFAULT_SSE_ACCEPT",
    "AcpHttpTransport",
]
