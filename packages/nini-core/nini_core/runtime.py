"""Default :class:`nini_core.api.Runtime` implementation (sqlite backed).

``SqliteRuntime`` is what ``apps/nini-service`` instantiates. Everything the
service needs from the engine is reachable through the contract methods; the
extras below are additive and optional:

======================  =====================================================
``workspace``           absolute workspace root (also reported by ``info()``)
``latest_seq``          current event sequence (useful for ``resync.required``)
``list_parts(mid)``     parts of one message (contract has no REST for this)
``page_sessions()``     one keyset page + `has_more` + resume cursor (REST list)
``info()``              ``server.hello`` payload for the WS layer
``pending_permissions`` pending approval rows (debug / CLI listing)
======================  =====================================================
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
from collections.abc import AsyncIterator, Sequence
from datetime import timedelta
from pathlib import Path
from typing import Any

from ._compat import (
    build_message,
    build_part,
    build_session,
    iso_now,
    new_id,
    now,
)
from .agent import DEFAULT_MAX_ITERATIONS, Agent
from .bus import EventBus
from .context import (
    DEFAULT_CONTEXT_CHARS,
    DEFAULT_CONTEXT_MESSAGES,
    DEFAULT_TOOL_ARGUMENTS_CHARS,
    DEFAULT_TOOL_OUTPUT_CHARS,
)
from .errors import NiniError, PermissionNotFound, SessionBusy, SessionNotFound, SkillNotFound
from .mcp.config import McpConfigError
from .mcp.manager import McpManager
from .permission import PermissionManager, normalize_decision
from .provider import provider_from_env
from .provider.base import Provider
from .skills import Skill, expand_skills, load_skills, referenced_skills
from .store import SessionBefore, SessionCursor, SqliteStore, Store
from .tools import DEFAULT_BASH_TIMEOUT, DEFAULT_MAX_OUTPUT, ToolRegistry, default_tools

log = logging.getLogger("nini_core.runtime")

DEFAULT_DB_PATH = "~/.nini/nini.db"
RUNTIME_VERSION = "0.1.0"
SNAPSHOT_MESSAGE_LIMIT = 1000
PROMPT_KEY_TTL_SECONDS = 24 * 3600
"""How long a ``client_request_id`` keeps answering with the same message.

