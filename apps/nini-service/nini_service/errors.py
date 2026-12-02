"""Uniform API errors: every failure is `{"code": ..., "message": ...}`."""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse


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
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details
        self.headers = headers

    def body(self) -> dict[str, Any]:
        body: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details is not None:
            body["details"] = self.details
        return body


def unauthorized(message: str = "missing or invalid token") -> ApiError:
    return ApiError(401, "unauthorized", message, headers={"WWW-Authenticate": "Bearer"})


def not_found(message: str = "resource not found") -> ApiError:
    return ApiError(404, "not_found", message)


def conflict(message: str, *, details: Any = None) -> ApiError:
    return ApiError(409, "conflict", message, details=details)


def forbidden(message: str = "path escapes the workspace") -> ApiError:
    return ApiError(403, "forbidden", message)


def unprocessable(message: str) -> ApiError:
    return ApiError(422, "unprocessable", message)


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
        async def _engine_error(_: Request, exc: Exception) -> JSONResponse:
            status = int(getattr(exc, "http_status", 500) or 500)
            code = str(getattr(exc, "code", "engine_error") or "engine_error")
            return JSONResponse({"code": code, "message": str(exc)}, status_code=status)
