"""REST surface for the daemon (contract §3, v1.1 §11)."""

from __future__ import annotations

import logging
from typing import Any, Literal

from fastapi import APIRouter, Request
from nini_protocol import PROTOCOL_VERSION
from pydantic import BaseModel, Field

from nini_service import __version__
from nini_service.errors import ApiError, not_found, unprocessable
from nini_service.models import Message, Session, dump
from nini_service.relay import RelayError, RelayOffline
from nini_service.runtime_stub import Runtime

log = logging.getLogger("nini_service.routes")

router = APIRouter(prefix="/api")


# --------------------------------------------------------------------- payloads
class CreateSessionIn(BaseModel):
    title: str | None = None
    cwd: str | None = None
    model: str | None = None


class PromptIn(BaseModel):
    text: str = Field(min_length=0)
    attachments: list[dict[str, Any]] | None = None


class PermissionIn(BaseModel):
    decision: Literal["allow", "deny"]
    by: Literal["cli", "web", "mobile"] = "cli"


class WriteFileIn(BaseModel):
    path: str
    content: str
    expected_hash: str | None = None


class PtyIn(BaseModel):
    cwd: str | None = None
    cols: int = 80
    rows: int = 24


# --------------------------------------------------------------------- helpers
def runtime_of(request: Request) -> Runtime:
    return request.app.state.runtime


async def _session_or_404(runtime: Runtime, session_id: str) -> Any:
    try:
        return await runtime.get_session(session_id)
    except (LookupError, KeyError):
        raise not_found(f"unknown session {session_id}") from None


SNAPSHOT_LIMIT = 1000


async def _resolve_permission(runtime: Runtime, request_id: str, decision: str, by: str) -> None:
    """Core accepts `by` (who approved); the stub's signature is the contract's."""
    try:
        await runtime.resolve_permission(request_id, decision, by=by)  # type: ignore[call-arg]
    except TypeError:
        await runtime.resolve_permission(request_id, decision)


def _as_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json")
    return dict(value)


def _coerce_snapshot(raw: Any) -> tuple[Any, list[Any]] | None:
    if not isinstance(raw, dict) or raw.get("session") is None or raw.get("messages") is None:
        return None
    try:
        session = raw["session"]
        if not isinstance(session, Session):
            session = Session.model_validate(_as_dict(session))
        messages = [
            message if isinstance(message, Message) else Message.model_validate(_as_dict(message))
            for message in raw["messages"]
        ]
    except Exception:  # noqa: BLE001 - degrade, never fail the endpoint
        log.warning("runtime.snapshot shape is not usable; using list_messages", exc_info=True)
        return None
    return session, messages


async def _snapshot_state(runtime: Runtime, session_id: str) -> tuple[Any, list[Any]]:
    """Prefer `runtime.snapshot()`; degrade to `list_messages` when absent (v1.1)."""
    snapshot = getattr(runtime, "snapshot", None)
    if callable(snapshot):
        try:
            raw = await snapshot(session_id)
        except LookupError:
            raise not_found(f"unknown session {session_id}") from None
        except NotImplementedError:
            raw = None
        except Exception:  # noqa: BLE001 - a half-built core must not break cold start
            log.warning("runtime.snapshot failed; using list_messages", exc_info=True)
            raw = None
        coerced = _coerce_snapshot(raw) if raw is not None else None
        if coerced is not None:
            return coerced
    session = await _session_or_404(runtime, session_id)
    messages = await runtime.list_messages(session_id, limit=SNAPSHOT_LIMIT)
    return session, messages


# --------------------------------------------------------------------- meta
@router.get("/info")
async def info(request: Request) -> dict[str, Any]:
    settings = request.app.state.settings
    return {
        "server_id": settings.server_id(),
        "name": settings.name,
        "version": __version__,
        "protocol": PROTOCOL_VERSION,
        "workspace": str(settings.workspace),
        "capabilities": [
            "sessions",
            "messages",
            "events.replay",
            "permissions",
            "files.tree",
            "files.content",
            "files.diff",
            "pty",
            "file.watch",
            "snapshot",
            "rpc",
            "relay",
            "relay.pairing.hash",
            "relay.rotate_key",
            "mcp",
        ],
        "runtime": request.app.state.runtime_source,
        # Present but null when every connector loaded; a string when
        # ~/.nini/mcp.json is unusable, so the desktop UI can point at the file.
        "mcp_error": getattr(request.app.state.mcp, "error", None),
    }


# --------------------------------------------------------------------- sessions
@router.get("/sessions")
async def list_sessions(request: Request, limit: int = 50) -> dict[str, Any]:
    limit = max(1, min(limit, 500))
    sessions = await runtime_of(request).list_sessions(limit=limit)
    return {"items": [dump(session) for session in sessions]}


@router.post("/sessions", status_code=201)
async def create_session(request: Request, body: CreateSessionIn | None = None) -> dict[str, Any]:
    payload = body or CreateSessionIn()
    cwd = payload.cwd
    if cwd is not None:
        resolved = request.app.state.files.resolve(cwd)
        if not resolved.is_dir():
            raise unprocessable(f"cwd {cwd!r} is not a directory")
        cwd = str(resolved)
    session = await runtime_of(request).create_session(
        title=payload.title or "New session", cwd=cwd, model=payload.model
    )
    return dump(session)


