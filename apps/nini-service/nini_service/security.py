"""Bearer-token gate for `/api/**` and `/ws`.

`/health` stays open so supervisors can probe the daemon without credentials.
Everything else accepts `Authorization: Bearer <token>` or `?token=`. A bad or
missing token is answered with 401 (and a rejected WS handshake) before any
route code runs.

Contract §41.8 adds one escape hatch that is **not** a second credential: a
media token (`?mt=`) minted by `POST /api/files/raw/token`. It is accepted on
exactly one route — `GET`/`HEAD /api/files/raw`, where the route itself checks
scope and expiry — and refused everywhere else, including `/api/files/raw/token`
itself (a media token must not be able to mint another one) and `/ws`. The
middleware answers `401 media_token_invalid` so a client can tell "this URL went
stale, re-mint" apart from "this daemon rejected my login".
"""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs

from nini_service.config import TokenStore
from nini_service.errors import unauthorized
from nini_service.media_token import MEDIA_TOKEN_SHAPE

OPEN_PATHS = {"/health"}

#: The single route a media token authenticates (trailing slash tolerated).
MEDIA_TOKEN_PATHS = {"/api/files/raw"}

#: Query parameter that carries a media token (contract §41.8).
MEDIA_TOKEN_PARAM = "mt"


def _header(scope: dict[str, Any], name: bytes) -> bytes | None:
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            return value
    return None


def _query(scope: dict[str, Any]) -> dict[str, list[str]]:
    return parse_qs(scope.get("query_string", b"").decode("latin-1"))


def extract_token(scope: dict[str, Any]) -> str | None:
    header = _header(scope, b"authorization")
    if header:
        value = header.decode("latin-1").strip()
        scheme, _, rest = value.partition(" ")
        if scheme.lower() == "bearer" and rest.strip():
            return rest.strip()
        if scheme and not rest:
            return scheme.strip()
    values = _query(scope).get("token")
    if values and values[0].strip():
        return values[0].strip()
    return None


def extract_media_token(scope: dict[str, Any]) -> str | None:
    """`?mt=` — presented *instead of* a bearer by a media element (§41.8)."""
    values = _query(scope).get(MEDIA_TOKEN_PARAM)
    if values and values[0].strip():
        return values[0].strip()
    return None


class TokenAuthMiddleware:
    def __init__(
        self,
        app: Any,
        token_store: TokenStore,
        *,
        media_audit: Any | None = None,
    ) -> None:
        self.app = app
        self.token_store = token_store
        self.media_audit = media_audit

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
        # A media token is checked *before* the bearer: if the client presented
        # one, the route's answer must be about that token, never a silent
        # fallback to a bearer that happens to be attached to the same request.
        media = extract_media_token(scope)
        if media is not None:
            # Junk is refused here, un-audited: it was never a token, and letting
            # an unauthenticated loop reach the route would let it flood the audit
            # ring and the `/ws` log.
            if not MEDIA_TOKEN_SHAPE.fullmatch(media):
                await self._reject_media(scope, send, reason="unknown")
                return
            if scope["type"] == "http" and path.rstrip("/") in MEDIA_TOKEN_PATHS:
                await self.app(scope, receive, send)
                return
            self._record(scope, path)
            await self._reject_media(scope, send)
            return
        if self.token_store.matches(extract_token(scope)):
            await self.app(scope, receive, send)
            return
        await self._reject(scope, send)

    def _record(self, scope: dict[str, Any], path: str) -> None:
        """Audit a media token that tried a route it may never touch."""
        if self.media_audit is None:
            return
        try:
            self.media_audit.record(
                "media.token.rejected",
                reason="wrong_route",
                method=scope.get("method"),
                path=path,
            )
        except Exception:  # noqa: BLE001 - audit must never break a refusal
            pass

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

    @staticmethod
    async def _reject_media(
        scope: dict[str, Any], send: Any, *, reason: str = "wrong_route"
    ) -> None:
        """`401 media_token_invalid` — a media token outside its one route."""
        if scope["type"] == "websocket":
            await send(
                {
                    "type": "websocket.close",
                    "code": 1008,
                    "reason": "media_token_invalid",
                }
            )
            return
        message = (
            "media tokens are only valid on GET/HEAD /api/files/raw"
            if reason == "wrong_route"
            else "media token is not recognised"
        )
        body = json.dumps(
            {
                "code": "media_token_invalid",
                "message": message,
                "details": {"reason": reason},
            }
        ).encode()
        await send(
            {
                "type": "http.response.start",
                "status": 401,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                    (b"www-authenticate", b"Bearer"),
                    (b"access-control-allow-origin", b"*"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})