24 h is the contract's retry window: a client that lost the response (timeout,
app killed, laptop closed) may retry for a day and still get the original
``message_id`` instead of a second user message.
"""
PROMPT_KEY_MAX_LENGTH = 200
"""Reject absurd keys at the edge; anything a UUID/ULID needs fits easily."""

MAX_ITERATIONS_ENV = "NINI_MAX_ITERATIONS"
"""Contract §24: overrides the 32 tool-round default for one environment."""


def resolve_max_iterations(value: int | None = None) -> int:
    """Explicit argument > ``NINI_MAX_ITERATIONS`` > :data:`DEFAULT_MAX_ITERATIONS`.

    A malformed env value is logged and ignored: a typo in a shell profile must
    not stop the daemon (or change the budget silently to something absurd).
    """
    if value is None:
        raw = os.environ.get(MAX_ITERATIONS_ENV)
        if raw is not None and str(raw).strip():
            try:
                value = int(str(raw).strip())
            except ValueError:
                log.warning(
                    "ignoring %s=%r (not an integer), using the default", MAX_ITERATIONS_ENV, raw
                )
                value = None
    if value is None:
        return DEFAULT_MAX_ITERATIONS
    return max(int(value), 1)


CAPABILITIES = [
    "sessions",
    "messages",
    "prompt",
    "prompt.idempotency",
    "abort",
    "permissions",
    "permission.scope",
    "events.replay",
    "tools",
]


def _json(model: Any) -> dict[str, Any]:
    return model.model_dump(mode="json")


def _attachment_dict(attachment: Any) -> dict[str, Any]:
    if isinstance(attachment, dict):
        return dict(attachment)
    dump = getattr(attachment, "model_dump", None)
    if callable(dump):
        return dump(mode="json")
    return {"value": attachment}


def _prompt_key(client_request_id: str | None) -> str | None:
    """Normalise the idempotency key; blank means "no idempotency"."""
    if client_request_id is None:
        return None
    if not isinstance(client_request_id, str):
        raise NiniError("client_request_id must be a string", code="bad_request")
    key = client_request_id.strip()
    if not key:
        return None
    if len(key) > PROMPT_KEY_MAX_LENGTH:
        raise NiniError(
            f"client_request_id is longer than {PROMPT_KEY_MAX_LENGTH} characters",
            code="bad_request",
        )
    return key


def _prompt_body_hash(text: str, attachments: list[dict[str, Any]]) -> str:
    """Fingerprint of the prompt body, so a key cannot be reused for other text.

    A retry is byte-identical by definition; a *different* body on the same key
    would make the server answer "already sent" for something never sent, which
    is a silent data loss. Order-insensitive on attachments (they are a list, so
    the list order is part of the payload) and independent of timestamps/ids.
    """
    payload = json.dumps(
        {"text": text, "attachments": attachments},
        ensure_ascii=False,
        sort_keys=True,
        default=str,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


class RuntimeBase:
    """Storage-agnostic engine wiring. Subclasses only choose a store/provider."""

    def __init__(
        self,
        store: Store,
        *,
        workspace: Path | str | None = None,
        provider: Provider | None = None,
        model: str | None = None,
        system_prompt: str | None = None,
        server_name: str = "nini",
        server_id: str | None = None,
        version: str = RUNTIME_VERSION,
        replay_limit: int = 5000,
        queue_size: int = 1000,
        permission_timeout: float = 120.0,
        auto_allow: set[str] | frozenset[str] | None = None,
        bash_timeout: float = DEFAULT_BASH_TIMEOUT,
        max_output: int = DEFAULT_MAX_OUTPUT,
        max_iterations: int | None = None,
        context_messages: int = DEFAULT_CONTEXT_MESSAGES,
        context_chars: int = DEFAULT_CONTEXT_CHARS,
        tool_output_chars: int = DEFAULT_TOOL_OUTPUT_CHARS,
        tool_arguments_chars: int = DEFAULT_TOOL_ARGUMENTS_CHARS,
        env: dict[str, str] | None = None,
        mcp_config_path: str | Path | None = None,
        mcp_manager: McpManager | None = None,
        mcp_timeout: float = 30.0,
        skills: Sequence[Skill] | None = None,
        skills_home: str | Path | None = None,
        uploads_dir: str | Path | None = None,
    ) -> None:
        self.workspace = Path(workspace or os.getcwd()).resolve()
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.store = store
        self.name = server_name
        self.server_id = server_id or new_id("srv")
        self.version = version
        self.provider = provider if provider is not None else provider_from_env()
        self.default_model = model or getattr(self.provider, "model", None) or "echo"
        self.bus = EventBus(store, replay_limit=replay_limit, queue_size=queue_size)
        self.max_iterations = resolve_max_iterations(max_iterations)
        self.tools = ToolRegistry(default_tools())
        self.permissions = PermissionManager(
            publish=self.bus.publish,
            persist_created=self._persist_permission,
            persist_resolved=self._persist_decision,
            timeout=permission_timeout,
            auto_allow=auto_allow,
        )
        self.agent = Agent(
            workspace=self.workspace,
            provider=self.provider,
            bus=self.bus,
            store=store,
            permissions=self.permissions,
            tools=self.tools,
            model=self.default_model,
            system_prompt=system_prompt,
            max_iterations=self.max_iterations,
            bash_timeout=bash_timeout,
            max_output=max_output,
            context_messages=context_messages,
            context_chars=context_chars,
            tool_output_chars=tool_output_chars,
            tool_arguments_chars=tool_arguments_chars,
            env=env,
            uploads_dir=uploads_dir,
        )
        self.uploads_dir = self.agent.uploads_dir
        # MCP is opt-in: no config path / manager means the runtime behaves
        # exactly as before (built-in tools only).
        # Skills are read lazily (first prompt / first /api/skills call): a
        # runtime constructed in a test never pays for scanning the user's home.
        self._skills: list[Skill] | None = list(skills) if skills is not None else None
        # Where `<home>/skills` lives for the lazy scan. The daemon passes its
        # own settings.home so `@skill:` expansion and `GET /api/skills` always
        # read the same directory (even with `--home`).
        self.skills_home = Path(skills_home).expanduser() if skills_home else None
        self.mcp: McpManager | None = None
        self.mcp_error: str | None = None
        if mcp_manager is not None:
            mcp_manager.bind(self.tools, self.permissions)
            self.mcp = mcp_manager
        elif mcp_config_path is not None or os.environ.get("NINI_MCP_CONFIG"):
            try:
                self.mcp = McpManager.from_file(
                    mcp_config_path,
                    registry=self.tools,
                    permissions=self.permissions,
                    timeout=mcp_timeout,
                )
            except McpConfigError as exc:
                # A corrupt connector file must not prevent Nini from starting;
                # the desktop app surfaces ``mcp_error`` and lets the user fix it.
                log.warning("MCP config rejected, connectors disabled: %s", exc)
                self.mcp_error = str(exc)
        self._started = False

    # -- permission persistence hooks -------------------------------------
    async def _persist_permission(self, row: dict[str, Any]) -> None:
        await self.store.insert_permission(row)

    async def _persist_decision(self, request_id: str, decision: str, by: str) -> None:
        await self.store.resolve_permission(request_id, decision, by, iso_now())

    # -- lifecycle ---------------------------------------------------------
    async def start(self) -> None:
        if self._started:
            return
        await self.store.open()
        await self.bus.start()
        if self.mcp is not None:
            # A broken connector is reported in ``mcp.status()``; it must not
            # prevent the runtime (and the built-in tools) from starting.
            await self.mcp.start_all()
        self._started = True

    async def stop(self) -> None:
        await self.agent.stop()
        if self.mcp is not None:
            await self.mcp.stop_all()
        await self.bus.stop()
        await self.store.close()
        close = getattr(self.provider, "aclose", None)
        if close is not None:
            await close()
        self._started = False

    async def __aenter__(self) -> RuntimeBase:
        await self.start()
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.stop()

    # -- info --------------------------------------------------------------
    def info(self) -> dict[str, Any]:
        provider = getattr(self, "provider", None)
        return {
            "server_id": self.server_id,
            "name": self.name,
            "version": self.version,
            "protocol": 1,
            "workspace": str(self.workspace),
            "capabilities": list(CAPABILITIES),
            "model": getattr(provider, "model", None) or self.default_model,
            "model_source": getattr(provider, "source", "echo"),
            "provider_id": getattr(provider, "provider_id", None),
            # Bounded-context observability: stats of the last transcript
            # assembly plus the configured limits (`nini_core.context`).
            "context": self.agent.context_info(),
            # Contract §24: how many tool rounds one turn gets (`NINI_MAX_ITERATIONS`).
            "max_iterations": self.max_iterations,
        }

    def set_default_model(self, ref: str) -> dict[str, Any]:
        """Point *new* sessions at ``provider/model`` without a restart.

        The catalogue is re-read from ``providers.json`` (so a daemon started
        before the user imported endpoints can still switch), the provider
        instance is rebuilt, and ``default_model`` is updated. Sessions already
        in the store keep the ``model`` string recorded on their row — this
        method never rewrites them.

        Raises :class:`~nini_core.errors.NiniError` with a machine code the
        service maps to 422 (``invalid_model_ref`` / ``provider_not_found`` /
        ``model_not_found`` / ``provider_incomplete``).
        """
        from .errors import NiniError
        from .provider.openai import OpenAICompatProvider
        from .providers import ProviderConfigError, load, split_model_ref

        try:
            provider_id, model_id = split_model_ref(ref)
        except ProviderConfigError as exc:
            raise NiniError(str(exc), code="invalid_model_ref") from exc

        config = load()
        entry = config.providers.get(provider_id)
        if entry is None:
            raise NiniError(
                f"unknown provider {provider_id!r} in providers.json",
                code="provider_not_found",
            )
        if not entry.base_url:
            raise NiniError(f"provider {provider_id!r} has no base_url", code="provider_incomplete")
        if entry.models and entry.model(model_id) is None:
            raise NiniError(
                f"provider {provider_id!r} does not list model {model_id!r}",
                code="model_not_found",
            )

        api_key = entry.api_key
        if not api_key and entry.api_key_env:
            api_key = (os.environ.get(entry.api_key_env) or "").strip() or None

        replacement = OpenAICompatProvider(
            base_url=entry.base_url,
            api_key=api_key or "",
            model=model_id,
        )
        replacement.source = "file"
        replacement.provider_id = provider_id

        previous = getattr(self, "provider", None)
        self.provider = replacement
        self.default_model = ref
        self.agent.provider = replacement
        self.agent.model = ref

        close = getattr(previous, "aclose", None)
        if callable(close) and previous is not replacement:
            try:
                asyncio.get_running_loop().create_task(close())
            except RuntimeError:  # sync caller (tests): nobody to await the close
                pass
        return self.info()

    @property
    def latest_seq(self) -> int:
        return self.bus.latest_seq

    # -- sessions ----------------------------------------------------------
    async def list_sessions(self, limit: int = 50) -> list[Any]:
        rows = await self.store.list_sessions(limit)
        return [build_session(row) for row in rows]

    async def page_sessions(
        self, limit: int = 50, before: SessionBefore | None = None
    ) -> tuple[list[Any], bool, SessionCursor | None]:
        """One page of sessions plus the cursor the next page resumes from.

        Additive (non-contract) extension used by ``GET /api/sessions`` for
        keyset pagination. Returns ``(sessions, has_more, next_cursor)`` where
        `next_cursor` is the raw ``(updated_at, id)`` of the last returned row —
        the service base64url-encodes it into the opaque `before` token. Both
        values are storage strings, so the cursor compares exactly against the
        column (the wire timestamp is millisecond-truncated and must not be
        used to resume). A bare `datetime` is the legacy `?before=<updated_at>`
        form (no id to break ties, see :data:`nini_core.store.SessionBefore`).
        """
        rows, has_more = await self.store.list_sessions_page(limit, before)
        cursor = (str(rows[-1].get("updated_at") or ""), str(rows[-1]["id"])) if rows else None
        return [build_session(row) for row in rows], has_more, cursor

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Any:
        directory = self._resolve_cwd(cwd)
        stamp = iso_now()
        row = {
            "id": new_id("ses"),
            "title": (title or "New session").strip() or "New session",
            "cwd": str(directory),
            "model": model or self.default_model,
            "status": "idle",
            "created_at": stamp,
            "updated_at": stamp,
        }
        await self.store.insert_session(row)
        await self.bus.publish("session.created", row["id"], {"session": _json(build_session(row))})
        return build_session(row)

    async def get_session(self, session_id: str) -> Any:
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        return build_session(row)

    async def delete_session(self, session_id: str) -> None:
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        await self.agent.abort(session_id, wait=True, timeout=5.0)
        # Contract §23: session scopes die with the session.
        self.permissions.clear_session(session_id)
        await self.store.delete_session(session_id)
        await self.bus.publish("session.deleted", session_id, {"session_id": session_id})

    async def list_messages(self, session_id: str, limit: int = 200) -> list[Any]:
        if await self.store.get_session(session_id) is None:
            raise SessionNotFound(session_id)
        return await self._messages_with_parts(session_id, limit)

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        """Cold-start payload (contract v1.1 §11.2).

        ``{"session": Session, "messages": [Message with parts], "last_seq": int}``
        — ``last_seq`` is the bus' current maximum, so the client can immediately
        open ``/ws?since=last_seq``.
        """
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        messages = await self._messages_with_parts(session_id, SNAPSHOT_MESSAGE_LIMIT)
        return {
            "session": build_session(row),
            "messages": messages,
            "last_seq": self.bus.latest_seq,
        }

    async def _messages_with_parts(self, session_id: str, limit: int) -> list[Any]:
        rows = await self.store.list_messages(session_id, limit)
        grouped: dict[str, list[dict[str, Any]]] = {}
        # Only the parts of the messages on this page are needed; reading every
        # part of the session was the dominant cost of a 50-message snapshot on
        # sessions with thousands of messages.
        parts = await self.store.list_parts_for_messages([row["id"] for row in rows])
        for part in parts:
            grouped.setdefault(part["message_id"], []).append(part)
        for items in grouped.values():
            items.sort(key=lambda item: int(item.get("idx") or 0))
        return [
            build_message(
                row,
                parts=[_json(build_part(part)) for part in grouped.get(row["id"], [])],
            )
            for row in rows
        ]

    async def list_parts(self, message_id: str) -> list[Any]:
        return [build_part(row) for row in await self.store.list_parts(message_id)]

    # -- skills ------------------------------------------------------------
    @property
    def skills(self) -> list[Skill]:
        """Installed skills (lazy scan of ``<home>/skills`` + opencode source)."""

        if self._skills is None:
            self._skills = load_skills(home=self.skills_home)
        return self._skills

    def reload_skills(self) -> list[Skill]:
        """Re-scan both sources (a skill installed mid-session shows up)."""

        self._skills = load_skills(home=self.skills_home)
        return self._skills

    # -- prompt / abort ----------------------------------------------------
    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict] | None = None,
        *,
        client_request_id: str | None = None,
    ) -> str:
        """Create one user message and start the turn. Returns the message id.

        **Idempotent when ``client_request_id`` is given** (backend for
        ``POST /api/sessions/{id}/prompt``): the first call in the 24 h window
        wins, every later call with the same key gets the same ``message_id``
        and neither inserts a message nor starts an agent. The guarantee is the
        store's primary key ``(session, key)``, not a process-local dict, so it
        survives a restart and two concurrent requests (see
        :meth:`Store.claim_prompt_key`).

        Order matters: the session and text are validated first (a bad request
        never burns the key), then the key is claimed, and only a *fresh* claim
        goes on to hit the busy check. A retry of an in-flight prompt therefore
        answers with the original id instead of a spurious 409.
        """
        if await self.store.get_session(session_id) is None:
            raise SessionNotFound(session_id)
        if not isinstance(text, str) or not text.strip():
            raise NiniError("prompt text must not be empty", code="bad_request")
        # `@skill:<name>` is expanded once, here: the body becomes a turn-scoped
        # system append (never stored, never replayed). An unknown name fails
        # the request with 400 skill_not_found *before* anything is persisted.
        skill_append = None
        if referenced_skills(text):
            # The scan itself is lazy: a prompt without `@skill:` never reads
            # the skills directory at all.
            try:
                skill_append = expand_skills(text, self.skills)
            except SkillNotFound:
                raise
        key = _prompt_key(client_request_id)
        normalized_attachments = [_attachment_dict(item) for item in attachments or []]
        message_id = new_id("msg")
        if key is not None:
            claimed_at = now()
            message_id, created = await self.store.claim_prompt_key(
                session=session_id,
                key=key,
                message_id=message_id,
                body_hash=_prompt_body_hash(text, normalized_attachments),
                created_at=claimed_at.isoformat(),
                expires_at=(claimed_at + timedelta(seconds=PROMPT_KEY_TTL_SECONDS)).isoformat(),
            )
            if not created:
                log.debug("prompt %s/%s replayed as %s", session_id, key, message_id)
                return message_id
        try:
            if self.agent.is_running(session_id):
                info = self.agent.running_info(session_id)
                raise SessionBusy(session_id, running_ms=int(info.get("running_ms") or 0))
            message = {
                "id": message_id,
                "session": session_id,
                "role": "user",
                "content": text,
                "data": {"attachments": normalized_attachments},
                "created_at": iso_now(),
            }
            await self.store.insert_message(message)
            await self.bus.publish(
                "message.created",
                session_id,
                {"message": _json(build_message(message))},
            )
            # The prompt text and attachments are stored as parts too, so REST
            # history and the snapshot render a user message without a special case.
            await self._add_part(message, 0, "text", text=text)
            for index, attachment in enumerate(normalized_attachments, start=1):
                await self._add_part(message, index, "file", state=attachment)
            if skill_append:
                self.agent.set_turn_system(session_id, skill_append)
            self.agent.start(session_id)
        except BaseException:
            # The message did not land: release the key so an honest retry can
            # create it instead of being answered with a phantom message id.
            if key is not None:
                await self.store.release_prompt_key(session_id, key, message_id)
            raise
        return message["id"]

    async def _add_part(
        self,
        message: dict[str, Any],
        idx: int,
        part_type: str,
        *,
        text: str | None = None,
        tool: dict[str, Any] | None = None,
        state: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        part = {
            "id": new_id("part"),
            "message_id": message["id"],
            "session": message["session"],
            "idx": idx,
            "type": part_type,
            "text": text,
            "tool": tool,
            "state": state,
            "created_at": iso_now(),
        }
        await self.store.upsert_part(part)
        await self.bus.publish(
            "part.updated",
            message["session"],
            {"message_id": message["id"], "part": _json(build_part(part))},
        )
        return part

    async def abort(self, session_id: str) -> bool:
        """Cancel the running turn, if any. Idempotent and silent when idle.

        Returns whether a turn was actually cancelled. With nothing running this
        publishes **no** event, so N aborts in a row can never append an event —
        a client that retries `POST .../abort` after a timeout is harmless.
        """
        return bool(await self.agent.abort(session_id))

    async def force_idle(self, session_id: str) -> dict[str, Any]:
        """Clear a stuck ``running``/``error`` row **only** when no turn is live.

        Additive (non-contract) recovery for the case where a turn died without
        resetting the session (daemon killed mid-turn, store write lost) and every
        later prompt is answered with ``409 session_busy``. It never cancels a
        real turn: a live task raises :class:`SessionBusy`, which the service maps
        to the same 409 as ``prompt``. Returns a small description for the client.
        """
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        previous = str(row.get("status") or "")
        try:
            changed = await self.agent.force_idle(session_id)
        except NiniError:
            raise
        return {
            "ok": True,
            "session_id": session_id,
            "status": "idle",
            "previous_status": previous or None,
            "reset": bool(changed),
            "running": self.agent.is_running(session_id),
        }

    # -- permissions -------------------------------------------------------
    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = "once",
        tool: str | None = None,
    ) -> dict[str, Any]:
        """Resolve once; later calls are no-ops that report the current state.

        ``scope``/``tool`` implement contract §23 batch approval: an ``allow``
        stored with ``turn``/``session`` keeps answering later requests of the
        same tool from the in-memory scope table. ``deny`` ignores the scope.

        Returns the permission row *as stored* (``status``/``decision``/``by``),
        not the requested decision — a second caller asking for `deny` after an
        `allow` must be told the request is already allowed, not be lied to.
        """
        row = await self.store.get_permission(request_id)
        if row is None:
            raise PermissionNotFound(request_id)
        if row.get("status") != "pending":
            return row  # idempotent: already resolved (or already timed out)
        normalized = normalize_decision(decision)
        updated = await self.store.resolve_permission(request_id, normalized, by, iso_now())
        if updated:
            # Only the winner wakes the waiter; the loser is a retry.
            self.permissions.resolve(request_id, normalized, by, scope=scope, tool=tool)
        return await self.store.get_permission(request_id) or row

    async def pending_permissions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        return await self.store.list_permissions(session=session_id, status="pending")

    # -- events ------------------------------------------------------------
    async def replay(self, since: int, limit: int = 5000) -> list[Any]:
        return await self.bus.replay(since, limit)

    def subscribe(self) -> AsyncIterator[Any]:
        return self.bus.subscribe()

    # -- helpers -----------------------------------------------------------
    def _resolve_cwd(self, cwd: str | None) -> Path:
        """Session ``cwd`` is metadata (tools are always confined to ``workspace``)."""
        if cwd in (None, "", "."):
            return self.workspace
        candidate = Path(str(cwd)).expanduser()
        if not candidate.is_absolute():
            candidate = self.workspace / candidate
        resolved = candidate.resolve()
        if not resolved.is_dir():
            raise NiniError(f"cwd is not a directory: {cwd}", code="bad_request")
        return resolved


class SqliteRuntime(RuntimeBase):
    """Durable runtime: sqlite at ``db_path`` (default ``~/.nini/nini.db``)."""

    def __init__(
        self,
        db_path: str | Path | None = None,
        *,
        workspace: Path | str | None = None,
        provider: Provider | None = None,
        **kwargs: Any,
    ) -> None:
        path = (
            Path(db_path).expanduser()
            if db_path is not None
            else Path(DEFAULT_DB_PATH).expanduser()
        )
        self.db_path = path
        super().__init__(SqliteStore(path), workspace=workspace, provider=provider, **kwargs)


__all__ = [
    "CAPABILITIES",
    "DEFAULT_DB_PATH",
    "MAX_ITERATIONS_ENV",
    "PROMPT_KEY_MAX_LENGTH",
    "PROMPT_KEY_TTL_SECONDS",
    "RuntimeBase",
    "SqliteRuntime",
    "resolve_max_iterations",
]