@router.get("/sessions/{session_id}")
async def get_session(request: Request, session_id: str) -> dict[str, Any]:
    session = await _session_or_404(runtime_of(request), session_id)
    return dump(session)


@router.delete("/sessions/{session_id}")
async def delete_session(request: Request, session_id: str) -> dict[str, Any]:
    await _session_or_404(runtime_of(request), session_id)
    await runtime_of(request).delete_session(session_id)
    return {"ok": True, "session_id": session_id}


@router.get("/sessions/{session_id}/messages")
async def list_messages(request: Request, session_id: str, limit: int = 200) -> dict[str, Any]:
    limit = max(1, min(limit, 1000))
    await _session_or_404(runtime_of(request), session_id)
    messages = await runtime_of(request).list_messages(session_id, limit=limit)
    return {"items": [dump(message) for message in messages]}


@router.get("/sessions/{session_id}/snapshot")
async def session_snapshot(request: Request, session_id: str) -> dict[str, Any]:
    """Cold start in one call (v1.1 §11.2): session, messages with parts, last_seq.

    `last_seq` is captured *before* reading state so a client that reconnects with
    `?since=last_seq` can only see duplicates (dedupe by seq), never gaps.
    """
    state = request.app.state
    last_seq = state.stream.seq
    session, messages = await _snapshot_state(state.runtime, session_id)
    return {
        "session": dump(session),
        "messages": [dump(message) for message in messages],
        "last_seq": last_seq,
    }


@router.post("/sessions/{session_id}/prompt")
async def prompt(request: Request, session_id: str, body: PromptIn) -> dict[str, Any]:
    if not body.text.strip():
        raise unprocessable("prompt text must not be empty")
    await _session_or_404(runtime_of(request), session_id)
    message_id = await runtime_of(request).prompt(
        session_id, body.text, attachments=body.attachments
    )
    return {"session": session_id, "message_id": message_id}


@router.post("/sessions/{session_id}/abort")
async def abort(request: Request, session_id: str) -> dict[str, Any]:
    await _session_or_404(runtime_of(request), session_id)
    await runtime_of(request).abort(session_id)
    return {"ok": True, "session_id": session_id}


# --------------------------------------------------------------------- permissions
@router.post("/permissions/{request_id}")
async def resolve_permission(
    request: Request, request_id: str, body: PermissionIn
) -> dict[str, Any]:
    try:
        await _resolve_permission(runtime_of(request), request_id, body.decision, body.by)
    except (LookupError, KeyError):
        raise not_found(f"unknown permission request {request_id}") from None
    return {"ok": True, "request_id": request_id, "decision": body.decision}


# --------------------------------------------------------------------- files
@router.get("/files/tree")
async def file_tree(request: Request, path: str = ".", depth: int = 2) -> dict[str, Any]:
    return request.app.state.files.tree(path, depth=depth)


@router.get("/files/content")
async def file_content(request: Request, path: str) -> dict[str, Any]:
    return request.app.state.files.read(path)


@router.put("/files/content")
async def write_file(request: Request, body: WriteFileIn) -> dict[str, Any]:
    return request.app.state.files.write(body.path, body.content, body.expected_hash)


@router.get("/files/diff")
async def file_diff(request: Request, path: str = ".") -> dict[str, Any]:
    return request.app.state.files.diff(path)


# --------------------------------------------------------------------- pty
@router.post("/pty")
async def create_pty(request: Request, body: PtyIn | None = None) -> dict[str, Any]:
    payload = body or PtyIn()
    handle = await request.app.state.pty.create(
        cwd=payload.cwd, cols=payload.cols, rows=payload.rows
    )
    return {
        "pty_id": handle.id,
        "pid": handle.pid,
        "cwd": handle.cwd,
        "cols": handle.cols,
        "rows": handle.rows,
    }


# --------------------------------------------------------------------- relay
class PairIn(BaseModel):
    ttl: float | None = Field(default=None, gt=0, le=3600)
    # One code onboards CLI + web + mobile, so service-level pairing is multi-use
    # by default (contract §16 allows `single_use=false`; the relay default stays
    # true when the field is absent).
    single_use: bool = False


@router.post("/relay/pair")
async def relay_pair(request: Request, body: PairIn | None = None) -> dict[str, Any]:
    """Mint a 10-char pairing code here and register its hash with the relay (§16)."""
    payload = body or PairIn()
    relay = request.app.state.relay
    try:
        return await relay.request_pair(ttl=payload.ttl, single_use=payload.single_use)
    except RelayOffline as exc:
        raise ApiError(503, "relay_offline", str(exc)) from None
    except RelayError as exc:
        raise ApiError(502, "relay_error", str(exc)) from None


@router.post("/relay/rotate-key")
async def relay_rotate_key(request: Request) -> dict[str, Any]:
    """Rotate the machine key, persist it and redial the relay (contract §19)."""
    relay = request.app.state.relay
    try:
        return await relay.rotate_key()
    except RelayOffline as exc:
        raise ApiError(503, "relay_offline", str(exc)) from None
    except RelayError as exc:
        raise ApiError(502, "relay_error", str(exc)) from None


@router.get("/relay/status")
async def relay_status(request: Request) -> dict[str, Any]:
    return request.app.state.relay.status()
