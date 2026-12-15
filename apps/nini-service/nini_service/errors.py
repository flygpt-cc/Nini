"""Uniform API errors: every failure is `{"code": ..., "message": ...}`."""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from nini_service.turn_state import turn_state


class ApiError(Exception):
    """Domain error carrying the HTTP status the client should see."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        *,
        details: Any = None,
        headers: dict[str, str] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details
        self.headers = headers
        # Top-level keys that belong on the body next to `code`/`message`
        # (e.g. `session_busy` carries `running_ms` so the client can say
        # "running for 12 s" instead of printing a bare HTTP status).
        self.extra = dict(extra or {})

    def body(self) -> dict[str, Any]:
        body: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details is not None:
            body["details"] = self.details
        body.update(self.extra)
        return body


def unauthorized(message: str = "missing or invalid token") -> ApiError:
    return ApiError(401, "unauthorized", message, headers={"WWW-Authenticate": "Bearer"})


def bad_request(message: str, *, code: str = "bad_request") -> ApiError:
    """Malformed input the client can fix by resending (`400`).

    `code` is the machine-readable reason: list paging uses `invalid_cursor`
    (a `before` token this server did not mint) and `invalid_limit`.
    """
    return ApiError(400, code, message)


def not_found(message: str = "resource not found") -> ApiError:
    return ApiError(404, "not_found", message)


def conflict(message: str, *, details: Any = None) -> ApiError:
    return ApiError(409, "conflict", message, details=details)


def forbidden(message: str = "path escapes the workspace", *, code: str = "forbidden") -> ApiError:
    """`403` for a path the caller may not address.

    The historical code is `forbidden` (the text API has always sent it). The
    binary route (contract §41) documents `path_escape` for the same refusal,
    so it passes `code=` instead of the daemon growing a second resolver.
    """
    return ApiError(403, code, message)


def unprocessable(message: str) -> ApiError:
    return ApiError(422, "unprocessable", message)


def store_busy(
    *,
    waited_ms: int,
    retry_after_ms: int = 1000,
    budget: str = "request",
) -> ApiError:
    """Contract §52 `503 store_busy` for service-owned SQLite writers (T1128).

    The core store raises `NiniError(code="store_busy")`; the guest policy /
    pairing connection writes directly with `guest_db.txn`, so a busy refusal
    there used to become a bare 500. Same body shape, same retry hint.
    """
    return ApiError(
        503,
        "store_busy",
        "the session store is busy; nothing was written — retry the request",
        headers={"Retry-After": str(max(1, -(-retry_after_ms // 1000)))},
        extra={
            "waited_ms": max(0, int(waited_ms)),
            "retry_after_ms": retry_after_ms,
            "budget": budget,
        },
    )


def _running_ms(request: Request, exc: Exception) -> int:
    """How long the busy turn has been running, from the runtime (0 if unknown)."""
    value = getattr(exc, "running_ms", None)
    if isinstance(value, int) and value >= 0:
        return value
    session = getattr(exc, "session", None)
    runtime = getattr(request.app.state, "runtime", None)
    agent = getattr(runtime, "agent", None)
    if not session or agent is None or not hasattr(agent, "running_info"):
        return 0
    try:
        info = agent.running_info(session)
    except Exception:  # noqa: BLE001 - diagnostics only
        return 0
    return int(info.get("running_ms") or 0)


def _core_error_class() -> type[Exception] | None:
    """The engine's typed errors carry `http_status`/`code`; map them as-is."""
    try:
        from nini_core.errors import NiniError
    except Exception:  # pragma: no cover - core may be absent during bring-up
        return None
    if isinstance(NiniError, type) and issubclass(NiniError, Exception):
        return NiniError
    return None  # pragma: no cover - defensive


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError) -> JSONResponse:
        return JSONResponse(exc.body(), status_code=exc.status_code, headers=exc.headers)

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        location = ".".join(str(p) for p in first.get("loc", ())[1:]) or "body"
        message = f"{location}: {first.get('msg', 'invalid request')}"
        return JSONResponse(
            {"code": "validation_error", "message": message},
            status_code=422,
        )

    @app.exception_handler(404)
    async def _http_not_found(_: Request, __: Exception) -> JSONResponse:
        return JSONResponse({"code": "not_found", "message": "route not found"}, status_code=404)

    engine_error = _core_error_class()
    if engine_error is not None:

        @app.exception_handler(engine_error)
        async def _engine_error(request: Request, exc: Exception) -> JSONResponse:
            status = int(getattr(exc, "http_status", 500) or 500)
            code = str(getattr(exc, "code", "engine_error") or "engine_error")
            message = str(exc)
            body: dict[str, Any] = {"code": code, "message": message}
            if code == "auth_required":
                # The client must be able to open the login link a refused
                # `session/new` carried, not just read "failed" (ADR-0006).
                for key in ("auth_url", "method", "available"):
                    value = getattr(exc, key, None)
                    if value:
                        body[key] = value
            if code == "root_not_allowed":
                # R4.2: a client shows one actionable line, not "HTTP 403". The
                # hint is built by `RootNotAllowed`, so REST (`POST /api/pty`,
                # `PATCH /api/sessions`) and the file API agree on the wording.
                hint = getattr(exc, "hint", None)
                if isinstance(hint, str) and hint:
                    body["hint"] = hint
                path = getattr(exc, "path", None)
                if isinstance(path, str) and path:
                    body["path"] = path
            if code == "session_busy":
                # The raw message is the session id (unreadable to a user); send
                # a human sentence plus how long the turn has been running so the
                # client can say "still running (12 s)" and offer abort/retry.
                running_ms = _running_ms(request, exc)
                # T1157: two meanings — a genuinely running turn, or the ms-long
                # closing tail after `_turns.pop`. `closing: true` lets a client
                # tell them apart (a closing window is safe to wait/retry; it is
                # not a stuck row, so `force-idle` is the wrong move).
                session = getattr(exc, "session", None)
                runtime = getattr(request.app.state, "runtime", None)
                closing = bool(
                    session is not None
                    and runtime is not None
                    and turn_state(runtime, str(session))["closing"]
                )
                body["message"] = (
                    f"a turn is still running for this session ({running_ms / 1000:.1f}s)"
                    if running_ms
                    else "a turn is still running for this session"
                )
                body["running_ms"] = running_ms
                body["closing"] = closing
            if code == "store_busy":
                # Contract §52 (T1104): the write budget of *this request* is
                # spent. The two numbers are what a client needs to retry with
                # a real backoff instead of guessing: `waited_ms` is what this
                # request already paid, `retry_after_ms` is the hint that came
                # with the budget, so both sides read one number.
                waited_ms = int(getattr(exc, "waited_ms", 0) or 0)
                retry_after_ms = int(getattr(exc, "retry_after_ms", 0) or 0)
                body["message"] = (
                    "the session store is busy; nothing was written — retry the request"
                )
                body["waited_ms"] = waited_ms
                body["retry_after_ms"] = retry_after_ms
                body["budget"] = str(getattr(exc, "budget", "") or "")
                headers = {"Retry-After": str(max(1, -(-retry_after_ms // 1000)))}
                return JSONResponse(body, status_code=status, headers=headers)
            return JSONResponse(body, status_code=status)
