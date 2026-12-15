"""Add and remove ACP agents over HTTP (``agents.manage``).

The desktop 「＋ 添加 Agent」 picker needs three things the daemon did not have:

* ``GET    /api/agents/presets`` — the two preset cards, with availability and a
  pending login link when the agent is already configured;
* ``POST   /api/agents``        — write one ``[[runtime.agents]]`` block (a preset
  or a fully custom command) and optionally restart the daemon;
* ``DELETE /api/agents/{id}``   — drop that block again.

No read/write logic lives here: `nini_adapter.agents_config` is the one shared
writer the CLI (``nini agent add``) also uses — backup, atomic write, tomllib
validation and comment preservation all come from it. This module only:

1. validates the request (id charset, argv shape, absolute cwd, bounded token
   lengths) so nothing but the documented fields can reach the file;
2. maps `AgentConfigError` onto the contract's status codes;
3. forwards ``restart:true`` to the existing detached-helper restart path
   (:func:`nini_service.restart_api.schedule_restart`) **without** waiting — the
   answer goes out first and the process stops ~0.4 s later;
4. records one ``agent.added`` / ``agent.removed`` event carrying the id only
   (never the command line).

The whole surface is gated on `agents.manage`: a daemon that cannot write its
own ``config.toml`` (the in-repo stub, a remote proxy, a read-only directory)
answers ``501 agents_manage_unsupported`` and does not advertise the bit, so a
client never renders a button that would fail at click time.
"""

from __future__ import annotations

import inspect
import logging
import os
import shlex
from dataclasses import replace
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from nini_adapter.agents_config import (
    AGENT_ID_RE,
    AgentConfigError,
    AgentPreset,
    add_agent,
    list_presets,
    opencode_preset,
    remove_agent,
    resolve_bridge,
    resolve_config_path,
    workbuddy_preset,
)
from pydantic import BaseModel

from nini_service.errors import ApiError
from nini_service.restart_api import schedule_restart

log = logging.getLogger("nini_service.agents_api")

router = APIRouter(prefix="/api")

#: Advertised in ``GET /api/info.capabilities``; the UI renders the picker only
#: when this bit is present **and** ``GET /api/agents/presets`` answered 200.
AGENTS_MANAGE_CAPABILITY = "agents.manage"

#: The presets a client may name in ``POST /api/agents {"preset": ...}``.
PRESET_IDS = ("workbuddy", "opencode")

#: One argv token may not be longer than this (a config file is not a payload
#: dump). Keeps a hostile client from writing a multi-megabyte command line.
MAX_COMMAND_TOKEN = 4096
#: An agent id is a file-level key; the shared writer already restricts the
#: charset, this only bounds the length.
MAX_AGENT_ID = 128

#: `AgentConfigError` codes where the **request** is what has to change: a
#: reserved or malformed id, an unknown preset, a binary that is not installed,
#: or a configured entry that is not a standard block a client can delete.
#: Resending a corrected request works, so these are 4xx. Every other writer code
#: is disk/IO or a corrupt local ``config.toml`` — retrying cannot help — so it
#: stays 500 ``config_write_failed``.
CLIENT_FIXABLE_CODES = frozenset(
    {"invalid_id", "unknown_preset", "missing_binary", "workbuddy_not_found", "core_agent_reserved"}
)
#: `core_agent_reserved` gets a route-authored sentence: the shared writer's own
#: message is fine, but this is the one code whose "why" a desktop user reads.
CORE_RESERVED_MESSAGE = "nini 是内置 core 引擎（保留 id），不能通过该接口添加"

#: Runtime sources that read their agents from ``$NINI_HOME/config.toml``. The
#: in-repo stub and a remote proxy (agent reached over the network, no local
#: config to edit) are excluded; ``injected`` is what a test daemon reports when
#: a real ``SqliteRuntime`` is handed to ``create_app``.
MANAGEABLE_SOURCES = frozenset({"nini_core", "adapter", "injected"})


class AddAgentIn(BaseModel):
    """Body of ``POST /api/agents`` — a preset or one fully custom agent.

    Everything is validated by hand in :func:`_build_preset`, not by pydantic, so
    the documented ``422 bad_request`` (with a readable message) is what a client
    gets instead of pydantic's generic ``validation_error``.
    """

    #: ``"workbuddy"`` / ``"opencode"``; wins over the custom fields.
    preset: str | None = None
    id: str | None = None
    name: str | None = None
    #: A shell-ish command line (``"x --acp"``) or a ready argv array.
    command: Any = None
    cwd: str | None = None
    handshake_timeout: float | None = None
    request_timeout: float | None = None
    #: Restart the daemon so it picks the new block up (default: no).
    restart: bool = False
    #: Replace an existing block with the same id instead of answering 409.
    force: bool = False
    #: T1241: pass ``--auto-approve`` to the opencode HTTP adapter so an
    #: unattended install does not stall on its first ask. Defaults to false
    #: (T1210's ask-by-default stays the shipped behaviour).
    auto_approve: bool = False


