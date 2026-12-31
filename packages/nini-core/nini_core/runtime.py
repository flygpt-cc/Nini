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
import contextlib
import hashlib
import json
import logging
import os
import stat
import time
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from typing import Any

from ._compat import (
    ECHO_AGENT,
    build_message,
    build_part,
    build_session,
    iso_now,
    new_id,
    now,
    wire_timestamp,
)
from ._settle import settle_conditionally
from ._version import __version__
from .agent import (
    DEFAULT_AUTO_CONTINUE_ON_BUDGET,
    DEFAULT_MAX_AUTO_CONTINUES,
    DEFAULT_MAX_ITERATIONS,
    DEFAULT_MAX_TURN_STEPS,
    DEFAULT_SYSTEM_PROMPT,
    DEFAULT_TURN_BUDGET_SECONDS,
    DEFAULT_TURN_BUDGET_TOKENS,
    DEFAULT_TURN_TOTAL_SECONDS,
    DEFAULT_TURN_TOTAL_TOKENS,
    SYNTHETIC_ROLE,
    Agent,
)
from .authors import author_fields, author_view
from .bus import EventBus
from .context import (
    DEFAULT_CONTEXT_CHARS,
    DEFAULT_CONTEXT_MESSAGES,
    DEFAULT_TOOL_ARGUMENTS_CHARS,
    DEFAULT_TOOL_OUTPUT_CHARS,
)
from .errors import (
    NiniError,
    PermissionNotFound,
    QuestionNotFound,
    QueueFull,
    SessionBusy,
    SessionNotFound,
    SkillNotFound,
    SkillSourceUnavailable,
)
from .identity_prompt import IDENTITY_FILES, IdentityPrompt, load_identity_prompt
from .instructions import InstructionsPrompt, load_instructions
from .loop import LoopController
from .mcp.config import McpConfigError
from .mcp.manager import McpManager
from .permission import DEFAULT_SCOPE as DEFAULT_PERMISSION_SCOPE
from .permission import PermissionManager, normalize_decision, normalize_scope
from .provider import provider_from_env
from .provider.base import Provider
from .question import (
    CLIENT_REASONS,
    DEFAULT_QUESTION_TIMEOUT,
    REASON_TIMEOUT,
    SYSTEM_REASONS,
    CardClose,
    QuestionManager,
    QuestionValidationError,
    normalize_answers,
    unanswered_answers,
)
from .review import (
    VERDICT_DENY,
    AutoReviewer,
    ReviewVerdict,
    resolve_review_timeout,
    resolve_review_tools,
)
from .roots import RootSet, project_id, project_row, real_path
from .skills import (
    SKILL_INDEX_TOKEN_BUDGET,
    SessionSkillState,
    Skill,
    build_skill_index,
    expand_skills,
    load_skills,
    referenced_skills,
    skill_base_dirs,
)
from .store import SessionBefore, SessionCursor, SqliteStore, Store, spawn_in_turn
from .subagent import (
    SUBAGENT_MAX_DEPTH,
    SUBAGENT_SYSTEM_PROMPT,
    SUBAGENT_TURN_BUDGET_SECONDS,
    SUBAGENT_TURN_BUDGET_TOKENS,
    SubagentOrchestrator,
    SubagentSummary,
)
from .tools import DEFAULT_BASH_TIMEOUT, DEFAULT_MAX_OUTPUT, ToolRegistry, default_tools

log = logging.getLogger("nini_core.runtime")

DEFAULT_DB_PATH = "~/.nini/nini.db"
RUNTIME_VERSION = __version__
SNAPSHOT_MESSAGE_LIMIT = 1000
PROMPT_KEY_TTL_SECONDS = 24 * 3600

# T1157: a turn task can stay alive for ~ms after its turn id is popped
# (`turn.finished`, cleanup). A prompt landing in that tail is waited out
# (bounded) instead of being refused as `409 session_busy`; the measured tail
# is tens of ms, 1 s is a hard ceiling.
TURN_CLOSING_WAIT_S = 1.0
TURN_CLOSING_POLL_S = 0.005
"""How long a ``client_request_id`` keeps answering with the same message.

24 h is the contract's retry window: a client that lost the response (timeout,
app killed, laptop closed) may retry for a day and still get the original
``message_id`` instead of a second user message.
"""
PROMPT_KEY_MAX_LENGTH = 200
"""Reject absurd keys at the edge; anything a UUID/ULID needs fits easily."""

SESSION_TITLE_MAX = 200
"""Contract §35: a session title is 1..200 characters after ``strip()``.

The rule lives here (and in ``nini_service.routes``/the adapter) so a rename can
never store an empty or unbounded string whatever the entry point.
"""

QUEUE_MAX = 10
"""Contract §28: how many queued prompts one session may hold.

``queue=true`` is an explicit "run this after the current turn" opt-in. A queue
that grows without a bound is a memory leak in a long-lived daemon, so the 11th
item is answered with ``429 queue_full`` instead of being silently accepted.
"""

BREAK_ABORT_WAIT_S = 10.0
"""Design §6.5.3: how long ``_break_turn`` waits for the old turn to retire.

Equal to ``Agent.abort``'s own default timeout — the same wait, given a name so
the retire watch can subtract it without guessing.
"""

BREAK_RETIRE_DEADLINE_S = 60.0
"""Design §6.5.5: hard cap on the retire watch (10 s abort + 50 s margin).

Past this the turn is "stuck": the runtime publishes ``turn.finished`` and
``turn.break_failed{turn_stuck}``, keeps the break item at queue index 0 and
leaves ``force_idle`` refusing (a live task is still live).
"""

MAX_ITERATIONS_ENV = "NINI_MAX_ITERATIONS"
"""Contract §24 / §34: the checkpoint interval (model rounds between them)."""

MAX_AUTO_CONTINUES_ENV = "NINI_MAX_AUTO_CONTINUES"
"""Contract §34: automatic continuations per turn (``0`` = stop at a checkpoint)."""

MAX_TURN_STEPS_ENV = "NINI_MAX_TURN_STEPS"
"""2026-12-31 stop-loss: hard ceiling on model rounds in one turn (``0`` = off)."""

FALLBACK_MODEL_ENV = "NINI_FALLBACK_MODEL"
"""2026-12-31 stop-loss: provider/model used when the primary fails pre-content."""

TURN_BUDGET_SECONDS_ENV = "NINI_TURN_BUDGET_SECONDS"
"""Contract §34: wall-clock ceiling of one turn (default 1800 s)."""

TURN_BUDGET_TOKENS_ENV = "NINI_TURN_BUDGET_TOKENS"
"""Contract §34: token ceiling of one turn (default 400 000)."""

AUTO_CONTINUE_ON_BUDGET_ENV = "NINI_AUTO_CONTINUE_ON_BUDGET"
"""Contract §34: auto-open the next segment on a budget hit (default on)."""

TURN_TOTAL_SECONDS_ENV = "NINI_TURN_TOTAL_SECONDS"
"""Contract §34: whole-turn active-time safety ceiling (default 3600 s)."""

TURN_TOTAL_TOKENS_ENV = "NINI_TURN_TOTAL_TOKENS"
"""Contract §34: whole-turn token safety ceiling (default 1,000,000)."""

#: Contract §30: declared MIME -> the extension `POST /api/uploads` stores the
#: bytes under (`<sha256>.<ext>`). Mirrors `nini_service.uploads.MIME_EXT`; a
#: core runtime must not import the service, so the four values are duplicated.
UPLOAD_MIME_EXT: dict[str, str] = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}


_CATALOG_UNLOADED = object()
"""Sentinel: the routing catalogue has never been read (force the first load)."""


def _clean_routing_ref(ref: str | None) -> str | None:
    """The stored model ref that can name a provider, or ``None``.

    ``echo``/``default`` are the local stub markers a session row may carry when
    no provider was configured yet; they never name a catalogue provider, so the
    turn keeps the runtime default.
    """

    if ref is None:
        return None
    text = str(ref).strip()
    if not text or text in {"echo", "default"}:
        return None
    return text


def _default_provider_factory(entry: Any, model_id: str) -> Provider:
    """Build the HTTP provider for one ``providers.json`` entry and model.

    Kept module-level (not a closure) so it is the single place that turns
    catalogue credentials into a live provider, and so tests can swap the
    runtime's ``_provider_factory`` for a fake without touching the catalogue.
    """

    from .provider.openai import OpenAICompatProvider
    from .providers import provider_api_key

    provider = OpenAICompatProvider(
        base_url=entry.base_url,
        api_key=provider_api_key(entry) or "",
        model=model_id,
    )
    provider.source = "file"
    provider.provider_id = entry.id
    # ADR-0010: directive delivery is a property of the gateway, and it is only
    # on when the catalogue says it was *verified* (`supports.mid_system_message`).
    provider.mid_system_message = entry.supports_mid_system_message(model_id)
    return provider


def _is_sha256(value: Any) -> bool:
    """A full lowercase hex sha256 — the only name an upload file may have."""

    return (
        isinstance(value, str)
        and len(value) == 64
        and all(char in "0123456789abcdef" for char in value)
    )


def resolve_max_iterations(value: int | None = None) -> int:
    """Explicit argument > ``NINI_MAX_ITERATIONS`` > :data:`DEFAULT_MAX_ITERATIONS`.

    A malformed env value is logged and ignored: a typo in a shell profile must
    not stop the daemon (or change the budget silently to something absurd).
    Contract §34: the number is the *checkpoint interval*, not a turn's end.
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


def _env_number(name: str) -> str | None:
    raw = os.environ.get(name)
    return raw.strip() if raw is not None and raw.strip() else None


def resolve_max_auto_continues(value: int | None = None) -> int:
    """``NINI_MAX_AUTO_CONTINUES`` → how often one turn may continue itself.

    Contract §34: ``0`` is *legal* and means "stop at the checkpoint" (the
    pre-§34 behaviour), so this is the one knob where zero is not an error.
    Anything unparseable or negative falls back to
    :data:`~nini_core.agent.DEFAULT_MAX_AUTO_CONTINUES`.
    """
    if value is None:
        raw = _env_number(MAX_AUTO_CONTINUES_ENV)
        if raw is None:
            return DEFAULT_MAX_AUTO_CONTINUES
        try:
            value = int(raw)
        except ValueError:
            log.warning(
                "ignoring %s=%r (not an integer), using the default",
                MAX_AUTO_CONTINUES_ENV,
                raw,
            )
            return DEFAULT_MAX_AUTO_CONTINUES
    if int(value) < 0:
        log.warning(
            "ignoring %s=%r (negative), using the default",
            MAX_AUTO_CONTINUES_ENV,
            value,
        )
        return DEFAULT_MAX_AUTO_CONTINUES
    return int(value)


def resolve_max_turn_steps(value: int | None = None) -> int:
    """``NINI_MAX_TURN_STEPS`` → hard ceiling on model rounds in one turn.

    ``0`` is legal and disables the guard (2026-12-31 stop-loss knob). An
    unparseable or negative value falls back to
    :data:`~nini_core.agent.DEFAULT_MAX_TURN_STEPS`.
    """
    if value is None:
        raw = _env_number(MAX_TURN_STEPS_ENV)
        if raw is None:
            return DEFAULT_MAX_TURN_STEPS
        try:
            value = int(raw)
        except ValueError:
            log.warning(
                "ignoring %s=%r (not an integer), using the default",
                MAX_TURN_STEPS_ENV,
                raw,
            )
            return DEFAULT_MAX_TURN_STEPS
    if int(value) < 0:
        log.warning(
            "ignoring %s=%r (negative), using the default",
            MAX_TURN_STEPS_ENV,
            value,
        )
        return DEFAULT_MAX_TURN_STEPS
    return int(value)


def resolve_fallback_model(value: str | None = None) -> str | None:
    """``NINI_FALLBACK_MODEL`` → the provider/model reference used on fallback.

    Explicit argument wins, then the environment. A blank or non-string value
    means "no fallback" (``None``), i.e. the pre-fallback behaviour.
    """
    raw: object = value if value is not None else os.environ.get(FALLBACK_MODEL_ENV)
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    return text or None


def resolve_turn_budget_seconds(value: float | None = None) -> float:
    """``NINI_TURN_BUDGET_SECONDS`` → one turn's wall-clock ceiling (30 min default)."""
    if value is None:
        raw = _env_number(TURN_BUDGET_SECONDS_ENV)
        if raw is None:
            return DEFAULT_TURN_BUDGET_SECONDS
        try:
            value = float(raw)
        except ValueError:
            log.warning(
                "ignoring %s=%r (not a number), using the default",
                TURN_BUDGET_SECONDS_ENV,
                raw,
            )
            return DEFAULT_TURN_BUDGET_SECONDS
    if float(value) <= 0:
        log.warning(
            "ignoring %s=%r (must be > 0), using the default", TURN_BUDGET_SECONDS_ENV, value
        )
        return DEFAULT_TURN_BUDGET_SECONDS
    return float(value)


def resolve_turn_budget_tokens(value: int | None = None) -> int:
    """``NINI_TURN_BUDGET_TOKENS`` → one turn's token ceiling (400k default)."""
    if value is None:
        raw = _env_number(TURN_BUDGET_TOKENS_ENV)
        if raw is None:
            return DEFAULT_TURN_BUDGET_TOKENS
        try:
            value = int(raw)
        except ValueError:
            log.warning(
                "ignoring %s=%r (not an integer), using the default",
                TURN_BUDGET_TOKENS_ENV,
                raw,
            )
            return DEFAULT_TURN_BUDGET_TOKENS
    if int(value) <= 0:
        log.warning(
            "ignoring %s=%r (must be > 0), using the default", TURN_BUDGET_TOKENS_ENV, value
        )
        return DEFAULT_TURN_BUDGET_TOKENS
    return int(value)


_AUTO_CONTINUE_TRUE = frozenset({"1", "true", "on"})
_AUTO_CONTINUE_FALSE = frozenset({"0", "false", "off"})


def resolve_auto_continue_on_budget(value: bool | None = None) -> bool:
    """``NINI_AUTO_CONTINUE_ON_BUDGET`` → auto-open the next segment on a hit.

    Accepts ``0/1/false/true/off/on`` (case-insensitive). Default is
    :data:`~nini_core.agent.DEFAULT_AUTO_CONTINUE_ON_BUDGET` (``True``). An
    explicit argument wins over the env; an unparseable env value is logged and
    falls back to the default.
    """
    if value is None:
        raw = _env_number(AUTO_CONTINUE_ON_BUDGET_ENV)
        if raw is None:
            return DEFAULT_AUTO_CONTINUE_ON_BUDGET
        lowered = raw.lower()
        if lowered in _AUTO_CONTINUE_TRUE:
            return True
        if lowered in _AUTO_CONTINUE_FALSE:
            return False
        log.warning(
            "ignoring %s=%r (expected 0/1/false/true/off/on), using the default",
            AUTO_CONTINUE_ON_BUDGET_ENV,
            raw,
        )
        return DEFAULT_AUTO_CONTINUE_ON_BUDGET
    return bool(value)


def resolve_turn_total_seconds(value: float | None = None) -> float:
    """``NINI_TURN_TOTAL_SECONDS`` → whole-turn active-time safety ceiling."""
    if value is None:
        raw = _env_number(TURN_TOTAL_SECONDS_ENV)
        if raw is None:
            return DEFAULT_TURN_TOTAL_SECONDS
        try:
            value = float(raw)
        except ValueError:
            log.warning(
                "ignoring %s=%r (not a number), using the default",
                TURN_TOTAL_SECONDS_ENV,
                raw,
            )
            return DEFAULT_TURN_TOTAL_SECONDS
    if float(value) <= 0:
        log.warning(
            "ignoring %s=%r (must be > 0), using the default",
            TURN_TOTAL_SECONDS_ENV,
            value,
        )
        return DEFAULT_TURN_TOTAL_SECONDS
    return float(value)


def resolve_turn_total_tokens(value: int | None = None) -> int:
    """``NINI_TURN_TOTAL_TOKENS`` → whole-turn token safety ceiling."""
    if value is None:
        raw = _env_number(TURN_TOTAL_TOKENS_ENV)
        if raw is None:
            return DEFAULT_TURN_TOTAL_TOKENS
        try:
            value = int(raw)
        except ValueError:
            log.warning(
                "ignoring %s=%r (not an integer), using the default",
                TURN_TOTAL_TOKENS_ENV,
                raw,
            )
            return DEFAULT_TURN_TOTAL_TOKENS
    if int(value) <= 0:
        log.warning("ignoring %s=%r (must be > 0), using the default", TURN_TOTAL_TOKENS_ENV, value)
        return DEFAULT_TURN_TOTAL_TOKENS
    return int(value)


