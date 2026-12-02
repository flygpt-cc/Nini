"""Bearer-token gate for `/api/**` and `/ws`.

`/health` stays open so supervisors can probe the daemon without credentials.
Everything else accepts `Authorization: Bearer <token>` or `?token=`. A bad or
missing token is answered with 401 (and a rejected WS handshake) before any
route code runs.
"""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs

from nini_service.config import TokenStore
from nini_service.errors import unauthorized

OPEN_PATHS = {"/health"}


def _header(scope: dict[str, Any], name: bytes) -> bytes | None:
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            return value
    return None


def extract_token(scope: dict[str, Any]) -> str | None:
    header = _header(scope, b"authorization")
    if header:
        value = header.decode("latin-1").strip()
        scheme, _, rest = value.partition(" ")
        if scheme.lower() == "bearer" and rest.strip():
            return rest.strip()
        if scheme and not rest:
            return scheme.strip()
    query = parse_qs(scope.get("query_string", b"").decode("latin-1"))
    values = query.get("token")
    if values and values[0].strip():
        return values[0].strip()
    return None


class TokenAuthMiddleware:
    def __init__(self, app: Any, token_store: TokenStore) -> None:
        self.app = app
        self.token_store = token_store

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return
        path: str = scope.get("path", "")
        if path.rstrip("/") in OPEN_PATHS:
            await self.app(scope, receive, send)
            return
        # CORS preflight never carries credentials; let the CORS layer answer it.
        if scope["type"] == "http" and scope.get("method") == "OPTIONS":
            await self.app(scope, receive, send)
            return
        protected = path == "/api" or path.startswith("/api/") or path == "/ws"
        if not protected:
            await self.app(scope, receive, send)
            return
        if self.token_store.matches(extract_token(scope)):
            await self.app(scope, receive, send)
            return
        await self._reject(scope, send)

    @staticmethod
    async def _reject(scope: dict[str, Any], send: Any) -> None:
        error = unauthorized()
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008, "reason": error.message})
            return
        body = json.dumps(error.body()).encode()
        await send(
            {
                "type": "http.response.start",
                "status": error.status_code,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                    (b"www-authenticate", b"Bearer"),
                    (b"access-control-allow-origin", b"*"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})