# ------------------------------------------------------------------- capability


def config_parent_writable(config_path: Path) -> bool:
    """Whether the directory holding *config_path* would accept a write.

    An existing ``config.toml`` must itself be writable; otherwise the nearest
    existing ancestor directory has to be (``workspaces/<active>/`` may not exist
    yet — the writer creates it, so the check walks up instead of guessing).
    """
    path = Path(config_path)
    if path.exists():
        return path.is_file() and os.access(path, os.W_OK)
    for parent in (path.parent, *path.parent.parents):
        if parent.exists():
            return parent.is_dir() and os.access(parent, os.W_OK | os.X_OK)
    return False


def _is_remote_proxy(runtime: Any) -> bool:
    """A runtime that dials an agent over the network owns no local config.

    ``RemoteRuntime`` for a ``ws`` transport is the "remote proxy" case: the
    ``config.toml`` on this machine is not what defines the agent, so writing a
    block here would change nothing until someone edits the remote host.
    """
    if getattr(runtime, "registry", None) is not None:
        return False
    spec = getattr(runtime, "spec", None)
    return spec is not None and getattr(spec, "transport", None) == "ws"


def agents_manage_supported(request: Request) -> bool:
    """Whether this daemon can honestly offer ``agents.manage``.

    Requires a runtime that reads its agents from the local ``config.toml``
    (core or adapter, not the stub, not a remote proxy) **and** a config path we
    may write. The capability bit and the routes use this one predicate so they
    can never disagree.
    """
    state = request.app.state
    source = getattr(state, "runtime_source", "stub")
    if source not in MANAGEABLE_SOURCES:
        return False
    if _is_remote_proxy(getattr(state, "runtime", None)):
        return False
    settings = state.settings
    return config_parent_writable(resolve_config_path(settings.home))


def _require_manageable(request: Request) -> None:
    if not agents_manage_supported(request):
        raise ApiError(
            501,
            "agents_manage_unsupported",
            "this daemon cannot write its agent config (stub runtime, remote proxy "
            "or a read-only config directory)",
        )


# -------------------------------------------------------------------- the cards


def _auth_block(pending: Any) -> dict[str, Any] | None:
    if not isinstance(pending, dict) or pending.get("required") is not True:
        return None
    url = pending.get("url")
    if not isinstance(url, str) or not url.strip():
        return None
    return {
        "required": True,
        "url": url,
        "method": pending.get("method"),
        "provider": pending.get("provider"),
    }


async def _catalogue(request: Request) -> dict[str, dict[str, Any]]:
    """Configured agents by id, exactly as ``GET /api/agents`` reports them.

    Reused (not re-derived) so "already configured" in the presets answer means
    the same thing it means in the picker's list.
    """
    runtime = getattr(request.app.state, "runtime", None)
    payload: Any = None
    registry = getattr(runtime, "registry", None)
    if registry is not None:
        try:
            payload = registry.describe()
        except Exception:  # noqa: BLE001 - a card list must never 500
            log.warning("registry.describe failed while listing presets", exc_info=True)
    if not isinstance(payload, dict):
        getter = getattr(runtime, "agents", None)
        if callable(getter):
            try:
                result = getter()
                if inspect.isawaitable(result):
                    result = await result
                payload = result if isinstance(result, dict) else None
            except Exception:  # noqa: BLE001
                log.warning("runtime.agents failed while listing presets", exc_info=True)
    rows: dict[str, dict[str, Any]] = {}
    items = payload.get("items") if isinstance(payload, dict) else None
    for row in items or []:
        if isinstance(row, dict) and isinstance(row.get("id"), str):
            rows[row["id"]] = row
    return rows


async def _pending_auth(request: Request, agent_id: str) -> dict[str, Any] | None:
    """The login an already-configured agent announced (router-owned event)."""
    runtime = getattr(request.app.state, "runtime", None)
    probe = getattr(runtime, "auth_pending", None)
    if not callable(probe):
        return None
    try:
        return probe(agent_id)
    except Exception:  # noqa: BLE001 - a card must not fail on an auth read
        log.warning("auth_pending(%s) failed", agent_id, exc_info=True)
        return None