CAPABILITIES = [
    "sessions",
    "messages",
    "prompt",
    "prompt.idempotency",
    "prompt.queue",
    # Contract §29: every turn publishes turn.started / turn.finished.
    "turn.events",
    # Contract §32: POST/DELETE /api/sessions/{id}/pin + the `pinned` list block.
    "sessions.pin",
    # Contract §35: PATCH /api/sessions/{id} renames a session in place.
    "sessions.rename",
    "abort",
    "permissions",
    "permission.scope",
    # Contract §40: the `question` tool + question.requested/resolved +
    # GET/POST /api/questions. A client that does not know the bit simply does
    # not render decision cards (and must not paint the tool part red).
    "questions",
    "events.replay",
    "tools",
    # Contract §34: reaching the tool-round interval emits `turn.checkpoint` and
    # the same turn continues; a client that does not know the event still works
    # (it ignores it), this string only lets a new client tell the daemon's
    # behaviour before the first long turn.
    "turn.checkpoint",
    # `/compact` (2026-12-08): POST /api/sessions/{id}/compact + `context.compacted`.
    # Only the built-in engine owns the transcript it would summarise — an ACP
    # agent keeps its context on its own side (the router answers 501).
    "context.compact",
    # T808: watermark-triggered background compaction (`context.compacted` /
    # `context.compact_skipped`, `NINI_AUTOCONTEXT`). Additive: a client that
    # does not know the bit simply ignores the extra events.
    "context.autocompact",
    # T794: the daemon-side media job API (contract §50 — `/api/media/*`). The
    # route and its probe live in `nini_service/media_api.py`; `/api/info` only
    # advertises the bit while a generator is usable.
    "media.generate",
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


def _attachment_summary(attachment: Any) -> dict[str, Any]:
    """The wire-safe view of one attachment (never the inline base64).

    Contract §28: queued items keep the *full* attachment object in memory so the
    turn can dequeue it verbatim, but every event / REST read only exposes
    ``name``/``mime``/``size``. Echoing megabytes of base64 on the event bus
    would make every queue read a bandwidth problem.
    """

    item = attachment if isinstance(attachment, dict) else {}
    return {
        "name": item.get("name"),
        "mime": item.get("mime"),
        "size": item.get("size"),
    }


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
        identity_home: str | Path | None = None,
        instructions: bool | None = None,
        server_name: str = "nini",
        server_id: str | None = None,
        version: str = RUNTIME_VERSION,
        replay_limit: int = 5000,
        queue_size: int = 1000,
        permission_timeout: float = 120.0,
        question_timeout: float = DEFAULT_QUESTION_TIMEOUT,
        auto_allow: set[str] | frozenset[str] | None = None,
        bash_timeout: float = DEFAULT_BASH_TIMEOUT,
        max_output: int = DEFAULT_MAX_OUTPUT,
        max_iterations: int | None = None,
        max_auto_continues: int | None = None,
        max_turn_steps: int | None = None,
        fallback_model: str | None = None,
        auto_continue_on_budget: bool | None = None,
        turn_budget_seconds: float | None = None,
        turn_budget_tokens: int | None = None,
        turn_total_seconds: float | None = None,
        turn_total_tokens: int | None = None,
        clock: Callable[[], float] | None = None,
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
        skill_sources: Sequence[Any] | None = None,
        uploads_dir: str | Path | None = None,
        nini_home: str | Path | None = None,
    ) -> None:
        self.workspace = Path(workspace or os.getcwd()).resolve()
        self.workspace.mkdir(parents=True, exist_ok=True)
        # Data home (`NINI_HOME`) for the trusted-root policy + scratch dir.
        # Explicit arg wins, then env NINI_HOME, then skills_home/identity_home,
        # finally `~/.nini`.
        home_source: str | Path | None = nini_home or os.environ.get("NINI_HOME")
        if not home_source or not str(home_source).strip():
            home_source = skills_home or identity_home or (Path.home() / ".nini")
        self.nini_home = real_path(home_source)
        self.scratch_dir = self.nini_home / "tmp"
        # Data roots (NINI_HOME, skills_home, identity_home) trusted for the
        # host/subagent auto-approval policy. A data home under `~/.nini`
        # widens the whole `~/.nini` tree (deployment uses
        # `~/.nini/workspaces/default`), never when redirected to a tmp path.
        _data_roots: list[Path] = [self.nini_home]
        for item in (skills_home, identity_home):
            if item and str(item).strip():
                _data_roots.append(real_path(item))
        _global_home = real_path(Path.home() / ".nini")
        _widened: list[Path] = []
        for root in _data_roots:
            try:
                if root == _global_home or _global_home in root.parents:
                    _widened.append(_global_home)
                    break
            except OSError:  # pragma: no cover - defensive
                continue
        self._data_trusted_roots: tuple[Path, ...] = tuple(dict.fromkeys([*_data_roots, *_widened]))
        # R1 writable roots: `workspace` ∪ the `projects.path` rows. The cache is
        # refreshed from storage before every cwd check (see `refresh_roots`).
        self._project_roots: dict[str, dict[str, Any]] = {}
        self.store = store
        self.name = server_name
        self.server_id = server_id or new_id("srv")
        self.version = version
        self.provider = provider if provider is not None else provider_from_env()
        self.default_model = model or getattr(self.provider, "model", None) or "echo"
        # ADR: a session row names the model it was created with, which may belong
        # to a provider other than the default one. The router maps that stored
        # ref to a *cached* provider instance so concurrent turns never swap the
        # process-global `self.provider`. Empty/unknown refs return None: the
        # caller keeps the default provider (never raises).
        self._provider_cache: dict[tuple[str, str], Provider] = {}
        # Instances swapped out of the default slot or the routing cache. A turn
        # that already bound one (`turn["provider"]`) may still be streaming on
        # its HTTP client, so they are *never* closed eagerly; `close()` is the
        # only place that does it (no background reaper for now).
        self._retired_providers: list[Provider] = []
        self._provider_catalog_config: Any = None
        self._provider_catalog_stamp: Any = _CATALOG_UNLOADED
        # The seam tests (and a future non-HTTP provider) override; the router
        # only reads it, so construction stays a single known call site.
        self._provider_factory: Any = _default_provider_factory
        self.provider_router: Any = self._route_provider
        self.bus = EventBus(store, replay_limit=replay_limit, queue_size=queue_size)
        self.max_iterations = resolve_max_iterations(max_iterations)
        # Contract §34: the automatic-continuation knobs, resolved once at
        # construction (a shell typo can never change them mid-run).
        self.max_auto_continues = resolve_max_auto_continues(max_auto_continues)
        self.max_turn_steps = resolve_max_turn_steps(max_turn_steps)
        # 2026-12-31 stop-loss: configured provider/model fallback (None = off).
        self.fallback_model = resolve_fallback_model(fallback_model)
        self.auto_continue_on_budget = resolve_auto_continue_on_budget(auto_continue_on_budget)
        self.turn_budget_seconds = resolve_turn_budget_seconds(turn_budget_seconds)
        self.turn_budget_tokens = resolve_turn_budget_tokens(turn_budget_tokens)
        # Contract §34 (2026-12-24): whole-turn safety ceilings + clock seam.
        self.turn_total_seconds = resolve_turn_total_seconds(turn_total_seconds)
        self.turn_total_tokens = resolve_turn_total_tokens(turn_total_tokens)
        self._clock = clock or time.monotonic
        self.tools = ToolRegistry(default_tools())
        # `docs/AUTO-REVIEW.md`: which auto-approved tools a second model must
        # clear first (`NINI_AUTO_REVIEW_TOOLS`, empty = off) and how long it may
        # take. Read once at construction, like `NINI_PROJECT_WRITES`.
        self.review_tools = resolve_review_tools()
        self.review_timeout_s = resolve_review_timeout()
        self.permissions = PermissionManager(
            publish=self.bus.publish,
            persist_created=self._persist_permission,
            persist_resolved=self._persist_decision,
            get_permission=self._read_permission_row,
            timeout=permission_timeout,
            auto_allow=auto_allow,
            reviewer=self._auto_review if self.review_tools else None,
        )
        # Contract §40: decision cards, parallel to (never inside) the permission
        # manager. Attendance/loop state is read from the permission manager so
        # both agree about who can answer without duplicating the state.
        self.questions = QuestionManager(
            publish=self.bus.publish,
            persist_created=self._persist_question,
            persist_resolved=self._persist_question_decision,
            get_question=self._read_question_row,
            timeout=question_timeout,
            unattended=self.permissions.is_unattended,
            bypassed=self.permissions.in_bypass,
        )
        # Workspace identity files (docs/IDENTITY-FILES.md). An explicit
        # `system_prompt` always wins (tests/embedders keep full control); only a
        # caller that passed none gets `<home>/{IDENTITY,SOUL,USER,MEMORY}.md`
        # appended to the default prompt. Loaded here so the very first turn and
        # the context stats already see the final text; `prompt()` re-stats the
        # four files and reloads when one changed (no restart needed).
        self._identity_home: Path | None = None
        self._identity: IdentityPrompt | None = None
        self._identity_stamps: tuple[tuple[str, int, int], ...] | None = None
        # Explicit `system_prompt` keeps full control (docs/PROMPT.md): the auto
        # prompt layers (model variant, tool guidance, environment) are only
        # composed for a caller that passed none.
        prompt_auto = system_prompt is None
        identity_prompt = system_prompt
        if system_prompt is None and identity_home and str(identity_home).strip():
            self._identity_home = Path(identity_home).expanduser()
            self._identity = load_identity_prompt(self._identity_home)
            identity_prompt = self._identity.render(DEFAULT_SYSTEM_PROMPT)
            self._identity_stamps = self._identity_signature()
        self.identity_files: list[dict[str, object]] = (
            self._identity.as_files() if self._identity is not None else []
        )
        self.identity_chars = (
            len(identity_prompt) - len(DEFAULT_SYSTEM_PROMPT)
            if self._identity is not None and identity_prompt is not None
            else 0
        )
        # Runtime AGENTS.md project instructions (docs/AGENTS.md). Same explicit
        # `system_prompt` rule as identity files: an explicit prompt disables
        # auto-loading unless the caller opts in with `instructions=True`;
        # `instructions=False` disables it even for the default prompt.
        self._instructions_home: Path | None = (
            Path(identity_home).expanduser()
            if identity_home and str(identity_home).strip()
            else None
        )
        if instructions is None:
            self._instructions_enabled = system_prompt is None
        else:
            self._instructions_enabled = bool(instructions)
        self.instructions_files: list[dict[str, object]] = []
        self.instructions_chars = 0
        if self._instructions_enabled:
            self._record_instructions(self._load_instructions(None))
        self.agent = Agent(
            workspace=self.workspace,
            provider=self.provider,
            provider_router=self.provider_router,
            bus=self.bus,
            store=store,
            permissions=self.permissions,
            questions=self.questions,
            tools=self.tools,
            model=self.default_model,
            system_prompt=identity_prompt,
            auto_prompt=prompt_auto,
            max_iterations=self.max_iterations,
            max_auto_continues=self.max_auto_continues,
            max_turn_steps=self.max_turn_steps,
            fallback_model=self.fallback_model,
            auto_continue_on_budget=self.auto_continue_on_budget,
            turn_budget_seconds=self.turn_budget_seconds,
            turn_budget_tokens=self.turn_budget_tokens,
            turn_total_seconds=self.turn_total_seconds,
            turn_total_tokens=self.turn_total_tokens,
            clock=self._clock,
            bash_timeout=bash_timeout,
            max_output=max_output,
            context_messages=context_messages,
            context_chars=context_chars,
            tool_output_chars=tool_output_chars,
            tool_arguments_chars=tool_arguments_chars,
            env=env,
            uploads_dir=uploads_dir,
            on_turn_end=self._on_turn_end,
            resolve_instructions=self._resolve_instructions,
            resolve_skills=self._resolve_skills,
            resolve_trusted_roots=self.trusted_roots,
            scratch_dir=self.scratch_dir,
        )
        self.uploads_dir = self.agent.uploads_dir
        # `/loop` phase 1: the round scheduler on top of ordinary turns. It owns
        # no execution flow of its own; it only reacts to a finished turn and
        # (through the permission manager) the session's memory-only bypass.
        self.loop = LoopController(
            agent=self.agent,
            store=store,
            permissions=self.permissions,
            bus=self.bus,
        )
        # Contract §28: prompt queue (per session, in-process only). A daemon
        # restart loses it on purpose — this is "run the next question after the
        # current turn", not a durable job store.
        self._prompt_queues: dict[str, list[dict[str, Any]]] = {}
        # (session, client_request_id) -> queue_id, so a retried enqueue answers
        # with the same queue_id instead of stacking a duplicate.
        self._queue_keys: dict[tuple[str, str], str] = {}
        self._draining: set[str] = set()
        self._aborting: set[str] = set()
        # P0-2b: (session, opener message id) pairs whose `@skill` guide row was
        # already persisted, so a re-promoted steer cannot append it twice.
        self._skill_guide_rows: set[tuple[str, str]] = set()
        self._queue_tasks: set[asyncio.Task[None]] = set()
        # Design §6.5.5: retire watchers of a 202 break, kept referenced so they
        # are not GC'd mid-wait (they only *observe* — the drain stays the queue's).
        self._break_retire_tasks: set[asyncio.Task[None]] = set()
        # Design §4.3 rule 5 / §6.1: a steer that loses its boundary becomes a
        # queue item; the layout (priority segment + `queue.reordered`) belongs
        # here because this is where the queue lives. Phase 1a only marks `queued`.
        self.agent.on_steer_promoted = self._on_steer_promoted
        # Design §12: `NINI_STEER=off` makes `_resolve_delivery` answer `queue`
        # for every request without touching the items already waiting.
        self.steer_enabled = os.environ.get("NINI_STEER", "").strip().lower() != "off"
        self._stopping = False
        # Sessions whose physical delete is in flight (contract §30), so two
        # concurrent DELETE requests cannot both publish `session.deleted`.
        self._deleting: set[str] = set()
        # MCP is opt-in: no config path / manager means the runtime behaves
        # exactly as before (built-in tools only).
        # Skills are read lazily (first prompt / first /api/skills call): a
        # runtime constructed in a test never pays for scanning the user's home.
        self._skills: list[Skill] | None = list(skills) if skills is not None else None
        # True only when `_skills` came from our own disk scan. `False` with
        # `_skills` set means the caller (tests, an embedding) pinned an
        # explicit list — session turns then use exactly that list instead of
        # rescanning, while `True` lets each session resolve its own project
        # skills for its cwd (T1287).
        self._skills_auto = False
        # LRU ledger of recently used/referenced skill names (most recent
        # first), used to trim the ≤300-token index deterministically.
        self._skill_recent: list[str] = []
        # Last published index signature per session so `skill.index.loaded`
        # fires when the index is (re)built or actually changes.
        self._skill_index_sig: dict[str, tuple[Any, ...]] = {}
        # Where `<home>/skills` lives for the lazy scan. The daemon passes its
        # own settings.home so `@skill:` expansion and `GET /api/skills` always
        # read the same directory (even with `--home`).
        self.skills_home = Path(skills_home).expanduser() if skills_home else None
        # Remote catalogues (ADR-0004 §4.4). Empty by default: a stock install
        # reads local files only and never touches the network.
        self.skill_sources = list(skill_sources or ())
        self._skills_stale = False
        self._skills_failed: list[str] = []
        self._skill_refresh_task: asyncio.Task[list[Skill]] | None = None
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
        # ADR-0020 "agent as tool": the `task` tool delegates to a child session.
        # Every dependency is a runtime method, so the orchestration logic itself
        # lives in `nini_core.subagent` and is testable with fakes.
        self.subagents = SubagentOrchestrator(
            create_child=self._spawn_child,
            start_child=self._start_child,
            abort_child=self._abort_child,
            force_cancel=self._force_cancel_child,
            child_summary=self._child_summary,
            depth_of=self._subagent_depth,
            # ADR-0014 §3: the child's tokens are read from the store, so the
            # parent's `turn.finished` can report them without the orchestrator
            # ever touching I/O itself.
            child_usage=self.store.session_tokens,
        )
        self.agent.subagents = self.subagents
        # Child session id -> parent turn author to stamp on its opening message.
        self._child_authors: dict[str, dict[str, Any]] = {}
        self._started = False

    # -- workspace identity files (docs/IDENTITY-FILES.md) ------------------
    def _identity_signature(self) -> tuple[tuple[str, int, int], ...]:
        """``(name, mtime_ns, size)`` per file; ``-1`` when it cannot be stat'ed.

        Four cheap stats per turn is the whole refresh cost while nothing
        changes. A directory counts as a change too (`size` moves), so replacing
        a file with a directory degrades the same way a reload does.
        """

        home = self._identity_home
        stamps: list[tuple[str, int, int]] = []
        for name in IDENTITY_FILES:
            try:
                info = (home / name).stat()  # type: ignore[operator]
            except OSError:
                stamps.append((name, -1, -1))
            else:
                stamps.append((name, info.st_mtime_ns, info.st_size))
        return tuple(stamps)

    def refresh_identity(self) -> bool:
        """Reload the identity files if any of them changed. Returns "reloaded"."""

        if self._identity_home is None:
            return False
        if self._identity_signature() == self._identity_stamps:
            return False
        prompt = load_identity_prompt(self._identity_home)
        rendered = prompt.render(DEFAULT_SYSTEM_PROMPT)
        self._identity = prompt
        self.identity_files = prompt.as_files()
        self.identity_chars = len(rendered) - len(DEFAULT_SYSTEM_PROMPT)
        self.agent.system_prompt = rendered
        self._identity_stamps = self._identity_signature()
        return True

    # -- runtime AGENTS.md project instructions (docs/AGENTS.md) ------------
    def _load_instructions(self, cwd: str | None) -> InstructionsPrompt:
        """Discover the instruction files for ``cwd`` (never raises on I/O)."""

        return load_instructions(
            cwd,
            root_set=self.root_set(),
            identity_home=self._instructions_home,
        )

    def _record_instructions(self, prompt: InstructionsPrompt) -> None:
        self.instructions_files = prompt.as_files()
        self.instructions_chars = prompt.chars

    async def _resolve_instructions(
        self, session: dict[str, Any] | None
    ) -> InstructionsPrompt | None:
        """Discover one session's AGENTS.md files at turn start (P1).

        Called by the agent once per turn (never mid-turn). The agent turns
        the prompt into: the **frozen** section it keeps in the system prompt
        (the initial one) and a ``<system-update>`` delta for any file that
        changed since the model was last told — so the system prefix stays
        byte-stable across turns, not only inside a turn. ``None`` means the
        switch is off (``NINI_INSTRUCTIONS=0``); a loader failure inside
        ``load_instructions`` is already a per-file status, never an exception.
        """

        if not self._instructions_enabled:
            return None
        prompt = self._load_instructions(str((session or {}).get("cwd") or "") or None)
        self._record_instructions(prompt)
        return prompt

    # -- subagent orchestration (ADR-0014/0020/0021) -----------------------
    async def _subagent_depth(self, session_id: str) -> int:
        """How many parents ``session_id`` has (root = 0).

        Walked from the cheap ``parent_id`` column rather than kept as a counter:
        a session can be created through the plain ``POST /api/sessions`` path, and
        the store is the only place that can never drift from the truth.
        """

        depth = 0
        current = session_id
        seen: set[str] = set()
        while depth <= SUBAGENT_MAX_DEPTH:
            row = await self.store.get_session(current)
            parent = (row or {}).get("parent_id")
            if not parent or parent in seen:
                break
            seen.add(parent)
            depth += 1
            current = parent
        return depth

    async def _spawn_child(self, parent_id: str, label: str) -> str:
        """Create the child session and pin its ADR-0014 budget slice."""

        parent = await self.store.get_session(parent_id)
        model = (parent or {}).get("model") or None
        child = await self.create_session(
            title=label,
            cwd=(parent or {}).get("cwd"),
            model=model,
            parent_id=parent_id,
            label=label,
        )
        # A child is headless: no client is attached to its session, so any
        # approval dialog it raises has nobody to answer. Marking it here makes
        # the permission manager deny immediately with an explicit reason
        # instead of stalling the full timeout and then blaming the user.
        self.permissions.mark_unattended(child.id)
        # T-guest-trust: a guest-driven parent must not launder its turn into a
        # trusted-root auto-approval through `task`. Carry the parent turn's
        # author onto the child's opening message; `_turn_initiator` then reads
        # the same identity and the guest exemption stays closed.
        try:
            parent_author = self.agent.turn_author_for(parent_id)
        except Exception:  # noqa: BLE001 - attribution must never fail a spawn
            parent_author = None
        if isinstance(parent_author, Mapping) and str(parent_author.get("kind") or "") in {
            "guest",
            "host",
        }:
            self._child_authors[child.id] = dict(parent_author)
        # `/loop` bypass travels down the tree: a child carries its parent link so
        # `in_bypass(child)` finds the root that started the loop.
        self.permissions.register_child(parent_id, child.id)
        # Per-child caps travel on the agent, not on the prompt: a child that
        # auto-continues runs several turns and each must respect the same slice.
        self.agent.set_turn_budget(
            child.id,
            tokens=SUBAGENT_TURN_BUDGET_TOKENS,
            seconds=SUBAGENT_TURN_BUDGET_SECONDS,
        )
        # The child must know it is a child on *every* turn, not just the first:
        # it is the only thing making its last message an answer rather than a
        # status log. Session-scoped for exactly that reason.
        self.agent.set_session_system(child.id, SUBAGENT_SYSTEM_PROMPT)
        return child.id

    async def _start_child(self, child_id: str, prompt: str) -> asyncio.Task[None]:
        """Insert the child's opening prompt and hand back its turn task."""

        author = self._child_authors.pop(child_id, None)
        await self.prompt(child_id, prompt, internal=True, author=author)
        task = self.agent.running_task(child_id)
        if task is None:  # pragma: no cover - prompt() always starts one
            raise NiniError("subagent did not start a turn", code="subagent_unavailable")
        return task

    async def _abort_child(self, child_id: str) -> bool:
        """ADR-0021: the polite cancel — the child emits its own turn.finished."""

        try:
            return await self.abort(child_id)
        except Exception:  # noqa: BLE001 - a failing child must not block the parent
            log.warning("could not abort subagent %s", child_id, exc_info=True)
            return False

    async def _force_cancel_child(self, child_id: str) -> None:
        await self.agent.force_cancel(child_id)

    async def _child_summary(self, child_id: str) -> SubagentSummary:
        """Fold a finished child's transcript into the ADR-0014 §4 summary.

        The parent never sees the transcript: it gets the child's last assistant
        text as ``conclusion``, every path the child wrote as ``files_touched``
        (the merge-time conflict signal), and nothing else. ``fit()`` in the
        orchestrator then trims it to 500 tokens.
        """

        row = await self.store.get_session(child_id) or {}
        parts = await self.store.list_parts_for_session(child_id)
        messages = await self.store.list_messages(child_id, limit=400)
        roles = {m["id"]: m.get("role") for m in messages}
        conclusion = ""
        files: list[str] = []
        for part in parts:
            role = roles.get(part.get("message_id"))
            if part.get("type") == "text" and role == "assistant" and part.get("text"):
                # Last non-empty assistant text wins: that is where a subagent
                # states what it found, after any mid-turn narration.
                conclusion = part["text"]
            tool = part.get("tool") or {}
            if tool.get("name") in {"write", "edit"}:
                # Only a *successful* write/edit touched the file. A denied or
                # failed one left it untouched, and counting it would invent a
                # merge conflict between two children that never wrote.
                state = part.get("state") or {}
                if state and state.get("status") != "completed":
                    continue
                path = (tool.get("input") or {}).get("path")
                if isinstance(path, str) and path not in files:
                    files.append(path)
        status = str(row.get("status") or "idle")
        label = str(row.get("label") or "subagent")
        # An aborted / budget-stopped child is `idle`, not `error`: its status
        # alone cannot tell "finished" from "was cut short". The only honest
        # source is the child's last `turn.finished` reason.
        reason = await self._last_turn_reason(child_id)
        if reason == "aborted":
            return SubagentSummary(
                ok=False,
                label=label,
                reason="the subagent turn was aborted",
                partial=bool(files),
            )
        if status == "error" or reason == "error":
            return SubagentSummary(
                ok=False,
                label=label,
                reason="the subagent turn failed",
                partial=bool(files),
            )
        if reason in {"checkpoint_exhausted", "max_iterations"}:
            return SubagentSummary(
                ok=False,
                label=label,
                reason="the subagent ran out of budget",
                partial=bool(files),
            )
        return SubagentSummary(
            ok=True,
            label=label,
            conclusion=conclusion,
            files_touched=files,
        )

    async def _last_turn_reason(self, session_id: str) -> str | None:
        """The ``reason`` on a session's newest ``turn.finished``, if any."""

        try:
            event = await self.store.last_event(session_id, "turn.finished")
        except Exception:  # noqa: BLE001 - the summary must still be built
            log.debug("could not read the last turn.finished for %s", session_id, exc_info=True)
            return None
        if not event:
            return None
        reason = (event.get("data") or {}).get("reason")
        return str(reason) if reason else None

    # -- auto-review (`docs/AUTO-REVIEW.md`) ------------------------------
    async def _auto_review(
        self, *, session: str, tool: str, title: str, payload: dict[str, Any]
    ) -> ReviewVerdict | None:
        """Second model for one call that would otherwise run unasked.

        ``None`` means "not selected for review" (the gate then allows as
        before); a verdict is returned for every selected call and the provider
        layer's own failures come back as a deny from :class:`AutoReviewer`.
        """
        names = self.review_tools
        if not names:
            return None
        if tool.lower() not in names and "*" not in names:
            return None
        provider = self.provider
        if provider is None:  # pragma: no cover - SqliteRuntime always has one
            return ReviewVerdict(VERDICT_DENY, "no provider configured for the reviewer")
        reviewer = AutoReviewer(
            provider,
            model=getattr(provider, "model", None) or self.default_model,
            timeout_s=self.review_timeout_s,
        )
        return await reviewer.review(tool=tool, title=title, payload=payload)

    # -- permission persistence hooks -------------------------------------
    async def _persist_permission(self, row: dict[str, Any]) -> None:
        await self.store.insert_permission(row)

    async def _persist_decision(self, request_id: str, decision: str, by: str) -> bool:
        """Conditional write; ``False`` means another writer already closed the row.

        The boolean used to be dropped on the floor, so the manager could not
        tell "I closed it" from "the HTTP route got there first" and announced a
        decision the row might contradict (T920). It is returned now for the same
        reason ``_persist_question_decision`` already was.
        """
        return await self.store.resolve_permission(request_id, decision, by, iso_now())

    async def _read_permission_row(self, request_id: str) -> dict[str, Any] | None:
        """Read one permission row back after a decision write (T920).

        A *method*, like :meth:`_read_question_row`: the lookup happens per call,
        so a store whose read seam is patched is the one that answers.
        """
        return await self.store.get_permission(request_id)

    # -- decision-card persistence hooks (contract §40) --------------------
    async def _persist_question(self, row: dict[str, Any]) -> None:
        await self.store.insert_question(row)

    async def _persist_question_decision(
        self,
        request_id: str,
        answers: list[list[str]],
        by: str,
        reason: str | None,
        status: str,
    ) -> bool:
        return await self.store.resolve_question(
            request_id,
            answers=answers,
            by=by,
            reason=reason,
            status=status,
            resolved_at=iso_now(),
        )

    async def _read_question_row(self, request_id: str) -> dict[str, Any] | None:
        """Read one card back after a failed write (T914).

        Deliberately a *method* rather than ``self.store.get_question`` handed to
        the manager: the lookup happens per call, so a store whose read seam is
        patched (tests park it, adapters wrap it) is the one that answers.
        """
        return await self.store.get_question(request_id)

    # -- lifecycle ---------------------------------------------------------
    async def start(self) -> None:
        if self._started:
            return
        await self.store.open()
        # Contract §28: a turn cannot outlive the process. Reset sessions that
        # still say "running" (a stop/crash mid-turn) and label their half-written
        # assistant row, so a client shows the real reason instead of a spinner
        # over an empty reply.
        await self._reconcile_interrupted_turns()
        await self.bus.start()
        # Contract §40: a card cannot survive the daemon that was showing it.
        # Mark every pending row expired *and* publish the resolution, so a
        # client reconnecting after the restart clears the dialog instead of
        # keeping a card the user can no longer affect.
        await self._expire_pending_questions()
        # Contract §21: neither can an approval. Same place, same reasoning, and
        # `reason="restart"` keeps it distinguishable from a timeout or a human
        # refusal (§21: nobody approved this, so `deny`/`system` is the honest
        # state).
        await self._expire_pending_permissions()
        if self.mcp is not None:
            # A broken connector is reported in ``mcp.status()``; it must not
            # prevent the runtime (and the built-in tools) from starting.
            await self.mcp.start_all()
        if self.skill_sources:
            # Warm the remote catalogues off the boot path: a dead origin costs
            # one timeout in the background, not a daemon that takes 5 s to
            # answer `/health`. `refresh_skills` never raises.
            self._skill_refresh_task = asyncio.create_task(self.refresh_skills())
        self._started = True

    async def _reconcile_interrupted_turns(self) -> None:
        """Reset stale `running` sessions after a restart (contract §28).

        Only a *session row* survives a restart, so this is the one place that
        knows a turn was cut off. The reset itself is idempotent; the assistant
        row gets an honest `interrupted` code when it never produced any text —
        a partial answer that did stream is left untouched. T951: leftover
        ``pending`` tool parts are closed here too, with the same ``restart``
        reason vocabulary the permission sweep uses, so history never renders
        a spinner for a call that died with the previous process.
        """
        await self._reconcile_pending_tool_parts()
        reset = getattr(self.store, "reset_running_sessions", None)
        if not callable(reset):
            return
        try:
            interrupted = await reset()
        except Exception:  # noqa: BLE001 - boot must not fail on a stale row
            log.warning("could not reset stale running sessions", exc_info=True)
            return
        for session_id in interrupted:
            try:
                rows = await self.store.list_messages(session_id, limit=1)
            except Exception:  # noqa: BLE001
                rows = []
            if not rows:
                continue
            row = rows[-1]
            if (row.get("role") or "") != "assistant":
                continue
            parts = await self.store.list_parts(row["id"])
            if any(
                (part.get("type") == "text") and (part.get("text") or "").strip() for part in parts
            ):
                continue
            data = dict(row.get("data") or {})
            if data.get("error"):
                continue
            data["error"] = "interrupted"
            data.setdefault("detail", "daemon stopped or restarted during the turn")
            await self.store.update_message(row["id"], data=data)
        if interrupted:
            log.info(
                "reset %d session(s) that were running across a restart: %s",
                len(interrupted),
                ", ".join(interrupted[:5]),
            )

    async def _reconcile_pending_tool_parts(self) -> None:
        """Close tool parts a dead process left ``status:"pending"`` (T951).

        The other half of the restart reconciliation: the permission/decision
        sweeps clear the approval bars, but a client that pulls
        ``GET /api/sessions/{id}/messages`` would still render a tool block that
        waits forever. Mark each leftover pending tool part as an interrupted
        error carrying the same ``reason="restart"`` the T928 permission sweep
        uses, so row / part / event agree. Completed/denied/error parts are
        untouched, and nothing is published on the bus here (the boot sweep in
        ``start()`` owns the single ``permission.resolved`` per row).
        """
        lister = getattr(self.store, "list_pending_tool_parts", None)
        if not callable(lister):
            return
        try:
            parts = await lister()
        except Exception:  # noqa: BLE001 - boot must not fail on a stale part
            log.warning("could not list pending tool parts on start", exc_info=True)
            return
        for part in parts:
            state = dict(part.get("state") or {})
            if state.get("status") != "pending":
                continue
            state["status"] = "error"
            state["error"] = "interrupted"
            state["reason"] = "restart"
            try:
                await self.store.upsert_part(dict(part, state=state))
            except Exception:  # noqa: BLE001 - one bad part must not stop the boot
                log.debug("could not reconcile tool part %s", part.get("id"), exc_info=True)
        if parts:
            log.info("reconciled %d pending tool part(s) across a restart", len(parts))

    async def stop(self) -> None:
        # Contract §28: a stopping daemon must not start a queued turn while the
        # agent is being torn down; the queue is in-process and dies with it.
        self._stopping = True
        self._prompt_queues.clear()
        self._queue_keys.clear()
        self._deleting.clear()
        for task in list(self._queue_tasks):
            task.cancel()
        self._queue_tasks.clear()
        # Design §6.5.5: a retire watcher outliving the daemon would keep an
        # `agent.start` reachable after teardown; cancel them with the drains.
        for watcher in list(self._break_retire_tasks):
            watcher.cancel()
        self._break_retire_tasks.clear()
        await self.agent.stop()
        if self.mcp is not None:
            await self.mcp.stop_all()
        task = getattr(self, "_skill_refresh_task", None)
        if task is not None and not task.done():
            task.cancel()
        await self.bus.stop()
        await self.store.close()
        # Close the default provider plus every foreign / retired instance this
        # runtime owns, so a daemon shutdown does not leak one HTTP client per
        # routed provider or per `set_default_model` switch.
        await self.close()
        self._started = False

    async def close(self) -> None:
        """Close every provider this runtime owns, once (idempotent).

        Providers are collected from the three places that can hold one: the
        current default, the routing cache, and :attr:`_retired_providers`.
        Retired instances were swapped out while a turn may still have been
        using them, so they survive until here — a daemon shutdown is the only
        moment where "no turn can still need that client" is guaranteed. There
        is no background reaper: the cost is a client kept alive slightly longer,
        the benefit is never closing an HTTP client under a running stream.

        Deduplicated by ``id()`` because the same instance can legitimately sit
        in more than one of those places (``_routed_instance`` reuses
        ``self.provider``); ``aclose`` must therefore run at most once each.
        Calling it twice is safe (the lists are emptied, and the providers
        themselves are idempotent) — ``stop()`` calls it as part of teardown.
        """

        candidates: list[Provider] = [getattr(self, "provider", None)]
        candidates.extend(self._provider_cache.values())
        candidates.extend(self._retired_providers)
        self._provider_cache.clear()
        self._retired_providers.clear()
        seen: set[int] = set()
        for provider in candidates:
            if provider is None or id(provider) in seen:
                continue
            seen.add(id(provider))
            close = getattr(provider, "aclose", None)
            if close is not None:
                await close()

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
            # Workspace identity files appended to the system prompt
            # (docs/IDENTITY-FILES.md). Read-only: names/statuses only, never
            # the file contents (the daemon is paired to a remote client).
            "identity": {
                "files": [dict(item) for item in self.identity_files],
                "chars": self.identity_chars,
            },
            # Runtime AGENTS.md project instructions (docs/AGENTS.md). Same
            # read-only rule: names/paths/statuses/sizes only, never the body.
            "instructions": {
                "files": [dict(item) for item in self.instructions_files],
                "chars": self.instructions_chars,
            },
            "model": getattr(provider, "model", None) or self.default_model,
            "model_source": getattr(provider, "source", "echo"),
            "provider_id": getattr(provider, "provider_id", None),
            # Bounded-context observability: stats of the last transcript
            # assembly plus the configured limits (`nini_core.context`).
            "context": self.agent.context_info(),
            # Prompt-engineering metadata (docs/PROMPT.md): version/profile/sizes
            # only — never the prompt text or identity file contents.
            "prompt": self.agent.prompt_info(),
            # Contract §24/§34: the checkpoint interval (`NINI_MAX_ITERATIONS`).
            "max_iterations": self.max_iterations,
            # Contract §34: automatic continuation + hard budgets, so a client
            # can label "已自动继续 ×N" and predict when the turn will wrap up.
            "max_auto_continues": self.max_auto_continues,
            "turn_budget_seconds": self.turn_budget_seconds,
            "turn_budget_tokens": self.turn_budget_tokens,
            # Contract §34 (2026-12-24): whether a budget hit opens the next
            # segment automatically, plus the whole-turn safety ceilings.
            "auto_continue_on_budget": self.auto_continue_on_budget,
            "turn_total_seconds": self.turn_total_seconds,
            "turn_total_tokens": self.turn_total_tokens,
            # 2026-12-31 stop-loss: hard ceiling on model rounds in one turn.
            "max_turn_steps": self.max_turn_steps,
            # 2026-12-31 stop-loss: configured provider/model fallback reference.
            "fallback_model": self.fallback_model,
        }

    # -- `/consolelog` (2026-12-08) ----------------------------------------
    def console_log(self, session_id: str, limit: int = 50) -> list[dict[str, Any]]:
        """Forward the in-memory model-call ring of the built-in agent.

        Process-local by design: nothing is written to the store and a restart
        starts empty. A runtime whose agent has no such hook answers ``[]`` so
        the route can decide the capability bit from the same probe.
        """
        hook = getattr(self.agent, "console_log", None)
        if not callable(hook):
            return []
        return list(hook(session_id, limit=limit))

    async def console_log_page(
        self, session_id: str, limit: int = 50, before: str | None = None
    ) -> dict[str, Any]:
        """One page of `/consolelog` history, newest first, plus live calls.

        Finished calls come from the v9 ``console_calls`` table, so the window
        survives a daemon restart; calls still in flight exist only in the
        in-memory ring and are prepended (deduped by `call_id`). If the store
        has no such table (a pre-v9 database, a test double, an I/O failure) the
        read falls back to the ring and says ``source: "memory"`` instead of
        failing the endpoint.
        """
        size = max(1, min(int(limit), 200))
        hook = getattr(self.agent, "console_log", None)
        memory_items: list[dict[str, Any]] = []
        running: list[dict[str, Any]] = []
        if callable(hook):
            memory_items = list(hook(session_id, limit=50))
            running = [item for item in memory_items if item.get("status") == "running"]
            running = sorted(
                running, key=lambda item: str(item.get("started_at") or ""), reverse=True
            )
        lister = getattr(self.store, "list_console_calls", None)
        if callable(lister):
            try:
                rows, has_more, next_before = await lister(session_id, size, before)
            except Exception:  # noqa: BLE001 - fall back to memory, never 500
                log.exception("console_calls read failed for %s; using the ring", session_id)
            else:
                merged: list[dict[str, Any]] = []
                seen: set[str] = set()
                if before is None:
                    for item in running:
                        merged.append({**item, "source": "live"})
                        seen.add(str(item.get("id")))
                for row in rows:
                    if str(row.get("id")) in seen:
                        continue
                    merged.append({**row, "source": "db"})
                # A live call newer than the newest persisted row must stay on
                # top; the ring is already newest-first.
                merged.sort(key=lambda item: str(item.get("started_at") or ""), reverse=True)
                page = merged[:size]
                more = has_more or len(merged) > size
                source = "db" if getattr(self.store, "persistent", False) else "memory"
                if source == "memory":
                    page = [{**item, "source": "memory"} for item in page]
                return {
                    "items": page,
                    "has_more": bool(more),
                    "next_before": page[-1]["id"] if more and page else None,
                    "source": source,
                }
        page = [{**item, "source": "memory"} for item in memory_items[:size]]
        return {"items": page, "has_more": False, "next_before": None, "source": "memory"}

    # -- writable roots (R1) -----------------------------------------------
    def root_set(self) -> RootSet:
        """``workspace`` ∪ every registered project root, as one value object."""
        return RootSet(self.workspace, (row["path"] for row in self._project_roots.values()))

    def trusted_roots(self) -> tuple[Path, ...]:
        """Paths where host/subagent tool calls need no approval.

        Data homes (NINI_HOME / skills_home / identity_home, with the `~/.nini`
        ancestor when a data home lives under it) plus the live writable root
        set (workspace ∪ every `projects.path` row). Read on demand so a project
        registered while the daemon runs takes effect on the next turn.
        """

        roots: list[Path] = []
        for item in (*self._data_trusted_roots, *self.root_set().allowed()):
            try:
                root = real_path(item)
            except OSError:  # pragma: no cover - defensive
                continue
            if root not in roots:
                roots.append(root)
        return tuple(roots)

    async def refresh_roots(self) -> None:
        """Reload registered roots from storage (the base has nothing to reload)."""

    async def workspace_roots(self) -> list[dict[str, Any]]:
        """Registered project roots, most recently used first."""
        return sorted(
            (dict(row) for row in self._project_roots.values()),
            key=lambda row: (str(row.get("last_used") or row.get("created_at") or ""), row["path"]),
            reverse=True,
        )

    async def register_workspace(self, path: str | Path, name: str | None = None) -> dict[str, Any]:
        """Make ``path`` writable, idempotently (same path never forks a row).

        The base implementation keeps the row in memory; :class:`SqliteRuntime`
        persists it into ``projects`` so a restart keeps the root.

        ``name`` is the optional display label a client typed. It is applied
        when given (a repeat registration renames the row); ``None`` keeps
        whatever name the row already has — the default ``<basename>-<id[:8]>``
        on first sight, a user-chosen name afterwards. It is never cleared.
        """
        return self._remember_root(path, name=name)

    async def unregister_workspace(self, path: str | Path) -> bool:
        """Drop a registered root; ``False`` when it was not registered (R4.1).

        The base implementation only forgets the row. A *session* is never
        touched: an existing ``cwd`` keeps pointing at its directory, it just
        stops being writable until the root is registered again.
        """
        resolved = real_path(path)
        return self._project_roots.pop(str(resolved), None) is not None

    async def sessions_under(self, root: str | Path, limit: int = 5) -> dict[str, Any]:
        """Sessions whose ``cwd`` is ``root`` or below it (R4.1 removal guard).

        → ``{"total": n, "sessions": [{id,title,cwd,updated_at}, ...]}`` with at
        most ``limit`` rows, newest first. The base implementation has no store
        to read, so it reports none.
        """
        return {"total": 0, "sessions": []}

    def _remember_root(self, path: str | Path, *, name: str | None = None) -> dict[str, Any]:
        resolved = real_path(path)
        key = str(resolved)
        now = iso_now()
        row = self._project_roots.get(key)
        if row is None:
            row = project_row(resolved, created_at=now, last_used=now)
        else:
            row = {**row, "last_used": now}
        if name:
            row["name"] = name
        self._project_roots[key] = row
        return row

    # -- provider routing --------------------------------------------------
    def _retire_provider(self, provider: Any) -> None:
        """Park ``provider`` so a turn still using it is not cut off.

        Called when an instance leaves the default slot or the routing cache.
        Identity-deduped (``is``, not equality: providers are not value objects)
        so a repeated switch cannot grow the list without bound.
        """

        if provider is None:
            return
        if any(existing is provider for existing in self._retired_providers):
            return
        self._retired_providers.append(provider)

    def _retire_cached_providers(self) -> None:
        """Retire every instance the routing cache holds, then empty it."""

        for cached in self._provider_cache.values():
            self._retire_provider(cached)
        self._provider_cache.clear()

    def _catalog_for_routing(self) -> Any:
        """The parsed ``providers.json`` for routing, re-read when it changes.

        The file is keyed by ``(path, mtime_ns, size)`` so an edited catalogue is
        picked up without a restart while a stable file costs one ``stat`` per
        turn. A missing/corrupt file yields ``None`` (routing then falls back to
        the default provider) instead of raising inside a turn.
        """

        from .providers import load, providers_path

        try:
            path = providers_path()
            stat = path.stat()
            stamp: Any = (str(path), stat.st_mtime_ns, stat.st_size)
        except OSError:
            stamp = ("", -1, -1)
        if stamp == self._provider_catalog_stamp:
            return self._provider_catalog_config
        self._provider_catalog_stamp = stamp
        # The catalogue may have moved a model to another provider; the cached
        # instances are parked (not closed) for the same reason a replaced
        # default is: a turn bound to one may still be streaming on it.
        self._retire_cached_providers()
        try:
            self._provider_catalog_config = load()
        except Exception:  # noqa: BLE001 - a broken file must not fail a turn
            log.debug("providers.json is unusable for provider routing", exc_info=True)
            self._provider_catalog_config = None
        return self._provider_catalog_config

    def _route_provider(self, ref: str | None) -> Provider | None:
        """Map a stored session model ref to a provider instance, or ``None``.

        Rules (never raises; any failure is a fallback to the default provider):

        * ``provider/model`` whose prefix names a catalogue provider → that
          provider + the trailing model id;
        * a bare model id → a provider that lists it (the ``default`` entry wins
          when several do);
        * anything else → ``None``.
        """

        try:
            return self._route_provider_impl(ref)
        except Exception:  # noqa: BLE001 - routing is best-effort, never a failure
            log.debug("could not route model %r to a provider", ref, exc_info=True)
            return None

    def _route_provider_impl(self, ref: str | None) -> Provider | None:
        stored = _clean_routing_ref(ref)
        if stored is None:
            return None
        catalog = self._catalog_for_routing()
        if catalog is None:
            return None
        entries = getattr(catalog, "providers", None) or {}
        if not entries:
            return None
        current_id = getattr(self.provider, "provider_id", None)
        if "/" in stored:
            prefix, _, rest = stored.partition("/")
            entry = entries.get(prefix)
            if entry is not None and rest:
                return self._routed_instance(entry, rest, current_id)
        matches = [entry for entry in entries.values() if entry.model(stored) is not None]
        if not matches:
            return None
        entry = self._prefer_default_provider(matches, catalog)
        return self._routed_instance(entry, stored, current_id)

    @staticmethod
    def _prefer_default_provider(matches: list[Any], catalog: Any) -> Any:
        """``default`` wins on a tie; otherwise a stable first-declared match."""

        default_ref = getattr(catalog, "default", None)
        if default_ref:
            from .providers import split_model_ref

            try:
                default_id, _ = split_model_ref(default_ref)
            except Exception:  # noqa: BLE001 - a malformed default is just no tie-break
                default_id = None
            for entry in matches:
                if entry.id == default_id:
                    return entry
        return matches[0]

    def _routed_instance(self, entry: Any, model_id: str, current_id: str | None) -> Provider:
        """A cached provider for ``(entry, model)``, reusing the current one.

        Reusing ``self.provider`` when the entry is the provider already in use
        keeps that instance's client/credentials (and matches the pre-router
        behaviour for the default provider). Foreign providers are built once
        and cached by ``(provider_id, model_id)``.
        """

        if current_id and entry.id == current_id:
            return self.provider
        key = (entry.id, model_id)
        instance = self._provider_cache.get(key)
        if instance is None:
            instance = self._provider_factory(entry, model_id)
            self._provider_cache[key] = instance
        return instance

    def set_default_model(self, ref: str) -> dict[str, Any]:
        """Point *new* sessions at ``provider/model`` without a restart.

        The catalogue is re-read from ``providers.json`` (so a daemon started
        before the user imported endpoints can still switch), the provider
        instance is rebuilt, and ``default_model`` is updated. Sessions already
        in the store keep the ``model`` string recorded on their row — this
        method never rewrites them.

        The previous default instance is *retired*, not closed: a turn that
        already bound it may still be streaming. :meth:`close` closes it later.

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
        # ADR-0010: switching the default model must carry the (possibly
        # model-specific) directive-delivery capability with it.
        replacement.mid_system_message = entry.supports_mid_system_message(model_id)

        previous = getattr(self, "provider", None)
        self.provider = replacement
        self.default_model = ref
        self.agent.provider = replacement
        self.agent.model = ref
        # The default changed: routing must not keep reusing the old instance for
        # this provider id, and the catalogue may have been edited to add it.
        self._retire_cached_providers()
        # Do **not** close `previous`: a turn that already bound it in
        # `_begin_turn` (`turn["provider"]`) may be mid-stream, and closing its
        # HTTP client would fail that request. It is retired and closed by
        # `close()` at shutdown instead.
        if previous is not replacement:
            self._retire_provider(previous)
        self._provider_catalog_stamp = _CATALOG_UNLOADED
        return self.info()

    @property
    def latest_seq(self) -> int:
        return self.bus.latest_seq

    # -- sessions ----------------------------------------------------------
    async def list_sessions(
        self,
        limit: int = 50,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> list[Any]:
        page, _ = await self.store.list_sessions_page(
            limit, include_all=include_all, parent_id=parent_id, project_id=project_id
        )
        return [build_session(row) for row in page]

    async def page_sessions(
        self,
        limit: int = 50,
        before: SessionBefore | None = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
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

        `project_id` narrows both the page and its cursor to one project's row
        set: `has_more` / `next_before` then describe the filtered list only,
        and the cursor still resumes inside that filter (`WHERE project_id = ?`
        is part of every page query).
        """
        rows, has_more = await self.store.list_sessions_page(
            limit,
            before,
            include_all=include_all,
            parent_id=parent_id,
            project_id=project_id,
        )
        cursor = (str(rows[-1].get("updated_at") or ""), str(rows[-1]["id"])) if rows else None
        return [build_session(row) for row in rows], has_more, cursor

    async def list_pinned_sessions(
        self, limit: int = 50, *, project_id: str | None = None
    ) -> list[Any]:
        """Contract §32: the `pinned` block (`pinned_at DESC, updated_at DESC`).

        `project_id` keeps another project's pins out of this project's view.
        """
        rows = await self.store.list_pinned_sessions(limit, project_id=project_id)
        return [build_session(row) for row in rows]

    # -- projects (Phase B: "project → many sessions") ----------------------
    async def list_projects(self) -> list[dict[str, Any]]:
        """Every project row plus its root-session count, most recently used first.

        The service's ``GET /api/projects`` is the only caller. Order is
        ``last_used DESC`` with an unused project (``last_used IS NULL``) after
        every used one, then ``path`` so the order is total. ``sessions`` counts
        **root** sessions of that project: a subagent is part of its parent's
        conversation, not a second entry in the sidebar.

        A runtime without a `projects` table answers ``[]`` (an empty table is
        the same shape), never an error.
        """
        rows: list[dict[str, Any]] = []
        seen: set[str] = set()
        stored = await self.store.list_projects()
        merged = [*stored, *self._project_roots.values()]
        for row in merged:
            ident = str(row.get("id") or "")
            if not ident or ident in seen:
                continue
            seen.add(ident)
            rows.append(dict(row))
        counts = await self.store.count_root_sessions(sorted(seen))
        items = [
            {
                "id": str(row["id"]),
                "path": row.get("path"),
                "name": str(row.get("name") or ""),
                "remote": row.get("remote"),
                "last_used": wire_timestamp(row.get("last_used")),
                "sessions": int(counts.get(str(row["id"]), 0)),
            }
            for row in rows
        ]
        items.sort(
            key=lambda item: (
                item["last_used"] is not None,
                str(item["last_used"] or ""),
                str(item["path"] or ""),
            ),
            reverse=True,
        )
        return items

    async def get_project(self, identifier: str) -> dict[str, Any] | None:
        """Resolve a project by **id or absolute path** (``GET /api/sessions?project``).

        A project id is 12 hex chars, so an id lookup is tried first and a path
        only when that misses; the path goes through
        :func:`nini_core.roots.real_path` so ``/Users/x/../x``, a symlinked root
        and a trailing slash all land on the same ``projects.path`` row the
        session filter compares against. ``None`` means "no such project" and is
        what the route turns into ``404 project_not_found``.
        """
        value = (identifier or "").strip()
        if not value:
            return None
        row = await self.store.get_project(value)
        if row is not None:
            return row
        # Stores that do not persist `projects` (the memory/runtime stub twin)
        # still know their roots from the RootSet cache.
        for cached in self._project_roots.values():
            if str(cached.get("id")) == value:
                return dict(cached)
        if "/" in value or "\\" in value or value.startswith("~"):
            resolved = str(real_path(value))
            row = await self.store.find_project(resolved)
            if row is not None:
                return row
            for path, cached in self._project_roots.items():
                if str(path) == resolved:
                    return dict(cached)
        return None

    async def pin_session(self, session_id: str, pinned: bool = True) -> Any:
        """Pin or unpin a session (contract §32). Idempotent by stored state.

        `pinned_at` is set once (the first pin wins) and cleared on unpin; the
        session's `updated_at` is *not* touched, so pinning never reorders the
        `items` page or invalidates a client's cursor. The `session.updated`
        event is published only when the stored state actually changed, so two
        clients pinning at once produce one event, not two.
        """
        if await self.store.get_session(session_id) is None:
            raise SessionNotFound(session_id)
        changed = await self.store.set_session_pinned(session_id, iso_now() if pinned else None)
        row = await self.store.get_session(session_id)
        if row is None:  # deleted while pinning; do not publish a phantom event
            raise SessionNotFound(session_id)
        session = build_session(row)
        if changed:
            await self.bus.publish("session.updated", session_id, {"session": _json(session)})
        return session

    async def set_session_model(self, session_id: str, ref: str) -> Any:
        """Point an **existing** session's future turns at ``provider/model``.

        Every turn routes its provider from the ``model`` recorded on the session
        row (:meth:`_route_provider`), so switching models inside a conversation
        means rewriting that one column. :meth:`set_default_model` deliberately
        does not do it — it only aims *new* sessions at the new default — and
        that is why the two entry points exist side by side.

        The ref is validated **read-only** against the routing catalogue before
        anything is written: a session must never end up pinned to a model string
        that no provider can route, because such a turn would silently fall back
        to the default gateway (or 503 with ``model_not_found``). A malformed ref
        is ``invalid_model_ref``; a ref the catalogue cannot route is
        ``model_not_found`` — the same codes ``PUT /api/providers/default`` uses.

        Only ``sessions.model`` changes. ``updated_at`` / ``pinned_at`` / ``status``
        are left byte-identical, exactly like :meth:`rename_session` and
        :meth:`update_session`: an edit must never reorder ``items``, invalidate a
        paging cursor, or move a pinned row. A turn that is already running is
        untouched — it bound its provider when it started (``turn["provider"]``);
        only the *next* turn sees the new model.

        One ``session.updated`` carrying the full session is published when the
        stored model actually changed; switching to the same ref is a no-op and
        emits nothing. Unknown session → :class:`SessionNotFound`.
        """
        from .providers import ProviderConfigError, split_model_ref

        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        clean = str(ref or "").strip()
        if str(row.get("agent") or "") == ECHO_AGENT:
            raise NiniError(
                "echo sessions have no model; nothing runs on them", code="model_not_applicable"
            )
        try:
            split_model_ref(clean)
        except ProviderConfigError as exc:
            raise NiniError(str(exc), code="invalid_model_ref") from exc
        self._assert_model_routable(clean)
        pre_changed = str(row.get("model") or "") != clean
        # T933: the store's conditional UPDATE decides whether this caller is
        # the one that changed the row. Two writers that both compared stale
        # reads produce exactly one `session.updated`, not two.
        changed = False
        if pre_changed:
            changed = await self.store.update_session(session_id, model=clean)
        fresh = await self.store.get_session(session_id)
        if fresh is None:  # deleted while switching; do not publish a phantom event
            raise SessionNotFound(session_id)
        session = build_session(fresh)
        if changed:
            await self.bus.publish("session.updated", session_id, {"session": _json(session)})
        return session

    async def rename_session(self, session_id: str, title: str) -> Any:
        """Rename a session (contract §35). Only the title changes.

        `updated_at`, `pinned_at`, `status` and every other column are left
        exactly as they were: a rename must not reorder `items`, invalidate a
        client's paging cursor, or move a pinned session. The caller (the
        service route) validates the title; this method still rejects a blank or
        oversized one so a non-HTTP caller cannot store garbage.

        One `session.updated` carrying the full session is published when the
        stored title actually changed, so a second client sees the new name
        without polling. Renaming to the same title is a no-op and emits nothing.
        """
        clean = title.strip()
        if not 1 <= len(clean) <= SESSION_TITLE_MAX:
            raise ValueError(f"title must be 1..{SESSION_TITLE_MAX} characters")
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        changed = False
        if str(row.get("title") or "") != clean:
            # T933: `changed` comes from the conditional UPDATE (rowcount), not
            # from the stale local compare above.
            changed = await self.store.update_session(session_id, title=clean)
        fresh = await self.store.get_session(session_id)
        if fresh is None:  # deleted while renaming; do not publish a phantom event
            raise SessionNotFound(session_id)
        session = build_session(fresh)
        if changed:
            await self.bus.publish("session.updated", session_id, {"session": _json(session)})
        return session

    async def update_session(
        self,
        session_id: str,
        *,
        title: str | None = None,
        cwd: str | None = None,
    ) -> Any:
        """Apply the optional fields of ``PATCH /api/sessions/{id}`` (R2).

        ``title`` keeps the §35 rules; ``cwd`` moves **future** turns only —
        messages are never rewritten — and is validated against the writable
        root set (``RootNotAllowed`` for an outside path). A move also refreshes
        ``project_id``/``path`` from the ``RootSet`` root that now holds the
        directory, using the v5 migration's rule (relative path, ``""`` at root).

        ``updated_at`` is deliberately untouched for both, exactly like
        ``rename_session`` (§14 / §35): the history list must not reorder and a
        paging cursor must not be invalidated by an edit. One ``session.updated``
        is published when anything actually changed.
        """
        if title is None and cwd is None:
            raise ValueError("update_session needs a title or a cwd")
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        updates: dict[str, Any] = {}
        if title is not None:
            clean = title.strip()
            if not 1 <= len(clean) <= SESSION_TITLE_MAX:
                raise ValueError(f"title must be 1..{SESSION_TITLE_MAX} characters")
            if str(row.get("title") or "") != clean:
                updates["title"] = clean
        if cwd is not None:
            await self.refresh_roots()
            resolved = self._resolve_cwd(cwd)
            if str(row.get("cwd") or "") != str(resolved):
                updates["cwd"] = str(resolved)
                # Same filing rule as `create_session`: the project row exists
                # afterwards, so the moved session shows up under its project.
                project, relative = await self._file_under_project(resolved, iso_now())
                updates["project_id"] = project
                updates["path"] = relative
        changed = False
        if updates:
            # T933: publish only when this conditional UPDATE won the change.
            changed = await self.store.update_session(session_id, **updates)
        fresh = await self.store.get_session(session_id)
        if fresh is None:  # deleted while patching; do not publish a phantom event
            raise SessionNotFound(session_id)
        session = build_session(fresh)
        if changed:
            await self.bus.publish("session.updated", session_id, {"session": _json(session)})
        return session

    # -- T812: virtual echo fallback ----------------------------------------
    def _echo_root(self) -> Path:
        """`$NINI_HOME/echo` (0700), created on demand; never a writable root.

        The daemon's private home is in `FileService.private`, so every file
        route refuses to serve anything under it — the echo project exists only
        as a session bucket and is filtered out of `/api/projects`/workspaces.
        """
        home = self._identity_home or (Path.home() / ".nini")
        root = home.expanduser() / ECHO_AGENT
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        with contextlib.suppress(OSError):
            os.chmod(root, 0o700)
        return root

    def validate_model_ref(self, ref: str) -> None:
        """Public wrapper for the HTTP create path (T812 nini model picker)."""
        self._assert_model_routable(ref)

    def _assert_model_routable(self, ref: str) -> None:
        """Validate one `provider/model` ref against the routing catalogue.

        Shared by `create_session` (nini keeps a model picker) and
        `set_session_model`. Raises `NiniError(code=invalid_model_ref|model_not_found)`
        exactly like before; callers map it to 422.
        """
        from .providers import ProviderConfigError, split_model_ref

        clean = str(ref or "").strip()
        try:
            provider_id, model_id = split_model_ref(clean)
        except ProviderConfigError as exc:
            raise NiniError(str(exc), code="invalid_model_ref") from exc
        catalog = self._catalog_for_routing()
        entry = (getattr(catalog, "providers", None) or {}).get(provider_id)
        if entry is None:
            raise NiniError(
                f"unknown provider {provider_id!r} in providers.json",
                code="model_not_found",
            )
        if entry.models and entry.model(model_id) is None:
            raise NiniError(
                f"provider {provider_id!r} does not list model {model_id!r}",
                code="model_not_found",
            )
        if self._route_provider(clean) is None:
            raise NiniError(f"cannot route model {clean!r} to a provider", code="model_not_found")

    async def bind_session_agent(
        self,
        session_id: str,
        agent: str | None,
        model: str | None = None,
    ) -> Any:
        """T812: host-only rebinding of a session to an engine/agent.

        ``agent=None`` means the built-in nini engine (`sessions.agent = NULL`);
        its model is the explicit ``model`` or the runtime default, validated.
        Any other id stores that agent and the model the caller resolved for it
        (an agent owns its model, so the service never lets a client pick one).
        ``echo`` is reserved for the server-side fallback only — a client asking
        for it is `invalid_agent` and never reaches this branch through HTTP.
        """
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        if agent == ECHO_AGENT:
            raise NiniError(
                "echo is a server-side fallback and cannot be set", code="invalid_agent"
            )
        if agent:
            target_agent = agent
            target_model = model
        else:
            target_agent = None
            target_model = model or self.default_model
            if model:
                self._assert_model_routable(model)
        updates: dict[str, Any] = {}
        if row.get("agent") != target_agent:
            updates["agent"] = target_agent
        if str(row.get("model") or "") != str(target_model or ""):
            updates["model"] = target_model
        changed = False
        if updates:
            # T933: the store's conditional UPDATE decides who announces.
            changed = await self.store.update_session(session_id, **updates)
        fresh = await self.store.get_session(session_id)
        if fresh is None:
            raise SessionNotFound(session_id)
        session = build_session(fresh)
        if changed:
            await self.bus.publish("session.updated", session_id, {"session": _json(session)})
        return session

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
        *,
        parent_id: str | None = None,
        label: str | None = None,
        agent: str | None = None,
        project_marker: str | None = None,
        owner_code_id: str | None = None,
    ) -> Any:
        """Create a session. Additive §33: `parent_id`/`label` make a subagent.

        ADR-0006: `agent` records which configured agent owns the session. The
        single-agent daemon never passes it, so every row it writes keeps
        `sessions.agent = NULL` and the wire shape is unchanged.

        T803: `owner_code_id` is the pairing digest of the **guest** that asked
        for the session (`None` = the host). It is stored, returned for host
        audit and used by the service's visibility rule; it never reaches a
        prompt.

        The HTTP surface never passes them (clients are read-only towards
        subagents); the engine and tests do. `kind` is derived from `parent_id`
        by the store, so a caller cannot create an inconsistent row.
        """
        if parent_id is not None:
            parent = await self.store.get_session(parent_id)
            if parent is None:
                raise SessionNotFound(parent_id)
        stamp = iso_now()
        echo_bucket = agent == ECHO_AGENT or project_marker == ECHO_AGENT
        if echo_bucket:
            # T812: the echo project is an *archive* bucket, not a writable
            # root. Engine can still be nini (agent permitted, project not):
            # then only the filing changes, never the model.
            directory = self._echo_root()
            if agent == ECHO_AGENT:
                model = None
            project, relative = ECHO_AGENT, ""
        else:
            # A root registered while the daemon runs (POST /api/workspaces) must
            # be honoured by the very next session, so re-read before validating.
            await self.refresh_roots()
            directory = self._resolve_cwd(cwd)
            # Validation is the HTTP layer's job (`validate_model_ref`); engine
            # callers (subagents) pass the parent's bare model id unchanged.
            project, relative = await self._file_under_project(directory, stamp)
        row = {
            "id": new_id("ses"),
            "title": (title or "New session").strip() or "New session",
            "cwd": str(directory),
            "model": (
                None if agent == ECHO_AGENT else (model if agent else (model or self.default_model))
            ),
            "status": "idle",
            "created_at": stamp,
            "updated_at": stamp,
            "parent_id": parent_id or None,
            "kind": "subagent" if parent_id else "root",
            "label": (label or "subagent") if parent_id else None,
            "agent": agent,
            "project_id": project,
            "path": relative,
            "owner_code_id": owner_code_id,
        }
        await self.store.insert_session(row)
        await self.bus.publish("session.created", row["id"], {"session": _json(build_session(row))})
        if row["parent_id"]:
            await self.publish_subagents(row["parent_id"])
        return build_session(row)

    async def publish_subagents(self, parent_id: str) -> dict[str, Any]:
        """Emit one ``session.subagents`` on the parent stream (contract §33).

        Called on child create/status change/delete. The payload is the same
        aggregate REST shape, so a client updates the collapsed row without
        loading any child transcript.
        """
        summary = await self.store.subagent_summary(parent_id)
        await self.bus.publish(
            "session.subagents",
            parent_id,
            {"session_id": parent_id, **summary},
        )
        return summary

    async def subagent_summary(self, parent_id: str) -> dict[str, Any]:
        return await self.store.subagent_summary(parent_id)

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        return await self.store.subagent_summaries(parent_ids)

    async def get_session(self, session_id: str) -> Any:
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        return build_session(row)

    async def delete_session(self, session_id: str) -> None:
        """Permanently delete a session and everything it owns (contract §30).

        Order matters:

        1. drop the queue and abort the live turn — no writer can add a row or
           an event while the delete runs;
        2. collect the upload references of this session *before* its rows go;
        3. delete every DB row (messages/parts/permissions/events/prompt_keys/
           session) and then publish the single ``session.deleted`` tombstone;
        4. delete the upload files nothing else references, and nothing else.

        Workspace files are never touched: only ``<uploads_dir>/<sha256>.<ext>``
        paths that belong to this session's attachments are candidates, and each
        one is re-checked against the remaining messages/parts first.
        """
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        # Two concurrent DELETEs must not each publish a tombstone (§30: exactly
        # one event survives). Check-and-add has no await between, so it is
        # atomic on the event loop.
        if session_id in self._deleting:
            raise SessionNotFound(session_id)
        self._deleting.add(session_id)
        try:
            await self._delete_session_locked(session_id)
        finally:
            self._deleting.discard(session_id)

    async def _delete_session_locked(self, session_id: str) -> None:
        row = await self.store.get_session(session_id) or {}
        parent_id = row.get("parent_id") or None
        # Contract §33: deleting a parent cascades. Descendants are collected
        # first (the recursive query needs the rows), then each child's live
        # turn/queue is stopped so nothing writes after the delete.
        descendants = await self.store.descendant_ids(session_id)
        child_uploads: dict[str, dict[str, str | None]] = {}
        for child_id in descendants:
            self._take_queue(child_id)
            await self.agent.abort(child_id, wait=True, timeout=5.0)
            await self.agent.cancel_background(child_id)
            self.permissions.clear_session(child_id)
            self.questions.clear_session(child_id)
            child_uploads[child_id] = await self._session_uploads(child_id)
        # Queued prompts never became rows, so their attachments are collected
        # from the in-memory queue before it is drained (contract §30).
        queued = self._queue_uploads(session_id)
        # Contract §28: queued prompts die with the session; clearing first also
        # stops the turn-done hook from draining one into a deleted session.
        self._take_queue(session_id)
        await self.agent.abort(session_id, wait=True, timeout=5.0)
        # T808: a background compaction or a queued ledger save must not write
        # after the rows are gone (and must not publish for a dead session).
        await self.agent.cancel_background(session_id)
        # Contract §23: session scopes die with the session.
        self.permissions.clear_session(session_id)
        # Contract §40: so do its decision cards (rows are deleted just below).
        self.questions.clear_session(session_id)
        uploads = await self._session_uploads(session_id)
        for sha256, mime in queued.items():
            uploads.setdefault(sha256, mime)
        # Contract §29: the process-local last-turn summary goes with the rows.
        self.agent.forget_session(session_id)
        for child_id in descendants:
            self.agent.forget_session(child_id)
        # `/loop`: a deleted session keeps neither state nor bypass.
        self.loop.forget(session_id)
        for child_id in descendants:
            self.loop.forget(child_id)
        await self.store.delete_session(session_id)
        # Published *after* the rows are gone, so this is the only event each
        # session keeps: clients still learn that the id was deleted. Children
        # first, then the parent (the tombstone the caller asked for).
        for child_id in descendants:
            await self.bus.publish("session.deleted", child_id, {"session_id": child_id})
        await self.bus.publish("session.deleted", session_id, {"session_id": session_id})
        if parent_id and await self.store.get_session(parent_id) is not None:
            await self.publish_subagents(parent_id)
        await self._prune_uploads(session_id, uploads)
        for child_id, child_refs in child_uploads.items():
            await self._prune_uploads(child_id, child_refs)

    # -- upload pruning (contract §30) -------------------------------------
    @staticmethod
    def _remember_upload(found: dict[str, str | None], attachment: Any) -> None:
        """Record one attachment's upload as ``{sha256: mime}`` (ignore others)."""

        if not isinstance(attachment, dict):
            return
        sha256 = attachment.get("sha256")
        if not _is_sha256(sha256):
            return
        mime = attachment.get("mime")
        found[sha256] = mime if mime in UPLOAD_MIME_EXT else None

    def _queue_uploads(self, session_id: str) -> dict[str, str | None]:
        """Uploads referenced by prompts still waiting in the queue.

        A queued prompt never became a message row, so the DB scan cannot see
        its attachments; without this pass its image would leak on delete.
        """
        found: dict[str, str | None] = {}
        for item in self._prompt_queues.get(session_id) or []:
            for attachment in item.get("attachments") or []:
                self._remember_upload(found, attachment)
        return found

    def _queued_uploads_elsewhere(self, session_id: str) -> set[str]:
        """sha256 values another session's prompt queue still waits on.

        Those queues are in-process only (never rows), so a DB scan alone would
        delete an image a *different* queued prompt still needs.
        """
        sha_values: set[str] = set()
        for other, items in self._prompt_queues.items():
            if other == session_id:
                continue
            for item in items:
                for attachment in item.get("attachments") or []:
                    sha256 = attachment.get("sha256") if isinstance(attachment, dict) else None
                    if _is_sha256(sha256):
                        sha_values.add(sha256)
        return sha_values

    async def _session_uploads(self, session_id: str) -> dict[str, str | None]:
        """``{sha256: mime}`` for every image this session references.

        Both places are scanned: ``message.data.attachments`` (the prompt body)
        and ``part.state`` (the mirrored `file` part). Only well-formed
        ``sha256`` values from the uploads API are collected — an arbitrary
        attachment that happens to be a workspace path is never a candidate.
        """
        found: dict[str, str | None] = {}
        for message in await self.store.list_all_messages(session_id):
            for attachment in (message.get("data") or {}).get("attachments") or []:
                self._remember_upload(found, attachment)
        for part in await self.store.list_parts_for_session(session_id):
            self._remember_upload(found, part.get("state"))
        return found

    async def _prune_uploads(self, session_id: str, uploads: dict[str, str | None]) -> list[str]:
        """Delete the upload files of a deleted session that nothing else uses.

        Reference check: a file survives if any remaining message or part still
        mentions its ``sha256`` or its ``up_<sha24>`` id (both are needles, so a
        row that kept only the id is honoured), or if another session's in-memory
        prompt queue still waits on it. Nothing outside ``uploads_dir`` is ever a
        candidate, and a symlink/irregular file is left alone.
        """
        if not uploads:
            return []
        needles: dict[str, str] = {}
        for sha256 in uploads:
            needles[sha256] = sha256
            needles[f"up_{sha256[:24]}"] = sha256
        referenced = await self.store.referenced_uploads(list(needles))
        live = {needles[needle] for needle in referenced}
        live |= self._queued_uploads_elsewhere(session_id)
        root = Path(self.uploads_dir)
        removed: list[str] = []
        for sha256, mime in uploads.items():
            if sha256 in live:
                continue
            path = self._upload_path(root, sha256, mime)
            if path is None:
                continue
            try:
                path.unlink()
            except FileNotFoundError:
                continue
            except OSError as exc:  # noqa: BLE001 - a file we cannot remove
                log.warning("could not delete upload %s: %s", path.name, exc)
                continue
            removed.append(path.name)
        return removed

    @staticmethod
    def _upload_path(root: Path, sha256: str, mime: str | None) -> Path | None:
        """The regular file an upload id maps to, or ``None`` (never a symlink).

        The name is rebuilt from the sha256 plus the extension of the declared
        MIME; a stored file whose MIME was lost is still found by scanning for
        ``<sha256>.<known ext>``. The result must be a direct regular child of
        the uploads directory — the guard that keeps workspace files safe.
        """
        try:
            root_resolved = root.resolve()
        except OSError:  # pragma: no cover - defensive
            return None
        candidates: list[Path] = []
        if mime in UPLOAD_MIME_EXT:
            candidates.append(root / f"{sha256}.{UPLOAD_MIME_EXT[mime]}")
        else:
            for ext in UPLOAD_MIME_EXT.values():
                candidates.append(root / f"{sha256}.{ext}")
        for candidate in candidates:
            try:
                info = candidate.lstat()
            except (FileNotFoundError, NotADirectoryError):
                continue
            if not stat.S_ISREG(info.st_mode):
                continue
            if candidate.is_symlink():  # pragma: no cover - lstat already says no
                continue
            if candidate.parent.resolve() != root_resolved:
                continue
            return candidate
        return None

    async def list_messages(self, session_id: str, limit: int = 200) -> list[Any]:
        if await self.store.get_session(session_id) is None:
            raise SessionNotFound(session_id)
        return await self._messages_with_parts(session_id, limit)

    async def history_page(
        self,
        session_id: str,
        *,
        limit: int,
        before: str | None = None,
        window: int = SNAPSHOT_MESSAGE_LIMIT,
    ) -> dict[str, Any]:
        """One page of the serving window, reading only the rows that page needs (T1220).

        The route contract is unchanged: the window is the newest ``window``
        messages, seq numbering is the same one-scale numbering (`base = 1`
        when the session is longer than the window), and ``truncated`` means
        "older messages exist that this window cannot reach". The store answers
        the page from one consistent read (T1396) — count, cursor anchor and
        page rows come from the same snapshot — and parts / authors are fetched
        for the page rows alone.

        Returns ``{"items", "has_more", "oldest_seq", "truncated"}`` — the same
        page fields the route serves.
        """
        if await self.store.get_session(session_id) is None:
            raise SessionNotFound(session_id)
        window = max(1, int(window))
        limit = max(0, int(limit))
        reader = getattr(self.store, "messages_window_page", None)
        if callable(reader):
            # T1396: count, cursor anchor and page rows come from one store
            # read, so a concurrent insert cannot leave the width / offset
            # stale and drop a just-persisted message from the page.
            page = await reader(session_id, window=window, limit=limit, before=before)
            total = int(page["total"])
            if total <= 0:
                return {"items": [], "has_more": False, "oldest_seq": None, "truncated": False}
            rows = list(page["rows"])
            base = int(page["base"])
            start = int(page["start"])
            truncated = total > window
            items = await self._rows_with_parts(session_id, rows)
            has_more = start > 0 or (truncated and bool(items) and start == 0)
            oldest_seq = base + start + 1 if items else None
            return {
                "items": items,
                "has_more": has_more,
                "oldest_seq": oldest_seq,
                "truncated": truncated,
            }
        # Legacy store without the single-statement reader: same contract, but
        # the count/cursor/slice reads are separate statements.
        total = await self.store.count_messages(session_id)
        if total <= 0:
            return {"items": [], "has_more": False, "oldest_seq": None, "truncated": False}
        width = min(total, window)
        truncated = total > window
        base = 1 if truncated else 0
        end = await self._window_cursor(session_id, before, base, width)
        start = max(0, end - limit)
        length = end - start
        rows = (
            await self.store.list_messages_slice(session_id, width - end, length)
            if length > 0
            else []
        )
        items = await self._rows_with_parts(session_id, rows)
        has_more = start > 0 or (truncated and bool(items) and start == 0)
        oldest_seq = base + start + 1 if items else None
        return {
            "items": items,
            "has_more": has_more,
            "oldest_seq": oldest_seq,
            "truncated": truncated,
        }

    async def _window_cursor(
        self, session_id: str, before: str | None, base: int, width: int
    ) -> int:
        """Index in the serving window where the requested page ends (see `_paged`)."""
        if before is None or before == "":
            return width
        token = str(before).strip()
        if token.isdigit():
            return max(0, min(int(token) - 1 - base, width))
        newer = await self.store.message_newer_count(session_id, token)
        if newer is None or newer >= width:
            return 0
        return width - 1 - newer

    async def search_messages(self, query: str, limit: int = 20) -> dict[str, Any]:
        """Transcript search across **every** session this runtime owns.

        Additive, non-contract extension (see `api.py`): the service calls it
        through `getattr` and keeps working with a runtime that does not have
        it. The answer is `{items, has_more, degraded}` where each item is
        `{session, message_id, body, score}` — raw text, best hit first, so the
        service can build the client's snippet without the store knowing about
        the wire format. Scope is the store's own database: there is no
        path/session argument a caller could point somewhere else with.
        """
        return await self.store.search_messages(query, limit)

    async def search_recent(
        self,
        query: str,
        limit: int = 20,
        *,
        before_t: str | None = None,
        before_message_id: str | None = None,
    ) -> dict[str, Any]:
        """Newest-first transcript search, one keyset page (T673).

        Additive, non-contract extension like :meth:`search_messages`: the
        service reaches it through `getattr`, and `/api/info` only advertises
        `search.recent` when this method exists **and** the route does. The page
        is ordered by the message's own time, and `before_t` /
        `before_message_id` are that same key, so a client can merge pages from
        several machines without translating between two orderings.
        """
        return await self.store.search_recent(
            query, limit, before_t=before_t, before_message_id=before_message_id
        )

    async def compact(self, session_id: str, keep: int = 6) -> dict[str, Any]:
        """`/compact`: fold the older transcript into one summary (2026-12-08).

        Returns the public result the REST route answers and the
        ``context.compacted`` event carries. All typed refusals come from the
        engine: :class:`SessionBusy` (turn running → 409 ``turn_running``),
        :class:`CompactRunning` (409 ``compact_running``),
        :class:`NothingToCompact` (400), :class:`CompactFailed` (502).

        The store owns the summary (``sessions.metadata.compaction``), so this
        needs no runtime-level state of its own — which is what makes the floor
        and summary survive a restart.
        """
        return await self.agent.compact(session_id, keep=keep)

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

    def last_turn(self, session_id: str) -> dict[str, Any] | None:
        """Summary of the last finished turn (additive, process-local).

        Contract §29: a client that connects *after* a turn ended can render
        "完成 · N 步 / 空响应 / 已中止" from ``GET /api/sessions/{id}.last_turn``
        instead of replaying the log. ``snapshot`` keeps its frozen three keys.
        """
        return self.agent.last_turn(session_id)

    async def _messages_with_parts(self, session_id: str, limit: int) -> list[Any]:
        rows = await self.store.list_messages(session_id, limit)
        return await self._rows_with_parts(session_id, rows)

    async def _client_request_ids(
        self, session_id: str, message_ids: Sequence[str]
    ) -> dict[str, str]:
        """Read the existing prompt-key ledger backwards (T1229, read-only).

        The claim table stays the single source of truth for idempotency; this
        only answers ``message_id -> key`` so the read paths can expose the key
        the prompt was sent with. A runtime/store that predates the lookup
        simply answers ``{}`` (old messages read as no key).
        """
        reader = getattr(self.store, "prompt_keys_for_messages", None)
        if not callable(reader) or not message_ids:
            return {}
        return await reader(session_id, message_ids)

    async def _rows_with_parts(self, session_id: str, rows: list[dict[str, Any]]) -> list[Any]:
        grouped: dict[str, list[dict[str, Any]]] = {}
        # Only the parts of the messages on this page are needed; reading every
        # part of the session was the dominant cost of a 50-message snapshot on
        # sessions with thousands of messages.
        parts = await self.store.list_parts_for_messages([row["id"] for row in rows])
        for part in parts:
            grouped.setdefault(part["message_id"], []).append(part)
        for items in grouped.values():
            items.sort(key=lambda item: int(item.get("idx") or 0))
        # T816: the author is a *read-side* join, one query for the page. It is
        # deliberately not a column on `messages`: this is the only place identity
        # is merged into a message view, and the transcript builder never comes
        # through here (see `nini_core.authors`).
        authors = await self.store.message_authors(
            session_id, message_ids=[row["id"] for row in rows]
        )
        # T1229: same read-side join for the prompt key (no new column; the
        # existing `prompt_keys` ledger is read backwards).
        client_ids = await self._client_request_ids(session_id, [row["id"] for row in rows])
        return [
            build_message(
                {
                    **row,
                    "author": authors.get(row["id"]) or {"kind": "unknown"},
                    "client_request_id": client_ids.get(row["id"]),
                },
                parts=[_json(build_part(part)) for part in grouped.get(row["id"], [])],
            )
            for row in rows
        ]

    async def participants(self, session_id: str) -> list[dict[str, Any]]:
        """Guests who spoke in this session (T816), deduped by pairing id.

        Additive: the service reaches it through `getattr`, so a runtime without
        it simply reports no roster. Ids/labels only — never a pairing digest.
        """
        reader = getattr(self.store, "session_participants", None)
        if not callable(reader):
            return []
        return await reader(session_id)

    async def list_parts(self, message_id: str) -> list[Any]:
        return [build_part(row) for row in await self.store.list_parts(message_id)]

    # -- skills ------------------------------------------------------------
    @property
    def skills(self) -> list[Skill]:
        """Installed skills (lazy scan of project + ``<home>/skills`` + remote)."""

        if self._skills is None:
            self._skills = load_skills(home=self.skills_home, project_root=self.workspace)
            self._skills_auto = True
        return self._skills

    # -- per-session skill resolution (T1287) --------------------------------
    def _remote_entries(self) -> list[Skill]:
        return [skill for skill in (self._skills or ()) if skill.path.startswith("remote:")]

    def _project_root_for_cwd(self, cwd: str | None) -> Path:
        """The project root a session ``cwd`` belongs to (workspace fallback)."""

        if cwd:
            root_set = self.root_set()
            try:
                resolved = root_set.resolve(cwd)
            except Exception:  # noqa: BLE001 - RootNotAllowed -> workspace fallback
                return self.workspace
            return root_set.root_for(resolved)
        return self.workspace

    def _session_skill_list(self, cwd: str | None) -> list[Skill]:
        """Skills visible to one session (project skills isolated by cwd).

        An explicit ``skills=`` list passed to the constructor (or pinned by a
        test) is returned verbatim. Otherwise the project root comes from the
        session cwd, so two sessions in different projects never see each
        other's ``.nini/skills`` and a ``PATCH cwd`` takes effect next turn.
        """

        if self._skills is not None and not self._skills_auto:
            return list(self._skills)
        remote = self._remote_entries() if self._skills_auto else []
        return load_skills(
            home=self.skills_home,
            project_root=self._project_root_for_cwd(cwd),
            remote=remote,
        )

    def _record_skill_use(self, name: str) -> None:
        if not name:
            return
        if name in self._skill_recent:
            self._skill_recent.remove(name)
        self._skill_recent.insert(0, name)
        del self._skill_recent[50:]

    @property
    def skills_recent(self) -> list[str]:
        """Recently loaded/referenced skill names (most recent first).

        Public observation for the LRU index trimming and `/api/info.skills`:
        the index keeps these entries when the ≤300-token budget forces a trim.
        """

        return list(self._skill_recent)

    async def _localize_skill(self, skill: Skill) -> Skill:
        """Materialize one remote skill's body into its cache file."""

        if not skill.path.startswith("remote:"):
            return skill
        source = self._remote_source(skill.source)
        if source is None:
            raise SkillNotFound(f"skill {skill.name!r} has no live source")
        try:
            path, stale = await source.ensure_body(skill.name)
        except SkillSourceUnavailable as exc:
            # A source bug (not a transport error) must still surface: only
            # "this skill cannot be fetched" becomes a 400 by name.
            raise SkillNotFound(
                f"skill {skill.name!r} is unavailable from {skill.source}: {exc}"
            ) from None
        return replace(skill, path=str(path), stale=stale)

    async def _resolve_skills(
        self, session: dict[str, Any] | None, session_id: str
    ) -> SessionSkillState:
        """Resolve one turn's skill catalogue + ≤300-token index.

        Called by the agent once per turn (like AGENTS.md instructions): cwd
        changes and SKILL.md edits are picked up on the next turn, sessions in
        different projects are isolated, and the prompt stays byte-stable inside
        a turn. Publishes ``skill.index.loaded`` when the index is built/changed.
        """

        raw_cwd = (session or {}).get("cwd") if session is not None else None
        cwd = raw_cwd if isinstance(raw_cwd, str) else None
        skills = self._session_skill_list(cwd)
        index = build_skill_index(skills, recent=self._skill_recent)
        state = SessionSkillState(
            skills=tuple(skills),
            index_text=index.text,
            index_tokens=index.tokens_est,
            localize=self._localize_skill,
            record_use=self._record_skill_use,
        )
        if skills:
            signature = (tuple(skill.name for skill in skills), index.text)
            if self._skill_index_sig.get(session_id) != signature:
                self._skill_index_sig[session_id] = signature
                try:
                    await self.bus.publish(
                        "skill.index.loaded",
                        session_id,
                        {
                            "names": list(index.included),
                            "sources": sorted({skill.source for skill in skills}),
                            "count": len(skills),
                            "tokens_est": index.tokens_est,
                            "max_tokens": SKILL_INDEX_TOKEN_BUDGET,
                            "trimmed": list(index.trimmed),
                        },
                    )
                except Exception:  # noqa: BLE001 - telemetry must not fail a turn
                    log.debug(
                        "could not publish skill.index.loaded for %s",
                        session_id,
                        exc_info=True,
                    )
        else:
            self._skill_index_sig.pop(session_id, None)
        return state

    def reload_skills(self) -> list[Skill]:
        """Re-scan the local sources, keeping the remotes last fetched.

        Remote entries are kept rather than dropped: ``reload_skills`` is the
        "I just installed a SKILL.md" path, and silently losing the network
        catalogue here would make a local edit look like a remote outage.
        Use :meth:`refresh_skills` to re-fetch a remote.
        """

        remote = self._remote_entries()
        self._skills = load_skills(
            home=self.skills_home, project_root=self.workspace, remote=remote
        )
        self._skills_auto = True
        self._skill_index_sig.clear()
        return self._skills

    @property
    def skills_stale(self) -> bool:
        """True when any listed skill came from cache because its source was down."""

        return self._skills_stale

    @property
    def skills_unavailable(self) -> list[str]:
        """Ids of remote sources that failed *and* had no cache to fall back on."""

        return list(self._skills_failed)

    async def refresh_skills(self, *, force: bool = False) -> list[Skill]:
        """Local scan + every remote source, merged in priority order.

        A dead remote with a cache still contributes its entries, flagged
        ``stale``; a dead remote with no cache is reported in
        :attr:`skills_unavailable` and skipped. Neither raises — a broken
        catalogue must not make ``@skill:`` fail for a skill that is local.
        """

        remote: list[Skill] = []
        failed: list[str] = []
        if self.skill_sources:
            from .skill_remote import HttpSkillSource, collect

            sources = [s for s in self.skill_sources if isinstance(s, HttpSkillSource)]
            remote, failed = await collect(sources, force=force)
        self._skills = load_skills(
            home=self.skills_home, project_root=self.workspace, remote=remote
        )
        self._skills_auto = True
        self._skill_index_sig.clear()
        self._skills_stale = any(skill.stale for skill in remote)
        self._skills_failed = failed
        return self._skills

    def _remote_source(self, source_id: str) -> Any | None:
        for source in self.skill_sources:
            if getattr(source, "source_id", None) == source_id:
                return source
        return None

    async def localize_remote_skills(self, skills: Sequence[Skill]) -> list[Skill]:
        """Point remote skills at a cached local body so ``skill_body`` can read them.

        ``@skill:`` expansion is a synchronous file read; a remote entry's
        ``path`` is ``remote:<relpath>``, which is not a file. Rather than make
        expansion async (it runs deep inside a pure prompt helper), each requested
        remote body is materialised into the cache first and the ``Skill`` is
        returned pointing at that copy.

        A body that is neither fetchable nor cached raises ``SkillNotFound``: the
        user asked for that skill, so silently shipping a turn without it is a
        lie about what the model was told.
        """

        resolved: list[Skill] = []
        for skill in skills:
            resolved.append(await self._localize_skill(skill))
        return resolved

    # -- loop mode (phase 1) -----------------------------------------------
    async def start_loop(
        self,
        session_id: str,
        goal: str,
        *,
        budgets: dict[str, Any] | None = None,
        acknowledged: bool = False,
    ) -> dict[str, Any]:
        """Start a supervised run; refuses without ``acknowledged=True``.

        While it runs, every tool call of this session (and of its subagents) is
        auto-approved without a dialog. The three retained behaviours are the
        acknowledgement, the ``loop.auto_approved`` audit and ``stop_loop``.

        T812: an echo session has no engine, so a loop would be a third path
        into a model call. Refuse it here, before any round starts.
        """
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        if str(row.get("agent") or "") == ECHO_AGENT:
            raise NiniError(
                "echo sessions have no engine; a loop cannot run on them",
                code="echo_session",
            )
        return await self.loop.start(session_id, goal, budgets=budgets, acknowledged=acknowledged)

    async def stop_loop(self, session_id: str, reason: str = "stopped") -> dict[str, Any] | None:
        """Clear the bypass immediately and terminate the running turn."""
        return await self.loop.stop(session_id, reason)

    async def resume_loop(self, session_id: str) -> dict[str, Any]:
        """Continue a paused run (a restart always restores it as paused)."""
        return await self.loop.resume(session_id)

    async def pause_loop(self, session_id: str) -> dict[str, Any]:
        """Stop opening rounds, keep the grant (design §3.4); pause ≠ stop."""
        return await self.loop.pause(session_id)

    async def done_loop(self, session_id: str) -> dict[str, Any]:
        """The user judges the run complete: clears the bypass, then aborts."""
        return await self.loop.done(session_id)

    async def loop_audit(
        self, session_id: str, *, last: int = 50, round: int | None = None
    ) -> list[dict[str, Any]]:
        """The newest auto-approvals of one session, read from the event log."""
        return await self.loop.audit(session_id, last=last, round=round)

    async def loop_status(self, session_id: str) -> dict[str, Any] | None:
        """Current loop state, or ``None``; disk state comes back as ``paused``."""
        return await self.loop.status(session_id)

    # -- prompt / abort ----------------------------------------------------
    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict] | None = None,
        *,
        client_request_id: str | None = None,
        queue: bool = False,
        priority: bool = False,
        internal: bool = False,
        delivery: str | None = None,
        author: dict[str, Any] | None = None,
    ) -> str | dict[str, Any]:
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

        **Contract §28 queue opt-in** (``queue=True``): when a turn is already
        running (or this session already has queued items), the prompt is *not*
        persisted — it goes into the in-process FIFO and this method returns
        ``{"queued": True, "queue_id", "position", "message_id": None}``. The
        message row is only created when the item is dequeued after the current
        turn ends, so the running turn's transcript can never see the next
        question. ``queue=False`` keeps the old behaviour exactly: a busy session
        raises :class:`SessionBusy` (HTTP 409).

        **Contract §36 / design §4 delivery** (``delivery``): omitted (``None``)
        keeps today's behaviour byte for byte — §10's "老客户端不变". An explicit
        value opts into the new semantics: ``auto`` resolves from the live turn
        phase — ``tools``/``streaming`` → ``steer``, ``awaiting-subagent`` →
        ``queue``, idle → an ordinary turn. ``steer`` accepts the message
        mid-turn (or degrades to a normal turn when nothing is running, §4.1
        v1.4); ``break`` aborts the turn and lets the queue take over (§6.5);
        ``queue`` is the §28 path above. The returned shape follows §5:
        ``delivered:"steer"`` + ``delivery_state``, ``delivered:"turn"`` for the
        degrade, and ``aborted``/``queued_next`` for break.

        ``auto`` never raises :class:`SessionBusy`: when a turn is running or a
        queue item is waiting the prompt takes the §28 queue path and answers
        ``{"queued": True, ...}`` instead, so a plain Enter can never be lost
        to a 409 (the turn can start between the phase read and the busy check).

        Idempotency covers **every** mode: ``steer`` claims the same prompt key
        as §28 and break (§6.1 — ``delivery`` may not bypass §3's dedupe), so a
        replayed steer answers with the first ``message_id`` and writes nothing.

        ``author`` (T816) is the *caller's* identity — ``{"kind": "host"}`` or
        ``{"kind": "guest", "id": <pairing uuid>, "label": "访客"}``. It is
        written beside the message row (``message_authors``) and attached to the
        ``message.created`` payload and to history reads; it is **never** merged
        into the row the transcript/provider builder reads (`nini_core.authors`).
        Every delivery mode below carries it: a queued prompt keeps it on the
        queue item, a steer hands it to the agent, a break/echo prompt writes it
        with its own row.
        """
        # docs/IDENTITY-FILES.md: a MEMORY.md edit must apply to the *next* turn.
        # Four stats when nothing changed; a reload only when one did.
        self.refresh_identity()
        session_row = await self.store.get_session(session_id)
        if session_row is None:
            raise SessionNotFound(session_id)
        # A prompt that is not the subagent kickoff comes from a client, so a
        # human is watching this session: its dialogs can be answered again.
        # (An unattended child denies them immediately; this is what lets a user
        # who opens the child session take it over.)
        if not internal:
            self.permissions.mark_attended(session_id)
        if not isinstance(text, str):
            raise NiniError("prompt text must not be empty", code="bad_request")
        # Images may be the whole prompt; only reject when there is no text and
        # no attachment to carry the turn.
        if not text.strip() and not attachments:
            raise NiniError("prompt text must not be empty", code="bad_request")
        # `@skill:<name>` is expanded once, here: the body becomes a turn-scoped
        # system append (never stored, never replayed). An unknown name fails
        # the request with 400 skill_not_found *before* anything is persisted.
        skill_append = None
        # Base dirs of the skills referenced this turn. Collected with the guide
        # because the *same* names drive both: the tool layer must let
        # `read`/`grep`/`glob` reach those dirs, or the instructions the guide
        # just handed the model are unexecutable.
        skill_roots: tuple[Path, ...] = ()
        if referenced_skills(text):
            # Guided @skill: (ADR-0004 §4.3, T1287): validate the name and
            # permission now (unknown -> 400 skill_not_found, deny -> 400
            # skill_denied) and inject only a short instruction to call the
            # `skill` tool — the body is never injected here.
            names = referenced_skills(text)
            session_cwd = session_row.get("cwd")
            session_skills = self._session_skill_list(
                session_cwd if isinstance(session_cwd, str) else None
            )
            skill_append = expand_skills(text, session_skills)
            skill_roots = skill_base_dirs(names, session_skills)
            for name in names:
                self._record_skill_use(name)
        key = _prompt_key(client_request_id)
        normalized_attachments = [_attachment_dict(item) for item in attachments or []]
        message_id = new_id("msg")
        if str(session_row.get("agent") or "") == ECHO_AGENT:
            # T812: echo stores the question and ends the turn — no provider, no
            # assistant message, no usage. Placed before delivery/queue so every
            # mode (steer/break/queue) lands here too; WS prompt and REST both
            # funnel through this one method.
            return await self._echo_prompt(
                session_id, text, normalized_attachments, key, message_id, author=author
            )
        # Design §4/§6.1: resolve the delivery *before* the §28 interception, so
        # an explicit `steer`/`break` never silently becomes a queued prompt.
        # `delivery=None` is "no §36 opinion" and falls through unchanged.
        mode = self._resolve_delivery(session_id, delivery) if delivery is not None else None
        # One id for the whole call: a fresh steer claim must name the *same* row
        # the agent writes, and a replay answers with the stored one.
        if mode == "steer":
            return await self._steer_prompt(
                session_id,
                text,
                normalized_attachments,
                skill_append,
                skill_roots,
                key=key,
                message_id=message_id,
                author=author,
            )
        if mode == "break":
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
                    return message_id
            return await self._break_turn(
                session_id,
                text,
                normalized_attachments,
                message_id,
                skill_append,
                skill_roots,
                author=author,
                key=key,
            )
        if mode == "queue":
            # `awaiting-subagent` (and an explicit `delivery:"queue"`) means "run
            # it after this turn"; an idle session still runs immediately.
            queue = True
        # Contract §28: intercept *before* the busy check. An idle session with
        # an empty queue still runs immediately, so `queue=true` is safe to send
        # unconditionally.
        #
        # T716 adds the second half: an *idle* session can still have something
        # waiting — a steer the last turn (or an abort) settled as `queued` and
        # kept in the priority segment. Starting this prompt inline would run it
        # *ahead* of that item, and the kept steer would only reach the model one
        # turn later. §28's FIFO says a waiting item is always first, so the new
        # prompt joins the tail and the drain delivers the steer turn.
        # T1157: wait out a closing tail before deciding busy/queue. A prompt
        # that lands right after `turn.finished` must not be told the session is
        # busy by a task that is only finishing cleanup.
        await self._wait_out_closing_tail(session_id)
        waiting = self._prompt_queues.get(session_id)
        running = self.agent.is_running(session_id)
        # 2026-12-25 收口: `auto` is the client saying "deliver this" — the
        # server's answer to "busy" is the **queue**, never `409 session_busy`.
        # The phase `_resolve_delivery` read and `is_running` here are a few ms
        # apart (a turn can start or end in that gap), and a plain Enter must
        # not disappear into a 409 because of it.
        auto_queue = mode == "auto" and bool(running or waiting)
        if (queue and (running or waiting)) or (waiting and not running) or auto_queue:
            return await self._enqueue_prompt(
                session_id,
                text,
                normalized_attachments,
                key,
                skill_append,
                skill_roots,
                priority=priority,
                author=author,
            )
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
                if mode == "auto":
                    # Same window as above, re-read after the claim's await:
                    # `auto` answers a busy session with the queue, never 409.
                    if key is not None:
                        await self.store.release_prompt_key(session_id, key, message_id)
                    return await self._enqueue_prompt(
                        session_id,
                        text,
                        normalized_attachments,
                        key,
                        skill_append,
                        skill_roots,
                        priority=priority,
                        author=author,
                    )
                info = self.agent.running_info(session_id)
                raise SessionBusy(session_id, running_ms=int(info.get("running_ms") or 0))
            await self._insert_user_message(
                session_id,
                text,
                normalized_attachments,
                message_id,
                skill_append,
                skill_roots,
                author=author,
                client_request_id=key,
            )
            # Contract §29: the turn event names the user message that opened it.
            self.agent.start(session_id, message_id=message_id)
        except BaseException:
            # The message did not land: release the key so an honest retry can
            # create it instead of being answered with a phantom message id.
            if key is not None:
                await self.store.release_prompt_key(session_id, key, message_id)
            raise
        return message_id

    async def _wait_out_closing_tail(self, session_id: str) -> None:
        """Wait (bounded) while *session_id* is only closing its finished turn.

        The closing tail is the agent's post-``_turns.pop`` ``finally`` block:
        the task is alive but has no turn id. That state must be distinguished
        from the startup window (task alive, turn id *not set yet*), which is a
        genuinely busy turn — treating it as closing would let a short turn
        finish and silently turn ``SessionBusy`` into an overlapped prompt
        (T1292 / ``test_prompt_queue``).
        """
        checker = getattr(self.agent, "turn_closing", None)

        def closing() -> bool:
            if callable(checker):
                return bool(checker(session_id))
            info = self.agent.running_info(session_id)
            return bool(info.get("running") and "turn_id" in info and info.get("turn_id") is None)

        if not closing():
            return
        loop = asyncio.get_running_loop()
        deadline = loop.time() + TURN_CLOSING_WAIT_S
        while loop.time() < deadline:
            await asyncio.sleep(TURN_CLOSING_POLL_S)
            if not self.agent.is_running(session_id):
                return
            if not closing():
                return

    async def _echo_prompt(
        self,
        session_id: str,
        text: str,
        normalized_attachments: list[dict[str, Any]],
        key: str | None,
        message_id: str,
        *,
        author: dict[str, Any] | None = None,
    ) -> str:
        """Store an echo session's question and end the turn with reason `echo`.

        No provider is constructed, no assistant row is written, no usage is
        recorded. `turn.started`/`turn.finished` still bracket the turn so a
        client shows a settled state instead of a spinner.
        """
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
                return message_id
        try:
            await self._insert_user_message(
                session_id,
                text,
                normalized_attachments,
                message_id,
                None,
                author=author,
                client_request_id=key,
            )
        except BaseException:
            if key is not None:
                await self.store.release_prompt_key(session_id, key, message_id)
            raise
        started_at = iso_now()
        await self.bus.publish(
            "turn.started",
            session_id,
            {"message_id": message_id, "started_at": started_at, "enqueued_at": None},
        )
        await self.bus.publish(
            "turn.finished",
            session_id,
            {
                "message_id": message_id,
                "reason": ECHO_AGENT,
                "duration_ms": 0,
                "steps": 0,
                "steers": 0,
                "steers_evicted": 0,
                "agent_version": __version__,
            },
        )
        return message_id

    async def _append_skill_guide(
        self,
        session_id: str,
        skill_append: str | None,
        message_id: str | None = None,
    ) -> None:
        """P0-2b: persist the `@skill` guide as a synthetic message after the opener.

        The guide used to be appended to the system prompt for one turn
        (``set_turn_system``), which rewrote the head of the request on that turn
        and dropped the provider prefix cache for the whole history. A persisted
        ``role="synthetic"`` row replays as a ``user`` message *at its position*
        (see ``Agent._transcript_units``) and is never edited afterwards, so
        later requests keep their prefix. Idempotent per opener message.
        """
        if not skill_append:
            return
        if message_id is None:
            message_id = await self.agent._latest_user_message_id(session_id)
        key = (session_id, str(message_id or ""))
        if key in self._skill_guide_rows:
            return
        row = {
            "id": new_id("msg"),
            "session": session_id,
            "role": SYNTHETIC_ROLE,
            "content": f'<system-update key="skill-guide">{skill_append}</system-update>',
            "data": {"synthetic": "skill_guide", "after": message_id},
            "created_at": iso_now(),
        }
        await self.store.insert_message(row)
        await self.bus.publish(
            "message.created",
            session_id,
            {"message": _json(build_message(row))},
        )
        await self._add_part(row, 0, "text", text=row["content"])
        self._skill_guide_rows.add(key)

    async def _insert_user_message(
        self,
        session_id: str,
        text: str,
        normalized_attachments: list[dict[str, Any]],
        message_id: str,
        skill_append: str | None,
        skill_roots: tuple[Path, ...] = (),
        *,
        extra_data: dict[str, Any] | None = None,
        apply_turn_scope: bool = True,
        author: dict[str, Any] | None = None,
        client_request_id: str | None = None,
    ) -> dict[str, Any]:
        """Persist one user message + parts and publish ``message.created``.

        Shared by the immediate path and the dequeue path so a queued question
        lands in history exactly like one typed into an idle session.

        ``extra_data`` (design §6.1) is merged into ``messages.data`` so a steer
        row can carry ``steer_of`` / ``step`` / ``steer_state`` at insert time.
        ``apply_turn_scope=False`` keeps this method from touching the running
        turn's system append: `break` inserts while the *old* turn may still be
        alive, and rewriting its skill body would leak the new turn's context
        into a turn that is being torn down.
        """
        message = {
            "id": message_id,
            "session": session_id,
            "role": "user",
            "content": text,
            "data": {"attachments": normalized_attachments, **(extra_data or {})},
            "created_at": iso_now(),
        }
        if client_request_id:
            # T1233: persist the idempotency key on the row so the snapshot /
            # history keep answering with it after `prompt_keys` expires.
            message["client_request_id"] = client_request_id
        await self.store.insert_message(message)
        # T816: identity is written beside the row and attached to the event —
        # never into `message` itself, or it would reach the transcript.
        fields = author_fields(author)
        if fields is not None:
            await self.store.set_message_author(
                message_id, session_id, at=message["created_at"], **fields
            )
            message["author"] = author_view(fields)
        # T1229: the prompt key was claimed before this insert, so the event can
        # carry it immediately (read back from the same ledger the reads join).
        client_ids = await self._client_request_ids(session_id, [message_id])
        if client_ids.get(message_id):
            message["client_request_id"] = client_ids[message_id]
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
        if apply_turn_scope:
            if skill_append:
                # P0-2b: a persisted synthetic message right after the opener,
                # not a system-prompt append.
                await self._append_skill_guide(session_id, skill_append, message_id)
            # Set unconditionally beside the append: a turn that expands no skill
            # must clear whatever the previous turn declared, not inherit it.
            self.agent.set_turn_readable_roots(session_id, skill_roots)
        return message

    # -- prompt queue (contract §28) --------------------------------------
    def queue_len(self, session_id: str) -> int:
        """How many prompts are waiting behind the current turn (0 for unknown)."""
        return len(self._prompt_queues.get(session_id) or [])

    def queue_items(self, session_id: str) -> list[dict[str, Any]]:
        """Rest view of the queue: no base64, positions recomputed 1..n."""
        return [
            {
                "queue_id": item["queue_id"],
                "position": index + 1,
                "text": item["text"],
                "attachments": [
                    _attachment_summary(attachment) for attachment in item["attachments"]
                ],
                "created_at": item["created_at"],
            }
            for index, item in enumerate(self._prompt_queues.get(session_id) or [])
        ]

    def _forget_queue_key(self, session_id: str, item: dict[str, Any]) -> None:
        key = item.get("client_request_id")
        if key and self._queue_keys.get((session_id, key)) == item.get("queue_id"):
            self._queue_keys.pop((session_id, key), None)

    async def _enqueue_prompt(
        self,
        session_id: str,
        text: str,
        normalized_attachments: list[dict[str, Any]],
        key: str | None,
        skill_append: str | None,
        skill_roots: tuple[Path, ...] = (),
        *,
        priority: bool = False,
        author: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Add one prompt to the per-session queue (idempotent on the key).

        ``priority=True`` inserts at the head so it runs right after the current
        turn ("插队"); normal prompts append to the tail. Either way the stored
        order *is* the execution order and positions are 1-based from the head.
        """
        waiting = self._prompt_queues.setdefault(session_id, [])
        if key is not None:
            existing_id = self._queue_keys.get((session_id, key))
            if existing_id is not None:
                for index, item in enumerate(waiting):
                    if item["queue_id"] == existing_id:
                        # Contract §28: a retried enqueue answers with the first
                        # queue_id instead of stacking the same question twice.
                        return {
                            "queued": True,
                            "queue_id": existing_id,
                            "position": index + 1,
                            "message_id": None,
                        }
                self._queue_keys.pop((session_id, key), None)  # stale mapping
        if len(waiting) >= QUEUE_MAX:
            raise QueueFull(f"prompt queue is full ({QUEUE_MAX} items)")
        item = {
            "queue_id": new_id("q"),
            "text": text,
            "attachments": normalized_attachments,
            "client_request_id": key,
            "skill_append": skill_append,
            "skill_roots": skill_roots,
            # T816: the author travels with the item — a queued prompt is
            # delivered by a later turn and must still be attributed.
            "author": author_fields(author),
            "created_at": iso_now(),
        }
        if priority:
            waiting.insert(0, item)
            position = 1
        else:
            waiting.append(item)
            position = len(waiting)
        if key is not None:
            self._queue_keys[(session_id, key)] = item["queue_id"]
        await self.bus.publish(
            "prompt.queued",
            session_id,
            {
                "queue_id": item["queue_id"],
                "position": position,
                "text": text,
                "attachments": [
                    _attachment_summary(attachment) for attachment in normalized_attachments
                ],
                "created_at": item["created_at"],
            },
        )
        if not self.agent.is_running(session_id):
            # Only possible when the caller enqueued during the tiny window after
            # a turn ended but before the done-hook drained; keep FIFO anyway.
            self._schedule_drain(session_id)
        return {
            "queued": True,
            "queue_id": item["queue_id"],
            "position": position,
            "message_id": None,
        }

    def _take_queue(
        self, session_id: str, *, keep_steers: bool = False
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Remove the queue; return ``(rest_items, cleared_items)``.

        ``keep_steers=True`` (T716) leaves the **promoted steer** items in place.
        A steer the agent settled as ``queued`` carries a promise ("the message
        the user typed must still be delivered by the next turn", §4.3 rule 5),
        and the abort used to drop it from memory while ``messages.data`` kept
        saying ``queued`` — the sentence was silently lost with no error. Every
        prompt the user queued by hand is still removed (§28: an abort means
        "I changed my mind") and its text comes back in ``cleared`` so clients
        restore the drafts; a steer is not a draft, it is an accepted input.

        ``rest_items`` projects the **removed** items (the original ``_take_queue``
        shape: ``clear_queue`` reports ``removed = len(rest_items)``), positions
        1..n; kept steers are reported through :meth:`queue_items` instead.
        """

        waiting = self._prompt_queues.pop(session_id, None) or []
        kept: list[dict[str, Any]] = []
        dropped: list[dict[str, Any]] = []
        for item in waiting:
            if keep_steers and item.get("steer_of"):
                kept.append(item)
                continue
            dropped.append(item)
            self._forget_queue_key(session_id, item)
        if kept:
            self._prompt_queues[session_id] = kept
        rest = [
            {
                "queue_id": item["queue_id"],
                "position": index + 1,
                "text": item["text"],
                "attachments": [
                    _attachment_summary(attachment) for attachment in item["attachments"]
                ],
                "created_at": item["created_at"],
            }
            for index, item in enumerate(dropped)
        ]
        cleared = [{"queue_id": item["queue_id"], "text": item["text"]} for item in dropped]
        return rest, cleared

    async def clear_queue(
        self, session_id: str, *, reason: str = "user", publish: bool = True
    ) -> dict[str, Any]:
        """Drop every waiting prompt (``DELETE /api/sessions/{id}/queue``).

        Emits ``queue.cleared`` unless ``publish=False`` (abort publishes one
        combined event after it has also collected anything enqueued while the
        turn was unwinding).
        """
        items, cleared = self._take_queue(session_id)
        if cleared and publish:
            await self.bus.publish(
                "queue.cleared", session_id, {"reason": reason, "items": cleared}
            )
        return {"removed": len(items), "items": items, "cleared": cleared}

    async def remove_queue_item(
        self, session_id: str, queue_id: str, *, reason: str = "user"
    ) -> bool:
        """Remove one waiting prompt; ``False`` when it is not in the queue."""
        waiting = self._prompt_queues.get(session_id)
        if not waiting:
            return False
        for index, item in enumerate(list(waiting)):
            if item["queue_id"] != queue_id:
                continue
            waiting.pop(index)
            self._forget_queue_key(session_id, item)
            if not waiting:
                self._prompt_queues.pop(session_id, None)
            await self.bus.publish(
                "queue.cleared",
                session_id,
                {"reason": reason, "items": [{"queue_id": queue_id, "text": item["text"]}]},
            )
            return True
        return False

    async def promote_queue_item(self, session_id: str, queue_id: str) -> dict[str, Any] | None:
        """Move one waiting prompt to the head (``POST .../promote``).

        The rest keeps its relative order (a stable move), and the returned
        ``items`` list is the new execution order. ``None`` means the id is not
        in this session's queue (unknown or already dequeued) → the route answers
        404 ``queue_item_not_found``.
        """
        waiting = self._prompt_queues.get(session_id)
        if not waiting:
            return None
        for index, item in enumerate(waiting):
            if item["queue_id"] != queue_id:
                continue
            if index != 0:
                waiting.insert(0, waiting.pop(index))
            items = [entry["queue_id"] for entry in waiting]
            await self.bus.publish(
                "queue.reordered", session_id, {"items": items, "reason": "promote"}
            )
            return {"ok": True, "queue_id": queue_id, "position": 1, "items": items}
        return None

    # -- queue draining ----------------------------------------------------
    def _on_turn_end(self, session_id: str) -> None:
        """Agent done-hook: schedule a drain after any turn end (ok/error/abort)."""
        if self._stopping or session_id in self._aborting:
            return
        # `/loop`: an active run owns the next round, and the §28 queue must win
        # when the user is waiting -- starting both would race for the session.
        if self.loop is not None and not self._prompt_queues.get(session_id):
            self.loop.notify_turn_finished(session_id)
        if not self._prompt_queues.get(session_id):
            return
        try:
            self._schedule_drain(session_id)
        except RuntimeError:  # pragma: no cover - loop already gone during shutdown
            log.debug("could not schedule queue drain for %s", session_id)

    def _schedule_drain(self, session_id: str) -> None:
        if self._stopping:
            return
        # T1146: a request handler (queue prompt / break watcher) can schedule
        # this drain; the helper keeps it on the turn budget, not the request's.
        task = spawn_in_turn(self._drain_queue(session_id), name=f"nini-queue-drain-{session_id}")
        self._queue_tasks.add(task)
        task.add_done_callback(self._queue_tasks.discard)

    async def _drain_queue(self, session_id: str) -> None:
        """Start the next queued prompt, exactly one per finished turn."""
        if self._stopping or session_id in self._aborting or session_id in self._draining:
            return
        self._draining.add(session_id)
        try:
            while True:
                waiting = self._prompt_queues.get(session_id)
                if not waiting:
                    return
                # Strict FIFO and one turn at a time: never start a second task.
                if self.agent.is_running(session_id):
                    return
                item = waiting.pop(0)
                self._forget_queue_key(session_id, item)
                if not waiting:
                    self._prompt_queues.pop(session_id, None)
                try:
                    message_id = await self._deliver_queued_prompt(session_id, item)
                except SessionNotFound:
                    log.debug("queued prompt for deleted session %s dropped", session_id)
                    self._prompt_queues.pop(session_id, None)
                    return
                except Exception:  # noqa: BLE001 - one bad item must not stall the queue
                    log.exception("could not deliver a queued prompt for %s", session_id)
                    continue
                await self.bus.publish(
                    "prompt.dequeued",
                    session_id,
                    {"queue_id": item["queue_id"], "position": 1, "message_id": message_id},
                )
                # Contract §28/§29: the very same `message_id` goes to the turn,
                # and `enqueued_at` carries this item's `prompt.queued.created_at`
                # so `turn.started{message_id, enqueued_at}` joins back to the
                # dequeue without guessing (queue_wait_ms = started.ts − enqueued_at).
                self.agent.start(
                    session_id,
                    message_id=message_id,
                    enqueued_at=item.get("created_at"),
                )
                return
        finally:
            self._draining.discard(session_id)

    async def _deliver_queued_prompt(self, session_id: str, item: dict[str, Any]) -> str:
        """Persist a dequeued item as a normal user message; return its id.

        Design §6.4 rule 3: an item that already carries a ``message_id`` (a
        break head or a promoted steer) was persisted when it was accepted.
        Inserting again would put the same question into the transcript twice,
        so this path reuses the row and only clears the steer bookkeeping before
        handing the very same id to the turn.
        """
        pre_persisted = item.get("message_id")
        if pre_persisted:
            await self._clear_steer_marks(session_id, str(pre_persisted))
            await self._append_skill_guide(session_id, item.get("skill_append"), str(pre_persisted))
            self.agent.set_turn_readable_roots(session_id, item.get("skill_roots") or ())
            return str(pre_persisted)
        text = item["text"]
        normalized_attachments = item["attachments"]
        key = item.get("client_request_id")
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
                # Already delivered by an identical request that won the key;
                # do not insert a second user row.
                return message_id
        try:
            await self._insert_user_message(
                session_id,
                text,
                normalized_attachments,
                message_id,
                item.get("skill_append"),
                item.get("skill_roots") or (),
                author=item.get("author"),
                client_request_id=key,
            )
        except BaseException:
            if key is not None:
                await self.store.release_prompt_key(session_id, key, message_id)
            raise
        return message_id

    # -- mid-turn delivery: steer / break (contract §36, design §4–§6.5) ----
    def _resolve_delivery(self, session_id: str, delivery: str | None) -> str:
        """``auto`` → the concrete mode for *this* session right now (§4.1/§4.2).

        ``auto`` is the only value that looks at the phase; an explicit request
        is honoured as asked (the steer branch degrades on its own when nothing
        runs, §4.1 v1.4). ``NINI_STEER=off`` (§12) makes everything ``queue``
        without touching the items already waiting.
        """

        mode = (delivery or "auto").strip().lower()
        if mode not in {"auto", "queue", "steer", "break"}:
            raise NiniError(f"unknown delivery {delivery!r}", code="bad_request")
        if not getattr(self, "steer_enabled", True):
            return "queue"
        if mode != "auto":
            return mode
        phase = self.agent.turn_phase(session_id)
        if phase in {"tools", "streaming"}:
            # `streaming` is a deferred decision: accepted now, settled at the
            # next boundary (or the 90 s limit) — §4.3.
            return "steer"
        if phase == "awaiting-subagent":
            return "queue"
        return "auto"  # idle: an ordinary turn, exactly like today

    async def _steer_prompt(
        self,
        session_id: str,
        text: str,
        normalized_attachments: list[dict[str, Any]],
        skill_append: str | None,
        skill_roots: tuple[Path, ...],
        *,
        key: str | None,
        message_id: str,
        author: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Accept a steer, or run an ordinary turn when there is nothing to join.

        §4.1 v1.4 / P1-3: ``delivery:"steer"`` on an idle session is **not** a
        steer. This branch persists a plain user row (no ``steer_of`` /
        ``steer_state``) and starts a turn, answering ``delivered:"turn"`` — the
        dangling shape ``steer_of=None`` is unrepresentable at the entry point.

        With a live turn the acceptance belongs to :meth:`Agent.submit_steer`
        (phase 1a), which also owns the TOCTOU re-check and the promotion of a
        row whose turn retired mid-write. The response is normalized to §5's
        ``delivery_state:"accepted"`` (the agent reports the raw state, which
        phase 2 must not leak: only `accepted` is a legal value there).

        **Idempotent on ``key``, like every other path** (design §6.1): the
        store's prompt key is claimed *before* anything is written, so a replay
        neither inserts a second user row nor registers a second steer in the
        box. ``delivery`` is not allowed to bypass §3's dedupe, and the claim
        has to live here rather than in the agent — :meth:`Agent.submit_steer`
        only takes ``client_request_id`` for signature parity and never claims
        it, so one key cannot collide with itself.
        """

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
                log.debug("steer %s/%s replayed as %s", session_id, key, message_id)
                return await self._replayed_steer(session_id, message_id)
        try:
            task = self.agent.current_turn_task(session_id)
            if task is None or task.done():
                await self._insert_user_message(
                    session_id,
                    text,
                    normalized_attachments,
                    message_id,
                    skill_append,
                    skill_roots,
                    author=author,
                    client_request_id=key,
                )
                self.agent.start(session_id, message_id=message_id)
                return {"message_id": message_id, "delivered": "turn", "turn_id": message_id}
            result = await self.agent.submit_steer(
                session_id,
                text,
                attachments=normalized_attachments,
                message_id=message_id,
                client_request_id=key,
                author=author,
            )
        except BaseException:
            # Nothing landed (busy without a turn id, a store failure …): give
            # the key back so an honest retry can create the row, never a phantom.
            if key is not None:
                await self.store.release_prompt_key(session_id, key, message_id)
            raise
        if result.get("delivered") == "steer":
            # A steer never rewrites the running turn's system append (§6.1).
            return {**result, "delivery_state": "accepted"}
        if result.get("delivered") == "turn":
            # The turn retired between our check and the agent's own read: the
            # agent took the ordinary-turn branch and the row is plain. The skill
            # append could not be applied there, so apply it now — if the task is
            # already past its first `_transcript` it only reaches the following
            # turn (harmless, never stale).
            if skill_append:
                await self._append_skill_guide(session_id, skill_append, message_id)
            if skill_roots:
                self.agent.set_turn_readable_roots(session_id, skill_roots)
        return result

    async def _replayed_steer(self, session_id: str, message_id: str) -> dict[str, Any]:
        """Answer a replayed steer with the *first* acceptance, read from the row.

        The receipt shape has to stay in §5's vocabulary, so it is rebuilt from
        what was actually persisted instead of a second guess at the live phase:
        a row that still carries ``steer_of`` was accepted mid-turn
        (``delivered:"steer"``, normalized to ``accepted``); a row that became a
        real turn (or was never a steer) answers ``delivered:"turn"``. Nothing is
        written, published, or registered in the steer box.
        """

        row = await self.store.get_message(message_id)
        steer_of = ((row or {}).get("data") or {}).get("steer_of")
        if steer_of:
            return {
                "message_id": message_id,
                "delivered": "steer",
                "turn_id": steer_of,
                "delivery_state": "accepted",
            }
        return {"message_id": message_id, "delivered": "turn", "turn_id": message_id}

    # -- the priority segment (§4.3 rule 5) ---------------------------------
    @staticmethod
    def _priority_segment_len(waiting: list[dict[str, Any]]) -> int:
        """Length of the leading priority segment: ``[break] + [steers]``.

        Design §4.3 rule 5: new steers go to the **end of the priority segment**,
        not `insert(0)` — otherwise a steer settled after a 202 break would jump
        ahead of the break message and `turn.broken.position:1` would be a lie.
        """

        count = 0
        for item in waiting:
            if not item.get("priority"):
                break
            count += 1
        return count

    def _queue_priority_extend(self, session_id: str, items: list[dict[str, Any]]) -> list[int]:
        """Append ``items`` at the end of the priority segment; return positions."""

        waiting = self._prompt_queues.setdefault(session_id, [])
        index = self._priority_segment_len(waiting)
        positions: list[int] = []
        for item in items:
            waiting.insert(index, item)
            index += 1
            positions.append(index)
        return positions

    def _enqueue_head_pre_persisted(
        self,
        session_id: str,
        message_id: str,
        text: str,
        attachments: list[dict[str, Any]],
        *,
        skill_append: str | None = None,
        skill_roots: tuple[Path, ...] = (),
    ) -> dict[str, Any]:
        """Put an **already persisted** message at queue index 0 (break, §6.5.3 ⑤B).

        No ``prompt.queued`` is published: contract §28.1 promises
        ``message_id: null`` before dequeue, and this row has an id already. The
        client learns the position from ``turn.broken{queued_next:true,
        queue_id, position:1}`` instead (§5.1).
        """

        item: dict[str, Any] = {
            "queue_id": new_id("q"),
            "text": text,
            "attachments": attachments,
            "client_request_id": None,
            "skill_append": skill_append,
            "skill_roots": skill_roots,
            "created_at": iso_now(),
            "message_id": message_id,
            # Marks the priority segment (with the promoted steer items) — §4.3.
            "priority": True,
        }
        waiting = self._prompt_queues.setdefault(session_id, [])
        waiting.insert(0, item)
        return item

    async def _publish_queue_layout(
        self,
        session_id: str,
        promoted: list[dict[str, Any]],
        *,
        reason: str = "aborted",
    ) -> None:
        """Broadcast the settled layout **once**: positions + `queue.reordered`.

        Design §4.3 rule 5: "布局先定、事件后发". ``promoted`` are the queue items
        already placed in ``_prompt_queues``; positions are counted from the head
        *after* the whole segment is in place, so the first steer behind a break
        head is `2`, never `1`.
        """

        waiting = self._prompt_queues.get(session_id) or []
        index_of = {entry["queue_id"]: index + 1 for index, entry in enumerate(waiting)}
        for item in promoted:
            await self.bus.publish(
                "turn.steer_dropped",
                session_id,
                {
                    "message_id": item.get("message_id"),
                    "turn_id": item.get("steer_of"),
                    "reason": reason,
                    "outcome": "queued",
                    "queue_id": item["queue_id"],
                    "position": index_of.get(item["queue_id"]),
                },
            )
        if promoted:
            await self.bus.publish(
                "queue.reordered",
                session_id,
                {
                    "items": [entry["queue_id"] for entry in waiting],
                    "reason": "steer_promoted",
                },
            )

    async def _queue_items_for_steers(
        self, session_id: str, settled: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """Turn settled steer box entries into queue items (row already exists).

        Order is the box order (= acceptance order, §4.3 rule 5), not
        ``requested_at``: one event loop makes them equal, and list order does
        not depend on a clock.
        """

        items: list[dict[str, Any]] = []
        for steer in settled:
            message = await self.store.get_message(steer["id"])
            data = (message or {}).get("data") or {}
            items.append(
                {
                    "queue_id": new_id("q"),
                    "text": str((message or {}).get("content") or ""),
                    "attachments": list(data.get("attachments") or []),
                    "client_request_id": None,
                    "skill_append": None,
                    "skill_roots": (),
                    "created_at": iso_now(),
                    # §6.4 rule 3: this row must not be inserted a second time.
                    "message_id": steer["id"],
                    "steer_of": steer.get("steer_of"),
                    "priority": True,
                }
            )
        return items

    async def _clear_steer_marks(self, session_id: str, message_id: str) -> None:
        """Drop ``steer_of`` / ``steer_state`` once the row becomes a real turn.

        Design §6.4 rule 3: the promoted steer is delivered as an ordinary user
        message of the next turn; leaving the marks on would make the phase 1a
        visibility filter hide the very question the turn is answering.
        """

        message = await self.store.get_message(message_id)
        if message is None:  # pragma: no cover - deleted between dequeue and here
            return
        data = dict(message.get("data") or {})
        if "steer_of" not in data and "steer_state" not in data:
            return
        data.pop("steer_of", None)
        data.pop("steer_state", None)
        await self.store.update_message(message_id, data=data)
        try:
            await self.bus.publish(
                "message.updated",
                session_id,
                {"message": _json(build_message(dict(message, data=data)))},
            )
        except Exception:  # noqa: BLE001 - the DB write is the durable part
            log.exception("could not publish message.updated for %s", message_id)

    async def _on_steer_promoted(self, session_id: str, message_id: str, reason: str) -> None:
        """Agent hook: a steer without a boundary became a queue item (§4.3).

        Called from ``Agent._settle_steers`` for every ``→ queued`` transition
        outside the break path (timeout, no boundary at turn end, abort/failure,
        and the TOCTOU promotion). The state is already written; this only lays
        the item out and publishes the layout, then lets
        :meth:`_maybe_drain_after_promote` cover the one case no done-hook sees.
        """

        message = await self.store.get_message(message_id)
        if message is None:  # pragma: no cover - row deleted under us
            return
        data = message.get("data") or {}
        item: dict[str, Any] = {
            "queue_id": new_id("q"),
            "text": str(message.get("content") or ""),
            "attachments": list(data.get("attachments") or []),
            "client_request_id": None,
            "skill_append": None,
            "skill_roots": (),
            "created_at": iso_now(),
            "message_id": message_id,
            "steer_of": data.get("steer_of"),
            "priority": True,
        }
        self._queue_priority_extend(session_id, [item])
        # `_settle_steers` handed this promotion to us instead of publishing a
        # position-less event, so the layout is published here, once, with the
        # real 1-based position (§4.3 rule 5).
        await self._publish_queue_layout(session_id, [item], reason=reason)
        self._maybe_drain_after_promote(session_id)

    def _maybe_drain_after_promote(self, session_id: str) -> None:
        """Schedule one drain when the promotion landed *after* the done-hook.

        Design §4.3 rule 6 / §6.1 v1.5-N2: the TOCTOU path enqueues after
        ``_on_turn_end`` already ran (it returned early on an empty queue), so it
        is the only promotion nobody else will drain. Word-for-word the same
        check as the tail of :meth:`_enqueue_prompt`; scheduling (not running) is
        what makes it idempotent.
        """

        if not self.agent.is_running(session_id) and self._prompt_queues.get(session_id):
            try:
                self._schedule_drain(session_id)
            except RuntimeError:  # pragma: no cover - loop gone during shutdown
                log.debug("could not schedule drain for %s", session_id)

    # -- break (§6.5.3) -----------------------------------------------------
    async def _break_turn(
        self,
        session_id: str,
        text: str,
        normalized_attachments: list[dict[str, Any]],
        message_id: str,
        skill_append: str | None,
        skill_roots: tuple[Path, ...] = (),
        *,
        author: dict[str, Any] | None = None,
        key: str | None = None,
    ) -> dict[str, Any]:
        """Abort the live turn and let the queue take over (design §6.5.3).

        The order below is the normative ①–⑩ of §6.5.3 and must not be shuffled:

        ① the break message is persisted **first**, so no exit can lose it;
        ② ``_aborting`` opens the window (done-hook and drain are silently
        dropped inside it); ③ ``abort(wait)`` + ``task.done()`` is the only
        retire signal; ④ the steers are settled once, layout deferred;
        ⑤⑥ place the priority segment; ⑦ publish ``turn.broken`` (always before
        this break's ``turn.started``); ⑧ start the next turn (A) or publish the
        202 head position (B); ⑨ ``finally`` closes the window — the single
        close point; ⑩ only then is the retire watcher created (it never drains
        itself).

        Exit A is "the old turn retired during the 10 s wait": the break message
        *is* the next turn, so it never occupies the queue. Exit B is "it did
        not retire": the break item takes index 0 and steers follow at 2..k+1,
        which is what makes ``turn.broken.position:1`` true by construction.
        """

        # ① persist first — a `turn.broken` without its message would be a lie.
        # `apply_turn_scope=False`: the old turn may still be alive and must not
        # inherit this turn's skill append (exit A sets it right before `start`).
        # `break_of` names the turn this row is breaking (read before the insert
        # so the marker is in the row when it becomes visible): until ③ actually
        # stops that turn it can still reach a step boundary, and reading the
        # break text there would make the old turn answer a sentence the break
        # turn answers again (T525). `Agent._transcript_units` hides a row from
        # exactly the turn `break_of` names — not from the next one, so the row
        # is delayed, never dropped.
        broken_turn_id = self.agent.running_info(session_id).get("turn_id")
        await self._insert_user_message(
            session_id,
            text,
            normalized_attachments,
            message_id,
            None,
            (),
            extra_data={"break_of": broken_turn_id} if broken_turn_id else None,
            apply_turn_scope=False,
            author=author,
            client_request_id=key,
        )
        task = self.agent.current_turn_task(session_id)
        live = task is not None and not task.done()
        prior_phase = self.agent.running_info(session_id).get("phase") if live else None

        if not live:
            # Nothing to break: the message simply opens the next turn.
            if skill_append:
                await self._append_skill_guide(session_id, skill_append, message_id)
            self.agent.set_turn_readable_roots(session_id, skill_roots)
            self.agent.start(session_id, message_id=message_id)
            return {
                "aborted": False,
                "queued_next": False,
                "message_id": message_id,
                "cleared_queue": 0,
                "kept_partial": False,
            }

        assert task is not None  # narrowed by `live`
        retired = False
        self._aborting.add(session_id)  # ②
        try:
            # ③ the same wait `abort()` uses by default, named (§6.5.3).
            await self.agent.abort(session_id, wait=True, timeout=BREAK_ABORT_WAIT_S)
            retired = task.done()
            # ④ one settlement for both exits; the layout is ours to publish.
            settled = await self.agent._settle_steers(
                session_id, "queued", "aborted", defer_layout=True
            )
            promoted = await self._queue_items_for_steers(session_id, settled)
            if retired:
                # ⑤A steers → 1..k, ⑥A layout, ⑦A event, ⑧A start — all inside.
                self._queue_priority_extend(session_id, promoted)
                await self._publish_queue_layout(session_id, promoted, reason="aborted")
                await self.bus.publish(
                    "turn.broken",
                    session_id,
                    {
                        "message_id": message_id,
                        "phase": prior_phase,
                        "kept_partial": True,
                        "queued_next": False,
                        "queue_id": None,
                        "position": None,
                    },
                )
                if skill_append:
                    await self._append_skill_guide(session_id, skill_append, message_id)
                self.agent.set_turn_readable_roots(session_id, skill_roots)
                self.agent.start(session_id, message_id=message_id)
                response: dict[str, Any] = {
                    "aborted": True,
                    "queued_next": False,
                    "message_id": message_id,
                    "cleared_queue": 0,
                    "kept_partial": True,
                }
            else:
                # ⑤B break → index 0, ⑥B steers → 2..k+1, ⑦B layout, ⑧B event.
                head = self._enqueue_head_pre_persisted(
                    session_id,
                    message_id,
                    text,
                    normalized_attachments,
                    skill_append=skill_append,
                    skill_roots=skill_roots,
                )
                self._queue_priority_extend(session_id, promoted)
                await self._publish_queue_layout(session_id, promoted, reason="aborted")
                await self.bus.publish(
                    "turn.broken",
                    session_id,
                    {
                        "message_id": message_id,
                        "phase": prior_phase,
                        "kept_partial": True,
                        "queued_next": True,
                        "queue_id": head["queue_id"],
                        "position": 1,
                    },
                )
                response = {
                    "aborted": True,
                    "queued_next": True,
                    "message_id": message_id,
                    "turn_id": None,
                    "cleared_queue": 0,
                    "kept_partial": True,
                }
        finally:
            self._aborting.discard(session_id)  # ⑨ the single close point

        if not retired:
            # ⑩ outside the window: the watcher only *waits*, and the drain it
            # schedules therefore cannot be swallowed by `_aborting`.
            self._watch_retire_then_drain(session_id, task)
        return response

    def _watch_retire_then_drain(self, session_id: str, task: asyncio.Task[None]) -> None:
        """Wait for the old turn, then schedule the drain (design §6.5.5)."""

        async def _watch() -> None:
            try:
                # `agent.abort` already waited BREAK_ABORT_WAIT_S; only the rest.
                await asyncio.wait_for(
                    asyncio.shield(task),
                    timeout=max(0.0, BREAK_RETIRE_DEADLINE_S - BREAK_ABORT_WAIT_S),
                )
            except TimeoutError:
                await self._break_stuck(session_id, task)
            except asyncio.CancelledError:
                # Process shutdown: the item stays in the queue and in the DB;
                # the session state decides after a restart (§6.5.5).
                pass
            except Exception:  # noqa: BLE001 - a watcher must never raise
                log.exception("break retire watcher failed for %s", session_id)
            if task.done():
                try:
                    self._schedule_drain(session_id)
                except RuntimeError:  # pragma: no cover - loop gone at shutdown
                    log.debug("could not schedule the break drain for %s", session_id)

        # T1146: created inside a break request; keep its budget long-lived.
        watcher = spawn_in_turn(_watch(), name=f"nini-break-watch-{session_id}")
        self._break_retire_tasks.add(watcher)
        watcher.add_done_callback(self._break_retire_tasks.discard)

    async def _break_stuck(self, session_id: str, task: asyncio.Task[None]) -> None:
        """60 s and still alive: bracket the turn, keep the queue head (§6.5.5).

        ``task.cancel()`` is the second cancel (the first was inside
        ``agent.abort``); then the terminal events are published by
        ``Agent.finish_stuck_turn``, which does **not** pop ``_tasks`` — the task
        is still alive, so ``force_idle`` keeps answering ``SessionBusy`` and
        only a restart clears a truly hung turn. The queue item is **not**
        popped: it is still index 0 and will be delivered the moment the task
        retires (its own done-hook drains).
        """

        task.cancel()
        await asyncio.sleep(0)  # give the cancellation one scheduling turn
        await self.agent.finish_stuck_turn(session_id, reason="aborted", kept_partial=True)
        head = (self._prompt_queues.get(session_id) or [{}])[0]
        if not task.done():  # it swallowed CancelledError
            await self.bus.publish(
                "turn.break_failed",
                session_id,
                {
                    "reason": "turn_stuck",
                    "message_id": head.get("message_id"),
                    "queue_id": head.get("queue_id"),
                    "retired_after_s": BREAK_RETIRE_DEADLINE_S,
                },
            )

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

        Contract §28: aborting also drops the prompt queue (the user changed
        their mind, not just "stop this turn"), collected by
        :meth:`abort_with_cleared`; the bool return is preserved for v1 callers.
        The one exception is a promoted steer (§4.3 rule 5 / T716): it was
        accepted mid-turn and already promised to the next turn, so it stays
        queued and is drained by the next prompt instead of vanishing.
        """
        result = await self.abort_with_cleared(session_id)
        return bool(result["aborted"])

    async def abort_with_cleared(self, session_id: str) -> dict[str, Any]:
        """Abort the live turn *and* clear the queue, reporting what was dropped.

        The queue is cleared *before* cancelling so the turn-done hook cannot
        drain a prompt the user just cancelled; items enqueued while the turn
        unwinds are collected in a second pass. ``queue.cleared{reason:"abort"}``
        carries ``{queue_id, text}`` so clients can restore the drafts.

        **A steer is not a draft** (T716): the items in the priority segment carry
        ``steer_of`` — the agent accepted them mid-turn and settled them as
        ``queued``, which is a promise that the *next* turn delivers them
        (§4.3 rule 5, the same promise the UI already renders as 「已转排队」).
        Clearing them here is what made ``messages.data.steer_state="queued"``
        disagree with an empty in-memory queue: the sentence survived in the DB
        as "queued" but nobody ever ran it. They are kept, so the next prompt
        drains them first; only hand-queued prompts are dropped and restored as
        drafts. ``_aborting`` is opened before the first pass, or the turn could
        end inside the first ``queue.cleared`` publish and its done-hook would
        drain the very steers the abort is about to keep.
        """

        self._aborting.add(session_id)
        try:
            _, first_cleared = self._take_queue(session_id, keep_steers=True)
            # Publish *before* cancelling: the turn's own cleanup
            # (`message.completed` aborted, `session.updated`) then runs strictly
            # after this event, so the abort cannot race a turn that is
            # mid-publish on the same bus.
            if first_cleared:
                await self.bus.publish(
                    "queue.cleared", session_id, {"reason": "abort", "items": first_cleared}
                )
            # Contract §40: close pending decision cards before the turn is
            # cancelled. Settling the *rows* first (and publishing) keeps the
            # resolution exactly-once even if cancellation kills the waiter
            # before it can announce anything; waking the waiters is then a
            # no-op write whose only job is to unblock the tool call.
            await self._settle_pending_questions(session_id, reason="aborted")
            self.questions.expire_session(session_id, reason="aborted")
            aborted = bool(await self.agent.abort(session_id))
            # Anything enqueued while the turn was unwinding is cancelled too.
            _, second_cleared = self._take_queue(session_id, keep_steers=True)
        finally:
            self._aborting.discard(session_id)
        if second_cleared:
            await self.bus.publish(
                "queue.cleared", session_id, {"reason": "abort", "items": second_cleared}
            )
        await self._settle_pending_questions(session_id, reason="aborted")
        return {"aborted": aborted, "cleared": first_cleared + second_cleared}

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
    async def permission_row(self, request_id: str) -> dict[str, Any] | None:
        """One stored permission row, `author` included (T1028).

        The service's gate asks this *before* a guest may settle a request: the
        row's ``author`` says who initiated the turn, and that — not the tool's
        name — decides whether only the machine owner may answer it. Reading the
        ledger (rather than a side table kept by the gate) is what makes the
        answer survive two clients of the same database.

        T1121: the row comes from *this* process's core ledger, so it is the
        daemon's own statement and carries ``attributed: True`` explicitly. The
        service gate treats a row without the marker as fail-closed; the
        explicit key keeps core's answer independent of "does this runtime own
        a store" heuristics.
        """
        row = await self.store.get_permission(request_id)
        return None if row is None else {**row, "attributed": True}

    async def question_row(self, request_id: str) -> dict[str, Any] | None:
        """One stored decision card, `author` included (T1124).

        The same read shape as :meth:`permission_row`, for the same reason: a
        card records who opened the turn that asked (`questions.author`), and
        the service's answer gate decides with that fact instead of with the
        session's visibility — a session can be shared by several visitors.
        A runtime with no ledger returns ``None`` (the caller fails closed).
        """
        return await self.store.get_question(request_id)

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = "once",
        tool: str | None = None,
        source: str | None = None,
    ) -> dict[str, Any]:
        """Resolve once; later calls are no-ops that report the current state.

        ``scope``/``tool`` implement contract §23 batch approval: an ``allow``
        stored with ``turn``/``session`` keeps answering later requests of the
        same tool from the in-memory scope table. ``deny`` ignores the scope.

        Returns the permission row *as stored* (``status``/``decision``/``by``),
        not the requested decision — a second caller asking for `deny` after an
        `allow` must be told the request is already allowed, not be lied to.

        **This route is the announcer when its conditional write lands** (T927,
        contract §21): the row is ledger and the event is how clients hear about
        it, so a resolution made over REST must not depend on a waiter being
        parked in this process. An approval left over from a previous daemon, or
        one resolved from another process (a second client of the ledger), has no
        waiter at all — before this, the write succeeded and **nothing** was ever
        published, and with no startup sweep and no `GET /api/permissions` that
        silence was permanent.
        Exactly one event per row: :meth:`PermissionManager.resolve` only wakes
        (a woken waiter stays silent, its own write lost), and the two sweeps that
        close rows announce on their own write too.
        """
        row = await self.store.get_permission(request_id)
        if row is None:
            raise PermissionNotFound(request_id)
        if row.get("status") != "pending":
            return row  # idempotent: already resolved (or already timed out)
        normalized = normalize_decision(decision)
        try:
            requested_scope = normalize_scope(scope)
        except ValueError:
            # The manager ignores invalid scopes as `once`; do not turn the
            # downgrade annotation into a second error for them.
            requested_scope = DEFAULT_PERMISSION_SCOPE
        if source is None:
            # Keep the v1 four-argument shape for callers (and test seams) that
            # never claimed a source: the extension is additive (contract §21).
            updated = await self.store.resolve_permission(request_id, normalized, by, iso_now())
        else:
            updated = await self.store.resolve_permission(
                request_id, normalized, by, iso_now(), source=source
            )
        downgraded_from: str | None = None
        downgrade_reason: str | None = None
        if updated:
            # Only the winner wakes the waiter; the loser is a retry. The wake
            # also normalizes `scope` against the grants it actually stored, which
            # is why it runs before the event is built. No `await` between the
            # wake and the `publish` below: `bus.publish` takes its sequence lock
            # without yielding, so this `permission.resolved` is sequenced ahead
            # of anything the woken tool publishes.
            woke = await self.permissions.resolve(
                request_id, normalized, by, scope=scope, tool=tool
            )
            payload: dict[str, Any] = {
                "request_id": request_id,
                "decision": normalized,
                "by": by,
            }
            if source is not None:
                # T815: only a caller that claimed a source puts it on the wire;
                # policy/timeout/restart closures stay byte-identical.
                payload["source"] = source
            if normalized == "allow" and woke is not None:
                # §23: echo the scope that was *stored* (a `turn` grant without a
                # live turn is downgraded to `once`) plus the request's own tool.
                payload["scope"] = woke.scope
                payload["tool"] = row.get("tool")
                if (
                    requested_scope != DEFAULT_PERMISSION_SCOPE
                    and woke.scope == DEFAULT_PERMISSION_SCOPE
                ):
                    downgraded_from = requested_scope
                    downgrade_reason = "scope_not_stored"
            elif normalized == "allow" and requested_scope != DEFAULT_PERMISSION_SCOPE:
                # T966: no live waiter → there is no pending entry to hang a
                # turn/session grant on, so the request can only apply once.
                # The event omits `scope` (= `once` on the wire, §21); the
                # returned row names the downgrade explicitly for REST/UI.
                downgraded_from = requested_scope
                downgrade_reason = "no_live_waiter"
            await self.bus.publish("permission.resolved", row.get("session"), payload)
        result = await self.store.get_permission(request_id) or row
        if downgraded_from is not None:
            result = {
                **result,
                "scope": DEFAULT_PERMISSION_SCOPE,
                "downgraded_from": downgraded_from,
                "downgrade_reason": downgrade_reason,
                "downgrade_message": (
                    "this request has no live waiter; a turn/session scope cannot be "
                    "stored, so the approval applies once"
                    if downgrade_reason == "no_live_waiter"
                    else "the requested scope could not be stored; the approval applies once"
                ),
            }
        return result

    async def pending_permissions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        return await self.store.list_permissions(session=session_id, status="pending")

    # -- decision cards (contract §40) -------------------------------------
    async def list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        """Pending cards of *session* (all sessions when omitted), oldest first."""
        return await self.store.list_questions(session=session_id, status="pending")

    async def _announce_question_resolved(
        self, session: str | None, payload: dict[str, Any]
    ) -> None:
        """Best-effort ``question.resolved`` publish (T931).

        The conditional write is the single-shot authority (contract §40.3), not
        the publish: a refused event write is logged and swallowed so the caller
        still wakes the one waiter this card owns. A missed event is recoverable
        from the row/list, a stranded tool call is stuck until the 1800 s timer.
        """
        try:
            await self.bus.publish("question.resolved", session, payload)
        except Exception:  # a failed announce must not strand the waiter
            log.warning(
                "could not publish question.resolved for %s",
                payload.get("request_id"),
                exc_info=True,
            )

    async def resolve_question(
        self,
        request_id: str,
        answers: Any,
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Submit an answer; first submission wins and later ones are no-ops.

        Returns the card row *as stored*. A second submission (or a submission
        that lost the race with a timeout/abort) answers with the state that is
        actually stored instead of rewriting it — the REST layer renders that
        verbatim, so "idempotent" is visible to the client, not just internal.

        ``reason`` (T814, contract §40.4) is the caller's own "nobody was asked"
        statement and the **only** caller-owned value is ``no_channel``: the row
        then closes ``expired`` with empty answers (an answer cannot ride along
        with "no one was asked") and the event carries the same reason. Engine
        reasons (``timeout``/``aborted``/``restart``/``loop``) are refused here —
        they belong to :meth:`expire_question` and the sweeps below. Per T888
        the caller-declared ``no_channel`` is the one value forwarded to the
        model (an environment fact): §40.6 renders it ``Unanswered (no channel)``.

        An unknown id raises :class:`QuestionNotFound` (``404 unknown_question``);
        the idempotent per-card close :meth:`expire_question` reports
        ``known=False`` and never raises instead. Rationale and the single
        source of truth: ``docs/protocol/contract-v1.md`` §40.4「两种未知 id」
        — change that section whenever this behaviour or citation changes.
        """
        row = await self.store.get_question(request_id)
        if row is None:
            raise QuestionNotFound(request_id)
        if row.get("status") != "pending":
            return row  # idempotent: already answered / expired
        status = "resolved"
        effective_reason: str | None = None
        if reason is not None:
            if reason not in CLIENT_REASONS:
                raise QuestionValidationError(
                    f"reason {reason!r} is the engine's to produce, not a caller's"
                )
            status = "expired"
            effective_reason = reason
            # §40.4: `no_channel` is a complete statement — no answer rides along.
            normalized = unanswered_answers(row.get("questions") or [])
        else:
            normalized = normalize_answers(answers, row.get("questions") or [])
        updated = await self.store.resolve_question(
            request_id,
            answers=normalized,
            by=by,
            reason=effective_reason,
            status=status,
            resolved_at=iso_now(),
        )
        if updated:
            # Announce first, then wake the waiter: the event is what every
            # other client renders, and the wake makes the model continue. The
            # waiter itself does NOT publish a user answer (only system ones),
            # so this is the single resolution event for a submission. The
            # publish is best-effort (T931): a failed announce is logged and
            # must not skip the wake below.
            await self._announce_question_resolved(
                row.get("session"),
                {
                    "request_id": request_id,
                    "answers": normalized,
                    "by": by,
                    "tool_call_id": row.get("tool_call_id"),
                    "reason": effective_reason,
                },
            )
            # §40.5 / T888: a client-declared `no_channel` is an environment
            # fact, not a decision; QuestionManager.resolve forwards only the
            # whitelisted `no_channel` (MODEL_VISIBLE_REASONS), so the tool
            # renders `Unanswered (no channel)` while every other reason stays
            # out of the model's tool return.
            await self.questions.resolve(request_id, normalized, by, reason=effective_reason)
        return await self.store.get_question(request_id) or row

    async def expire_question(
        self,
        request_id: str,
        *,
        reason: str = REASON_TIMEOUT,
        by: str = "system",
    ) -> CardClose:
        """Close **exactly one** card (T814) — its siblings keep waiting.

        Every other sweep in this file is session- or process-wide on purpose
        (abort, restart); a single card timing out is not a reason to close the
        session's other dialogs. Idempotent and never raises for an unknown id:
        a reconnect that retries an expiry after the card was already answered
        gets :class:`CardClose` with ``applied=False`` and the stored state, so
        "already resolved" and "already expired" stay distinguishable.
        """
        if reason not in SYSTEM_REASONS:
            raise QuestionValidationError(
                f"reason {reason!r} is not a system closure reason (contract §40)"
            )
        row = await self.store.get_question(request_id)
        if row is None:
            return CardClose(request_id, applied=False, row=None)
        if row.get("status") != "pending":
            return CardClose(request_id, applied=False, row=row)
        return await self._close_card(row, reason=reason, by=by)

    async def _close_card(
        self, row: dict[str, Any], *, reason: str, by: str = "system"
    ) -> CardClose:
        """Close one stored card as ``expired`` and wake just that waiter.

        The conditional ``UPDATE ... WHERE status='pending'`` is the single
        writer guarantee: whichever path gets there first (submission, timer,
        abort, this call) persists and publishes, and every later path sees
        ``applied=False`` and stays silent.
        """
        request_id = str(row.get("id"))
        answers = unanswered_answers(row.get("questions") or [])
        # T930: one conditional-write + announce/wake gate for every closer.
        settled = await settle_conditionally(
            lambda: self.store.resolve_question(
                request_id,
                answers=answers,
                by=by,
                reason=reason,
                status="expired",
                resolved_at=iso_now(),
            ),
            read_back=self.store.get_question,
            row_id=request_id,
            what=f"question {request_id}",
            logger=log,
        )
        if settled.may_announce:
            # Best-effort announce, then wake the waiter (T931): the row is
            # already the winner's, so a publish failure must not keep the tool
            # parked until the 1800 s deadline.
            await self._announce_question_resolved(
                row.get("session"),
                {
                    "request_id": request_id,
                    "answers": answers,
                    "by": by,
                    "tool_call_id": row.get("tool_call_id"),
                    "reason": reason,
                },
            )
            # Only this card's future: the other pending cards of the session
            # are separate waiters and must keep waiting.
            self.questions.expire(request_id, reason=reason, by=by)
        stored = await self.store.get_question(request_id)
        return CardClose(request_id, applied=settled.may_announce, row=stored or row)

    async def _settle_pending_questions(self, session_id: str, *, reason: str) -> None:
        """Close every still-pending card of *session* with a system reason."""
        try:
            rows = await self.store.list_questions(session=session_id, status="pending")
        except Exception:  # noqa: BLE001 - best effort, never fail the teardown
            log.debug("could not list pending questions for %s", session_id, exc_info=True)
            return
        for row in rows:
            if not row.get("id"):
                continue
            try:
                await self._close_card(row, reason=reason)
            except Exception:  # noqa: BLE001 - one row must not stop the cleanup
                log.debug("could not settle question %s", row.get("id"), exc_info=True)

    async def _expire_pending_questions(self) -> None:
        """Restart sweep: every card a previous process left pending is expired."""
        try:
            rows = await self.store.list_questions(status="pending")
        except Exception:  # noqa: BLE001 - a boot sweep must not block startup
            log.warning("could not list pending questions on start", exc_info=True)
            return
        for row in rows:
            if not row.get("id"):
                continue
            try:
                await self._close_card(row, reason="restart")
            except Exception:  # noqa: BLE001
                log.debug("could not expire question %s", row.get("id"), exc_info=True)

    async def _expire_pending_permissions(self) -> None:
        """Restart sweep: every approval a previous process left pending is denied.

        The approval twin of :meth:`_expire_pending_questions` (T928, contract
        §21): a row a dead daemon left ``pending`` has no waiter, and no sweep
        used to close it — ``Agent._settle_pending_permissions`` only runs per
        session when a turn ends abnormally. Closing it as ``deny``/``system``
        is the honest state (nobody approved it), and the announced
        ``reason="restart"`` is what keeps the reason traceable: the row says
        who decided, the event says why, and the event replays after the restart.

        Deliberately *not* routed through :meth:`resolve_permission`: that path
        wakes a live waiter and stamps a client's ``by``, while a boot sweep can
        only ever be the single writer of rows nobody waits on and must state
        ``reason="restart"`` — which ``resolve_permission`` has no parameter for.
        Both are writers, and both announce on their own write (T927); the sweep
        therefore cannot double-publish a row ``resolve_permission`` already
        closed, because the conditional write returns ``False`` for it.
        """
        try:
            rows = await self.store.list_permissions(status="pending")
        except Exception:  # noqa: BLE001 - a boot sweep must not block startup
            log.warning("could not list pending permissions on start", exc_info=True)
            return
        for row in rows:
            request_id = row.get("id")
            if not request_id:
                continue
            try:
                # T930: shared conditional-write + announce/wake gate. A row
                # another writer already closed is LOST and stays silent.
                settled = await settle_conditionally(
                    lambda rid=request_id: self.store.resolve_permission(
                        rid, "deny", "system", iso_now()
                    ),
                    read_back=self.store.get_permission,
                    row_id=request_id,
                    what=f"permission {request_id}",
                    logger=log,
                )
                if not settled.may_announce:
                    continue
                await self.bus.publish(
                    "permission.resolved",
                    row.get("session"),
                    {
                        "request_id": request_id,
                        "decision": "deny",
                        "by": "system",
                        "reason": "restart",
                    },
                )
                await self.permissions.wake_closed(request_id, decision="deny", by="system")
            except Exception:  # noqa: BLE001 - one row must not stop the boot sweep
                log.debug("could not expire permission %s", request_id, exc_info=True)

    # -- events ------------------------------------------------------------
    async def replay(self, since: int, limit: int = 5000) -> list[Any]:
        return await self.bus.replay(since, limit)

    async def open_stream(self, since: int, limit: int = 5000) -> tuple[list[Any], Any]:
        """Replay + subscribe atomically, so a live event is never also replayed."""
        return await self.bus.open_stream(since, limit)

    def subscribe(self) -> AsyncIterator[Any]:
        return self.bus.subscribe()

    # -- helpers -----------------------------------------------------------
    def _resolve_cwd(self, cwd: str | None) -> Path:
        """Session ``cwd`` must be inside the workspace or a registered root.

        The session ``cwd`` is metadata for the *session*, not a tool sandbox:
        tools stay confined to ``workspace`` (R2 will widen the file API).
        ``RootSet`` still refuses a cwd nobody registered, so a client cannot
        make the daemon believe it works in ``/`` or in someone else's tree.
        """
        resolved = self.root_set().resolve(cwd)
        if not resolved.is_dir():
            raise NiniError(f"cwd is not a directory: {cwd}", code="bad_request")
        return resolved

    async def _file_under_project(self, directory: Path, stamp: str) -> tuple[str, str]:
        """``(project_id, session path)`` for a cwd — the v5 filing rule, live.

        A session belongs to the most specific writable root that holds its cwd
        (``RootSet.root_for``, the same rule `PATCH /api/sessions {"cwd"}` and
        the v5 migration use), and ``path`` is the cwd relative to that root
        (``""`` at the root itself).

        Filing is what makes "project → many sessions" exist for a session the
        daemon creates, not just for one the migration imported: the `projects`
        row is upserted (idempotent by `path`) and stamped with `last_used`, so
        the project appears in ``GET /api/projects`` and its id resolves in
        ``GET /api/sessions?project=`` immediately.

        The root comes from the allow-list, so filing can never widen what the
        daemon may write: a project row is always a directory that was already a
        writable root.
        """
        root = self.root_set().root_for(directory)
        relative = "" if directory == root else directory.relative_to(root).as_posix()
        ident = project_id(root)
        row = await self.store.find_project(str(root))
        if row is None:
            row = project_row(root, created_at=stamp, last_used=stamp)
        else:
            row = {**row, "last_used": stamp}
        await self.store.upsert_project(row)
        # Keep the RootSet cache as fresh as the row it now serves.
        self._project_roots[str(root)] = row
        return str(row.get("id") or ident), relative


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

    # -- writable roots (R1) -----------------------------------------------
    async def start(self) -> None:
        await super().start()
        await self.refresh_roots()

    async def refresh_roots(self) -> None:
        """Re-read ``projects.path`` — the root list can grow while we run."""
        rows = await self.store.list_projects()
        self._project_roots = {str(row["path"]): row for row in rows if row.get("path")}

    async def register_workspace(self, path: str | Path, name: str | None = None) -> dict[str, Any]:
        row = self._remember_root(path, name=name)
        if name is None:
            # A repeat POST without a name must not reset a user-chosen one:
            # the default name `project_row` just filled in is only a *seed*,
            # the stored row wins when it already has a label.
            stored = await self.store.find_project(row["path"])
            if stored and stored.get("name"):
                row = {**row, "name": stored["name"]}
                self._project_roots[str(real_path(path))] = row
        await self.store.upsert_project(row)
        return row

    async def unregister_workspace(self, path: str | Path) -> bool:
        """Drop the ``projects`` row (R4.1). ``sessions.cwd`` is never touched."""
        removed = await self.store.delete_project(str(real_path(path)))
        await self.refresh_roots()
        return removed

    async def sessions_under(self, root: str | Path, limit: int = 5) -> dict[str, Any]:
        rows, total = await self.store.list_sessions_under(str(real_path(root)), limit=limit)
        return {"total": total, "sessions": rows}


__all__ = [
    "AUTO_CONTINUE_ON_BUDGET_ENV",
    "CAPABILITIES",
    "DEFAULT_DB_PATH",
    "FALLBACK_MODEL_ENV",
    "MAX_AUTO_CONTINUES_ENV",
    "MAX_ITERATIONS_ENV",
    "MAX_TURN_STEPS_ENV",
    "PROMPT_KEY_MAX_LENGTH",
    "PROMPT_KEY_TTL_SECONDS",
    "RuntimeBase",
    "SqliteRuntime",
    "TURN_BUDGET_SECONDS_ENV",
    "TURN_BUDGET_TOKENS_ENV",
    "TURN_TOTAL_SECONDS_ENV",
    "TURN_TOTAL_TOKENS_ENV",
    "resolve_auto_continue_on_budget",
    "resolve_fallback_model",
    "resolve_max_auto_continues",
    "resolve_max_turn_steps",
    "resolve_max_iterations",
    "resolve_turn_budget_seconds",
    "resolve_turn_budget_tokens",
    "resolve_turn_total_seconds",
    "resolve_turn_total_tokens",
]
