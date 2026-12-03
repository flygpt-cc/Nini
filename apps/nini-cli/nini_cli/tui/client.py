"""The narrow client seam the TUI codes against.

Production uses :class:`NiniClientAdapter` over ``nini_client.NiniClient`` (so
REST + WS, auth and reconnect logic stay in one place).  Tests use a fake with
the same shape.  The protocol is deliberately tiny: if a method is missing, the
command palette says so instead of the TUI crashing.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping
from typing import TYPE_CHECKING, Any, Protocol, runtime_checkable

if TYPE_CHECKING:  # pragma: no cover - typing only
    from nini_client import NiniClient


@runtime_checkable
class TuiClient(Protocol):
    async def info(self) -> dict[str, Any]: ...

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]: ...

    async def create_session(self, title: str | None = None) -> dict[str, Any]: ...

    async def delete_session(self, session_id: str) -> None: ...

    async def snapshot(self, session_id: str) -> dict[str, Any]: ...

    async def prompt(self, session_id: str, text: str) -> str: ...

    async def abort(self, session_id: str) -> None: ...

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None: ...

    async def relay_status(self) -> dict[str, Any]: ...

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any: ...

    async def files_search(self, query: str, limit: int = 10) -> list[dict[str, Any]]: ...

    def events(
        self, since: int = 0, *, reconnect: bool = True
    ) -> AsyncIterator[dict[str, Any]]: ...

    async def aclose(self) -> None: ...


class NiniClientAdapter:
    """Thin pass-through; ``events`` keeps the SDK's ``since`` replay contract."""

    def __init__(self, client: NiniClient) -> None:
        self._client = client

    @property
    def raw(self) -> NiniClient:
        return self._client
    async def info(self) -> dict[str, Any]:
        return await self._client.info()

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return await self._client.list_sessions(limit=limit)

    async def create_session(
        self, title: str | None = None, *, model: str | None = None
    ) -> dict[str, Any]:
        return await self._client.create_session(title=title, model=model)

    async def delete_session(self, session_id: str) -> None:
        await self._client.delete_session(session_id)

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        return await self._client.snapshot(session_id)

    async def prompt(self, session_id: str, text: str) -> str:
        return await self._client.prompt(session_id, text)

    async def abort(self, session_id: str) -> None:
        await self._client.abort(session_id)

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        # The service stamps `by="cli"` when the caller omits it, matching the
        # web console's attribution for a CLI approval (contract §21).
        # `scope` is contract §23: once / turn / session.
        await self._client.resolve_permission(request_id, decision, scope=scope)

    async def relay_status(self) -> dict[str, Any]:
        """``/api/relay/status`` is not on the SDK surface yet (read-only GET)."""

        try:
            data = await self._client._request("GET", "/api/relay/status")  # noqa: SLF001
        except Exception:  # noqa: BLE001 — the footer is cosmetic
            return {}
        return data if isinstance(data, dict) else {}

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any:
        return await self._client.files_tree(path, depth=depth)

    async def files_search(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        """`GET /api/files/search` (the `@` completion backend).

        Not on the SDK surface yet, so this goes through the client's REST entry
        point — same token, same base URL, same error handling as every other
        call. Older services answer 404; the caller treats that as "no matches".
        """

        try:
            data = await self._client._request(  # noqa: SLF001
                "GET", "/api/files/search", params={"q": query, "limit": limit}
            )
        except Exception:  # noqa: BLE001 — completion is best-effort, never fatal
            return []
        items = data.get("items") if isinstance(data, dict) else None
        if not isinstance(items, list):
            return []
        return [item for item in items if isinstance(item, dict)]

    def events(self, since: int = 0, *, reconnect: bool = True) -> AsyncIterator[dict[str, Any]]:
        return self._client.events(since, reconnect=reconnect)

    async def aclose(self) -> None:
        await self._client.aclose()


def make_client(service_url: str, *, token: str | None, timeout: float = 30.0) -> TuiClient:
    # ``nini_client`` pulls in httpx (~50 ms of import) which a pure ``nini``
    # start would otherwise pay before the first frame is painted.
    from nini_client import NiniClient

    return NiniClientAdapter(NiniClient(service_url, token=token, timeout=timeout))


def supports(client: object, method: str) -> bool:
    return callable(getattr(client, method, None))


def load_text(value: Any) -> str:
    return value if isinstance(value, str) else ""


def mapping(value: Any) -> Mapping[str, Any]:
    return value if isinstance(value, Mapping) else {}


__all__ = ["NiniClientAdapter", "TuiClient", "load_text", "make_client", "mapping", "supports"]