@router.get("/agents/presets")
async def agent_presets(request: Request) -> dict[str, Any]:
    """Preset cards for the picker (ADR-0006 selector + ``agents.manage``).

    200 always when the daemon supports management (the frontend treats a 404 as
    "old daemon"); ``501 agents_manage_unsupported`` otherwise. Availability,
    ``detail`` and ``how_to_fix`` are whatever the shared module computed — this
    route only adds ``preset`` and the pending-login ``auth`` block.
    """
    _require_manageable(request)
    settings = request.app.state.settings
    catalogue = await _catalogue(request)
    items: list[dict[str, Any]] = []
    for card in list_presets(settings.home):
        agent_id = str(card.get("id"))
        existing = catalogue.get(agent_id)
        auth = None
        if existing is not None:
            auth = _auth_block(existing.get("auth")) or _auth_block(
                await _pending_auth(request, agent_id)
            )
        items.append({**card, "preset": True, "auth": auth})
    return {"items": items}


# ---------------------------------------------------------------- add / remove


def _unprocessable(message: str) -> ApiError:
    return ApiError(422, "bad_request", message)


def _cwd_of(raw: str | None, settings: Any) -> str:
    """Requested working directory, defaulting to the daemon's workspace."""
    if raw is None or not str(raw).strip():
        return str(settings.workspace)
    candidate = Path(str(raw)).expanduser()
    if not candidate.is_absolute():
        raise _unprocessable("cwd: 必须是绝对路径")
    try:
        return str(candidate.resolve())
    except (OSError, RuntimeError) as exc:
        raise _unprocessable(f"cwd: 无法解析 {raw!r}：{exc}") from None


def _timeout_of(raw: float | None, label: str, default: float) -> float:
    if raw is None:
        return default
    value = float(raw)  # pydantic already guaranteed a number
    if value <= 0:
        raise _unprocessable(f"{label}: 必须是正数")
    return value


def _parse_command(raw: Any) -> list[str]:
    """``"x --acp"`` or ``["x", "--acp"]`` → a validated argv (empty rejected)."""
    if isinstance(raw, str):
        try:
            parts: list[str] = shlex.split(raw)
        except ValueError as exc:
            raise _unprocessable(f"command: 无法解析（{exc}）") from None
    elif isinstance(raw, list):
        parts = list(raw)
    else:
        raise _unprocessable("command: 需要字符串或字符串数组")
    if not parts:
        raise _unprocessable("command: 不能为空")
    tokens: list[str] = []
    for part in parts:
        if not isinstance(part, str):
            raise _unprocessable("command: 每个元素都必须是字符串")
        if not part.strip():
            raise _unprocessable("command: 不能包含空字符串")
        if len(part) > MAX_COMMAND_TOKEN:
            raise _unprocessable(f"command: 单个参数不能超过 {MAX_COMMAND_TOKEN} 字符")
        tokens.append(part)
    return tokens


def _validate_id(raw: str) -> str:
    agent_id = raw.strip()
    if not agent_id:
        raise _unprocessable("id: 必填（自定义 agent 需要一个 id）")
    if len(agent_id) > MAX_AGENT_ID:
        raise _unprocessable(f"id: 不能超过 {MAX_AGENT_ID} 字符")
    if not AGENT_ID_RE.match(agent_id):
        raise _unprocessable("id: 只允许字母、数字、'.'、'_'、'-'（且以字母或数字开头）")
    return agent_id


def _map_config_error(exc: AgentConfigError, *, removing: bool = False) -> ApiError:
    """`AgentConfigError.code` → the documented HTTP status.

    Only :data:`CLIENT_FIXABLE_CODES` are 4xx (the body/id is wrong and resending
    a corrected one works); a disk/IO failure or a corrupt local config is 5xx,
    because no client change can fix it.
    """
    if exc.code == "agent_exists":
        return ApiError(409, "agent_exists", exc.message)
    if exc.code in CLIENT_FIXABLE_CODES:
        message = CORE_RESERVED_MESSAGE if exc.code == "core_agent_reserved" else exc.message
        return ApiError(422, "bad_request", message)
    if removing and exc.code == "agent_not_removable":
        return ApiError(422, "bad_request", exc.message)
    log.warning("agent config write failed (%s): %s", exc.code, exc.message)
    return ApiError(500, "config_write_failed", exc.message)


def _build_preset(body: AddAgentIn, settings: Any) -> AgentPreset:
    preset_id = (body.preset or "").strip()
    cwd = _cwd_of(body.cwd, settings)
    if preset_id:
        if preset_id not in PRESET_IDS:
            raise _unprocessable(f"preset: 未知预设 {preset_id!r}（可选：{', '.join(PRESET_IDS)}）")
        if body.auto_approve and preset_id != "opencode":
            # T1241: only the opencode HTTP adapter defines `--auto-approve`; a
            # silent no-op on another preset would be worse than a clear 422.
            raise _unprocessable("auto_approve: only the opencode preset supports --auto-approve")
        try:
            built = (
                workbuddy_preset(settings.home, cwd=cwd)
                if preset_id == "workbuddy"
                else opencode_preset(cwd=cwd)
            )
        except AgentConfigError as exc:
            raise _map_config_error(exc) from None
        if body.auto_approve:
            built = replace(built, command=[*built.command, "--auto-approve"])
        return replace(
            built,
            handshake_timeout=_timeout_of(
                body.handshake_timeout, "handshake_timeout", built.handshake_timeout
            ),
            request_timeout=_timeout_of(
                body.request_timeout, "request_timeout", built.request_timeout
            ),
        )

    if body.auto_approve:
        raise _unprocessable("auto_approve: only the opencode preset supports --auto-approve")
    agent_id = _validate_id(body.id or "")
    argv = _parse_command(body.command)
    try:
        bridge = resolve_bridge()
    except AgentConfigError as exc:
        raise _map_config_error(exc) from None
    return AgentPreset(
        id=agent_id,
        name=(body.name or "").strip() or agent_id,
        # A custom ``command`` is the agent's own line (``codebuddy --acp``); it
        # still goes through the bridge, exactly like ``nini agent add``, so the
        # daemon speaks the adapter protocol to it.
        command=[bridge, "--acp-command", shlex.join(argv)],
        cwd=cwd,
        handshake_timeout=_timeout_of(body.handshake_timeout, "handshake_timeout", 60.0),
        request_timeout=_timeout_of(body.request_timeout, "request_timeout", 180.0),
    )


async def _record(request: Request, event: str, agent_id: str) -> None:
    """One best-effort ``agent.added`` / ``agent.removed`` event (id only)."""
    stream = getattr(request.app.state, "stream", None)
    if stream is None or not hasattr(stream, "publish"):
        return
    try:
        await stream.publish(event, None, {"id": agent_id})
    except Exception:  # noqa: BLE001 - an audit event must not fail the write
        log.warning("could not publish %s for %s", event, agent_id, exc_info=True)


def _restart_now(request: Request, *, wanted: bool) -> bool:
    """Hand the restart to the detached-helper path; the answer goes out first.

    ``schedule_restart`` records the parameters, spawns the helper and schedules
    this process's graceful stop for ~0.4 s later — it never blocks on the
    restart. A refusal (one restart already in progress) only means "the write
    landed but the daemon will not bounce yet", so it must not turn the add into
    an error the client would read as "nothing was written".
    """
    if not wanted:
        return False
    try:
        schedule_restart(request.app.state.settings)
    except ApiError as exc:
        log.warning("agent change written but restart refused: %s", exc.message)
        return False
    return True


@router.post("/agents", status_code=201)
async def add_agent_route(request: Request, body: AddAgentIn) -> dict[str, Any]:
    """Write one ``[[runtime.agents]]`` block (preset or custom)."""
    _require_manageable(request)
    settings = request.app.state.settings
    preset = _build_preset(body, settings)
    config_path = resolve_config_path(settings.home)
    try:
        add_agent(config_path, preset, force=body.force)
    except AgentConfigError as exc:
        raise _map_config_error(exc) from None
    await _record(request, "agent.added", preset.id)
    restarting = _restart_now(request, wanted=body.restart)
    return {
        "agent": {"id": preset.id, "name": preset.name, "command": list(preset.command)},
        "restarting": restarting,
    }


@router.delete("/agents/{agent_id}")
async def remove_agent_route(
    request: Request, agent_id: str, restart: bool = False
) -> dict[str, Any]:
    """Remove one ``[[runtime.agents]]`` block; ``404`` when it is not there."""
    _require_manageable(request)
    settings = request.app.state.settings
    if not agent_id.strip():
        raise _unprocessable("agent id 不能为空")
    config_path = resolve_config_path(settings.home)
    try:
        removed = remove_agent(config_path, agent_id)
    except AgentConfigError as exc:
        raise _map_config_error(exc, removing=True) from None
    if not removed:
        raise ApiError(404, "agent_not_found", f"agent {agent_id!r} 不在 {config_path}")
    await _record(request, "agent.removed", agent_id)
    restarting = _restart_now(request, wanted=restart)
    return {"removed": True, "restarting": restarting}


__all__ = [
    "AGENTS_MANAGE_CAPABILITY",
    "AddAgentIn",
    "agents_manage_supported",
    "config_parent_writable",
    "router",
]
