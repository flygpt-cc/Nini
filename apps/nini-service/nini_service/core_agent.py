"""The daemon's own runtime as one profile of the multi-agent router (ADR-0006).

`AgentRouter` routes sessions to `RemoteRuntime`s — adapter processes and sockets.
When an operator declares ``transport = "core"``, the built-in
``nini_core.api.SqliteRuntime`` joins that registry through this thin wrapper,
without making `nini-adapter` (the SDK) depend on `nini-core`: the dependency
stays one-way, host → core.

The wrapper is deliberately a duck type of :class:`nini_adapter.remote.RemoteRuntime`:
the same ``agent_id``/``connected``/``info``/``subscribe`` surface, the same
Runtime contract methods, and events normalised to ``{type, session, data, ts}``
so the router can re-number and tag them exactly like an adapter's.

Lifetime differs on purpose. An adapter is a child process the registry may reap
when idle; the in-process runtime is owned by the daemon for its whole life, and
``nini_core``'s ``stop()`` is terminal (it closes the bus and sets ``_stopping``,
after which queued turns can never run). ``stop()`` is therefore a no-op: idle
reaping must never tear the built-in agent down.
"""

from __future__ import annotations

import inspect
import logging
from collections.abc import AsyncIterator, Mapping, Sequence
from typing import Any

from nini_adapter.config import AgentSpec
from nini_adapter.errors import (
    CompactUnsupported,
    ConsoleLogUnsupported,
    CwdUnsupported,
    DeliveryUnsupported,
    LoopUnsupported,
    ModelSwitchUnsupported,
)
from nini_adapter.signature import can_pass, note_drop, will_handle

log = logging.getLogger("nini_service.core_agent")


def _wire(event: Any) -> dict[str, Any]:
    """One core event as the plain dict shape `AgentRouter._publish` expects."""
    if isinstance(event, Mapping):
        data = dict(event)
    else:
        dump = getattr(event, "model_dump", None)
        data = dump(mode="json") if callable(dump) else dict(event)
    payload = data.get("data")
    return {
        "v": int(data.get("v") or 1),
        "seq": int(data.get("seq") or 0),
        "ts": data.get("ts"),
        "type": data.get("type"),
        "session": data.get("session"),
        "data": dict(payload) if isinstance(payload, Mapping) else {},
    }


def _capability_map(info: Mapping[str, Any]) -> dict[str, Any]:
    """Core reports capabilities as a list; the registry renders a mapping."""
    capabilities = info.get("capabilities")
    if isinstance(capabilities, Mapping):
        return dict(capabilities)
    return {str(name): True for name in capabilities or ()}


def _steer_on(runtime: Any) -> bool:
    """`NINI_STEER=off` wins over the method probe (core owns the kill switch)."""

    enabled = getattr(runtime, "steer_enabled", None)
    if isinstance(enabled, bool):
        return enabled
    if callable(getattr(runtime, "steer", None)):
        return True
    return False


def _runtime_capabilities(runtime: Any) -> dict[str, Any]:
    """The capabilities the built-in runtime **actually serves**.

    `nini_core.runtime.CAPABILITIES` is a static list: it predates
    `sessions.model`, `sessions.subagents` and `prompt.steer`, which the
    single-agent `/api/info` adds by probing the runtime (see
    `routes._supports_session_model` / `_supports_subagents`). `/api/agents`
    renders this map verbatim, so without the same probes a multi-agent
    catalogue advertised the built-in agent as *less* capable than it is —
    clients then hid nini's own model switch, subagent panel and steer entry.
    """

    caps = _capability_map(_safe_info(runtime))
    if callable(getattr(runtime, "set_session_model", None)):
        caps.setdefault("sessions.model", True)
    if callable(getattr(runtime, "subagent_summaries", None)) or callable(
        getattr(runtime, "subagent_summary", None)
    ):
        caps.setdefault("sessions.subagents", True)
    if _steer_on(runtime):
        caps.setdefault("prompt.steer", True)
    if callable(getattr(runtime, "console_log", None)):
        caps.setdefault("console.log", True)
    if callable(getattr(runtime, "compact", None)):
        caps.setdefault("context.compact", True)
    return caps


class CoreAgentRuntime:
    """One configured profile backed by the daemon's in-process runtime."""

    kind = "core"

    def __init__(self, runtime: Any, spec: AgentSpec) -> None:
        self.runtime = runtime
        self.spec = spec
        # Filled on `start()` from the core `info()` payload, so `/api/agents`
        # can show the built-in agent's capabilities like any adapter's. The
        # static list is completed by live probes (see `_runtime_capabilities`).
        self.capabilities: dict[str, Any] = _runtime_capabilities(runtime)

    # ------------------------------------------------------------ properties
    @property
    def agent_id(self) -> str:
        return self.spec.id

    @property
    def pid(self) -> int | None:
        # No child process: the daemon itself is the agent.
        return None

    @property
    def connected(self) -> bool:
        # True by construction: the runtime is in this process and cannot lose a
        # handshake. `AgentRegistry` therefore never treats it as reaped.
        return True

    @property
    def supports_pty(self) -> bool:
        # The daemon owns the PTY in core mode (same as the single-core path).
        return False

    @property
    def restarts(self) -> int:
        return 0

    @property
    def auth(self) -> None:
        """The built-in runtime can never need a browser login (ADR-0006).

        `/api/agents` carries an ``auth`` block for external agents that announced
        one; this row stays ``null`` so a client never renders a dead login link.
        """
        return None

    @property
    def runtime_error(self) -> str | None:
        return getattr(self.runtime, "runtime_error", None)

    @property
    def steer_enabled(self) -> bool:
        """Core owns the §36 kill switch (``NINI_STEER=off`` → every steer queues).

        The router probes this when it decides whether the core profile can be
        steered; hiding it would advertise a bit the engine has switched off.
        """
        return bool(getattr(self.runtime, "steer_enabled", True))

    def info(self) -> dict[str, Any]:
        return dict(_safe_info(self.runtime))

    # -------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        """Start the core runtime once; further calls are the runtime's own no-op."""
        await self.runtime.start()
        self.capabilities = _runtime_capabilities(self.runtime)

    async def stop(self) -> None:
        """No-op on purpose: see the module docstring.

        The registry reaps idle agents and, on shutdown, closes every agent. The
        built-in runtime is the daemon's, not the registry's, so neither path may
        stop it (core's ``stop()`` is terminal and would kill queued turns).
        Daemon exit goes through :meth:`shutdown` instead.
        """

    async def shutdown(self) -> None:
        """Stop the in-process runtime for real (daemon exit only).

        `AgentRouter.stop` calls this once, before it drops every runtime; it is
        what closes the core bus/store and MCP connectors that `start()` opened.
        """
        await self.runtime.stop()

    # ----------------------------------------------------------------- events
    async def subscribe(self) -> AsyncIterator[dict[str, Any]]:
        """Tail the core bus from its current tip, yielding router-shaped events.

        ``open_stream(latest_seq)`` is one bus critical section: the replay is
        empty (nothing newer than the tip) and the subscription is registered
        before any event can land in between. Closing the iterator unregisters
        the subscriber, so a cancelled router pump leaks nothing.
        """
        latest = int(getattr(self.runtime, "latest_seq", 0) or 0)
        bus = getattr(self.runtime, "bus", None)
        opener = getattr(bus, "open_stream", None)
        if callable(opener):
            events, subscription = await opener(latest)
        else:  # pragma: no cover - duck safety for an older core runtime
            events, subscription = [], self.runtime.subscribe()
        try:
            for event in events:
                yield _wire(event)
            async for event in subscription:
                yield _wire(event)
        finally:
            close = getattr(subscription, "aclose", None)
            if callable(close):
                await close()

    # -------------------------------------------------------------- sessions
    async def list_sessions(self, limit: int = 50) -> list[Any]:
        return await self.runtime.list_sessions(limit)

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
        *,
        agent: str | None = None,
        project_marker: str | None = None,
        owner_code_id: str | None = None,
    ) -> Any:
        """Create a session in the built-in store, forwarding the T812/T803/T833 facts.

        T833: this wrapper used to take ``(title, cwd, model)`` only, so the
        router's echo filing died one hop after it was forwarded. Each extra
        keyword is passed **only when the inner runtime names it**, so an older
        core keeps working unchanged: ``agent`` is the engine marker
        (``"echo"``: store the question, never call a provider),
        ``project_marker`` the bucket (``"echo"``: guest-visible), and
        ``owner_code_id`` the pairing digest of the guest that asked (T803).
        """
        kwargs: dict[str, Any] = {"title": title, "cwd": cwd, "model": model}
        create = self.runtime.create_session
        for name, value in (
            ("agent", agent),
            ("project_marker", project_marker),
            ("owner_code_id", owner_code_id),
        ):
            if value is not None and can_pass(create, name):
                kwargs[name] = value
        return await self.runtime.create_session(**kwargs)

    async def get_session(self, session_id: str) -> Any:
        return await self.runtime.get_session(session_id)

    async def owns_sessions(self, session_ids: Sequence[str]) -> set[str]:
        """Which of *session_ids* the built-in store **originated** (not mirrors).

        `AgentRouter` adopts an unbound session into this profile so that history
        from before the multi-agent switch keeps working, and it lists the core
        profile's own rows as core's. Both are only a fact recovery if core really
        is the owner: the OpenCode importer also writes into this store, under
        ``oc_<agent session id>`` with ``source='opencode'`` — a **copy** of
        another agent's conversation. Routing a prompt to such a row would append
        core turns to a transcript that belongs to that agent (ADR-0006: a session
        id belongs to exactly one agent), so a row with ``source``/``source_id``
        is not ours to adopt or to list as core's.

        A store that cannot answer (older core, a test double) reports every id as
        owned, which is the pre-guard rule.
        """
        store = getattr(self.runtime, "store", None)
        get = getattr(store, "get_session", None)
        if not callable(get):
            return {str(session_id) for session_id in session_ids}
        owned: set[str] = set()
        for session_id in session_ids:
            row = await get(str(session_id))
            if row is not None and not (row.get("source") or row.get("source_id")):
                owned.add(str(session_id))
        return owned

    async def list_pinned_sessions(
        self, limit: int = 50, *, project_id: str | None = None
    ) -> list[Any]:
        """Contract §32: the built-in store owns `pinned_at`, so it answers here.

        Without this delegate the router's pin block stays empty after the
        multi-agent switch (the router has no pin store of its own).
        ``project_id`` is forwarded only when the inner runtime knows it, so an
        older core keeps serving the machine-wide block it always did.
        """
        hook = self.runtime.list_pinned_sessions
        if project_id is not None and can_pass(hook, "project_id"):
            return await hook(limit, project_id=project_id)
        return await hook(limit)

    async def page_sessions(
        self,
        limit: int = 50,
        before: Any = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> tuple[list[Any], bool, Any]:
        """Keyset page from the built-in store (Phase B project filter included).

        `AgentRouter.page_sessions` delegates here whenever a request names a
        project: the `projects` table and `sessions.project_id` live in this
        runtime, and the router has no cursor of its own. Each optional kwarg is
        forwarded only when the inner signature names it, so an older core
        degrades to the page it already served instead of raising `TypeError`.
        """
        hook = self.runtime.page_sessions
        kwargs: dict[str, Any] = {}
        if can_pass(hook, "include_all"):
            kwargs["include_all"] = include_all
        if can_pass(hook, "parent_id"):
            kwargs["parent_id"] = parent_id
        if project_id is not None and can_pass(hook, "project_id"):
            kwargs["project_id"] = project_id
        return await hook(limit, before, **kwargs)

    async def list_projects(self) -> list[dict[str, Any]]:
        """Every project row plus its root-session count (Phase B, contract R5).

        The project table is core's; the router delegates here instead of
        pretending an ACP agent has projects. A core without the hook answers
        ``[]`` (an empty table is the same shape), never an error.
        """
        hook = getattr(self.runtime, "list_projects", None)
        if not callable(hook):
            return []
        return list(await hook())

    async def get_project(self, identifier: str) -> dict[str, Any] | None:
        """Resolve an id or absolute path to a project row (Phase B).

        ``None`` is core's own "no such project"; `AgentRouter.get_project`
        forwards it and the route turns it into ``404 project_not_found``.
        """
        hook = getattr(self.runtime, "get_project", None)
        if not callable(hook):
            return None
        return await hook(identifier)

    async def pin_session(self, session_id: str, pinned: bool = True) -> Any:
        """Pin/unpin through the core runtime (contract §32).

        `SessionNotFound` is core's own `LookupError`, which `AgentRouter._use`
        already treats as a miss (it drops a binding it adopted for the call).
        """
        return await self.runtime.pin_session(session_id, pinned=pinned)

    async def rename_session(self, session_id: str, title: str) -> Any:
        return await self.runtime.rename_session(session_id, title)

    async def update_session(self, session_id: str, **fields: Any) -> Any:
        """Forward ``PATCH /api/sessions/{id}`` (title and/or cwd) to the core runtime.

        R2 added ``SqliteRuntime.update_session``: one call that applies the
        optional fields of the patch. The keywords are forwarded **verbatim** (the
        route sends ``title=`` / ``cwd=``; a field added later must not need a
        second edit here). Core's typed errors bubble unchanged — ``SessionNotFound``
        (a ``LookupError`` → 404), ``RootNotAllowed`` (→ 403), a blank title
        (``ValueError`` → 422) — exactly like the single-core daemon.

        An older core without the combined hook keeps §35 behaviour for a
        title-only patch and answers the documented ``cwd_unsupported`` (501) for a
        move, instead of an ``AttributeError`` 500.
        """
        hook = getattr(self.runtime, "update_session", None)
        if callable(hook):
            return await hook(session_id, **fields)
        if fields.get("cwd") is None and fields.get("title") is not None:
            return await self.rename_session(session_id, fields["title"])
        raise CwdUnsupported("the built-in runtime cannot move a session (no `sessions.cwd`)")

    async def set_session_model(self, session_id: str, ref: str) -> Any:
        """Forward §35.5 to the built-in runtime (contract §35.5).

        The engine owns the routing catalogue and validates the ref before it
        writes, exactly like the single-core path: a malformed / unroutable ref
        raises ``invalid_model_ref`` / ``model_not_found`` (mapped to ``422`` by
        the route), and a miss is ``SessionNotFound`` (a ``LookupError`` that
        `AgentRouter._use` already treats as a 404). An older core without the
        hook answers :class:`ModelSwitchUnsupported` (→ 501) instead of an
        ``AttributeError`` 500, so the capability bit and the per-session refusal
        never disagree.
        """
        hook = getattr(self.runtime, "set_session_model", None)
        if not callable(hook):
            raise ModelSwitchUnsupported(
                "the built-in runtime cannot switch a session's model (no `sessions.model`)"
            )
        return await hook(session_id, ref)

    async def delete_session(self, session_id: str) -> None:
        await self.runtime.delete_session(session_id)

    # ----------------------------------------------------------- loop mode
    def _loop_hook(self, name: str) -> Any:
        """The core loop hook, or a typed ``501 loop_unsupported`` when absent.

        An older core without ``start_loop`` must answer the documented
        ``loop_unsupported`` (the same code an ACP agent gets) instead of an
        ``AttributeError`` 500, and the router's ``loop_supported`` probe and the
        per-session refusal then agree.
        """
        hook = getattr(self.runtime, name, None)
        if not callable(hook):
            raise LoopUnsupported(f"the built-in runtime cannot serve loop mode (no `{name}`)")
        return hook

    async def start_loop(
        self,
        session_id: str,
        goal: str,
        *,
        budgets: dict[str, Any] | None = None,
        acknowledged: bool = False,
    ) -> dict[str, Any]:
        """Forward ``/loop`` start to the engine (it owns acknowledgement/budgets)."""
        hook = self._loop_hook("start_loop")
        return await hook(session_id, goal, budgets=budgets, acknowledged=acknowledged)

    async def stop_loop(self, session_id: str, reason: str = "stopped") -> dict[str, Any] | None:
        hook = self._loop_hook("stop_loop")
        return await hook(session_id, reason)

    async def resume_loop(self, session_id: str) -> dict[str, Any]:
        hook = self._loop_hook("resume_loop")
        return await hook(session_id)

    async def pause_loop(self, session_id: str) -> dict[str, Any]:
        hook = self._loop_hook("pause_loop")
        return await hook(session_id)

    async def done_loop(self, session_id: str) -> dict[str, Any]:
        hook = self._loop_hook("done_loop")
        return await hook(session_id)

    async def loop_audit(
        self, session_id: str, *, last: int = 50, round: int | None = None
    ) -> list[dict[str, Any]]:
        hook = self._loop_hook("loop_audit")
        return await hook(session_id, last=last, round=round)

    async def loop_status(self, session_id: str) -> dict[str, Any] | None:
        hook = self._loop_hook("loop_status")
        return await hook(session_id)

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        """Contract §33.1 aggregate, straight from the built-in store.

        Without this delegate the wrapper hid a feature the core runtime has:
        `AgentRouter.subagents_supported` (and `/api/info`) sees one agent that
        cannot answer the read-only §33 reads, so a multi-agent daemon advertised
        no `sessions.subagents` bit. An older core without the hook answers `{}`
        — "no children" is the honest empty aggregate, not an error.
        """
        hook = getattr(self.runtime, "subagent_summaries", None)
        if not callable(hook):
            return {}
        return dict(await hook(parent_ids))

    async def subagent_summary(self, parent_id: str) -> dict[str, Any]:
        """One parent's §33 aggregate from the built-in store."""
        hook = getattr(self.runtime, "subagent_summary", None)
        if not callable(hook):
            return {"total": 0, "running": 0, "descendants": 0, "children": []}
        return dict(await hook(parent_id))

    async def console_log(self, session_id: str, limit: int = 50) -> list[dict[str, Any]]:
        """Forward `/consolelog`'s in-memory per-call ring (2026-12-08).

        An older core without the hook answers the documented
        ``console_log_unsupported`` (501) instead of an ``AttributeError`` 500,
        so the router's ``console_log_supported`` probe and the per-session
        refusal never disagree.
        """
        hook = getattr(self.runtime, "console_log", None)
        if not callable(hook):
            raise ConsoleLogUnsupported(
                "the built-in runtime keeps no `/consolelog` record (no `console_log`)"
            )
        result = hook(session_id, limit=limit)
        if inspect.isawaitable(result):
            result = await result
        return [dict(item) for item in result]

    async def console_log_page(
        self, session_id: str, limit: int = 50, before: str | None = None
    ) -> dict[str, Any]:
        """Forward the paged history read to the built-in runtime (v9)."""
        hook = getattr(self.runtime, "console_log_page", None)
        if not callable(hook):
            raise ConsoleLogUnsupported(
                "the built-in runtime keeps no `/consolelog` history (no `console_log_page`)"
            )
        page = await hook(session_id, limit=limit, before=before)
        return dict(page)

    async def compact(self, session_id: str, keep: int = 6) -> dict[str, Any]:
        """Forward `/compact` to the built-in engine (2026-12-08).

        The engine owns the stored transcript (and its typed refusals:
        ``SessionBusy`` → 409 ``turn_running`` by the route, ``CompactRunning``,
        ``NothingToCompact``, ``CompactFailed``), so this is a thin forward. An
        older core without the hook answers ``compact_unsupported`` (501) instead
        of an ``AttributeError`` 500, so `compact_supported` and the per-session
        refusal never disagree.
        """
        hook = getattr(self.runtime, "compact", None)
        if not callable(hook):
            raise CompactUnsupported(
                "the built-in runtime cannot compact its context (no `compact`)"
            )
        return dict(await hook(session_id, keep=keep))

    async def list_messages(self, session_id: str, limit: int = 200) -> list[Any]:
        return await self.runtime.list_messages(session_id, limit)

    async def history_page(
        self,
        session_id: str,
        *,
        limit: int,
        before: str | None = None,
        window: int = 1000,
    ) -> dict[str, Any] | None:
        """Forward the page-bounded window read when the inner core offers it (T1220)."""
        hook = getattr(self.runtime, "history_page", None)
        if not callable(hook):
            return None
        return await hook(session_id, limit=limit, before=before, window=window)

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        return await self.runtime.snapshot(session_id)

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None = None,
        *,
        client_request_id: str | None = None,
        delivery: str | None = None,
        queue: bool = False,
        priority: bool = False,
        author: dict[str, Any] | None = None,
    ) -> Any:
        """Forward to the built-in runtime, §36 ``delivery`` included.

        The wrapper used to hide ``queue`` (adapter-v1 semantics). It now states
        what the *core behind it* really accepts: a session bound to the core
        profile must be steerable exactly as it was in single-agent mode, which
        is what makes ``prompt.steer`` true for the default configuration
        (``nini`` core + one ACP agent). Each kwarg is still forwarded only when
        the inner runtime's signature names it, so an older core degrades to a
        ``TypeError``-free plain prompt instead of a false promise.

        T847: ``author`` is one of those kwargs. This wrapper sits on the
        ``routes → router → core`` path, so it naming the kwarg (and forwarding
        it) is what lets T816's identity reach ``message_authors`` at all — a
        drop here is the same "every bubble says 未知" bug as a drop anywhere
        else, so it is logged rather than swallowed.
        """
        accepted = self.runtime.prompt
        kwargs: dict[str, Any] = {}
        if author is not None:
            # T1026: commitment — only a named parameter really handles `author`.
            if will_handle(accepted, "author"):
                kwargs["author"] = author
            else:
                note_drop(
                    log,
                    self,
                    "core.prompt",
                    "author",
                    "core runtime does not declare 'author' on prompt: dropping the speaker "
                    "identity for session %s (its messages will read back {'kind': 'unknown'})",
                    session_id,
                )
        if delivery is not None:
            # T1026: commitment — delivery/queue are promises, not safe passes.
            if will_handle(accepted, "delivery"):
                kwargs["delivery"] = delivery
            elif delivery == "queue" and will_handle(accepted, "queue"):
                kwargs["queue"] = True
            else:
                raise DeliveryUnsupported(
                    f"core runtime cannot take delivery={delivery!r} (contract §36)"
                )
        else:
            # T1026: commitment
            if queue and will_handle(accepted, "queue"):
                kwargs["queue"] = True
            # T1026: commitment
            if priority and will_handle(accepted, "priority"):
                kwargs["priority"] = True
        return await self.runtime.prompt(
            session_id,
            text,
            attachments=attachments,
            client_request_id=client_request_id,
            **kwargs,
        )

    async def abort(self, session_id: str) -> bool:
        return bool(await self.runtime.abort(session_id))

    async def permission_row(self, request_id: str) -> dict[str, Any] | None:
        """Forward the ledger read the T1028 gate needs (`permission.author`).

        A profile that keeps no permission ledger (an adapter) answers ``None``.
        T1109: ``None`` no longer means "keep the pre-T1028 answer" — the gate
        reads it as "this process cannot name the initiator" and refuses a
        visitor's signature, because the ask belongs to another process.
        """
        reader = getattr(self.runtime, "permission_row", None)
        if not callable(reader):
            return None
        try:
            return await reader(request_id)  # type: ignore[no-any-return]
        except LookupError:
            return None

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = "once",
        tool: str | None = None,
        source: str | None = None,
    ) -> dict[str, Any] | None:
        """Same call path the single-core service uses (`RuntimeBase.resolve_permission`).

        A missing request is a ``LookupError`` in core and ``KeyError`` in
        `RemoteRuntime`; translate so the router can move on to the next agent
        (and the service still answers 404) instead of aborting the search.
        """
        kwargs: dict[str, Any] = {"by": by, "scope": scope, "tool": tool}
        if can_pass(self.runtime.resolve_permission, "source"):
            kwargs["source"] = source
        try:
            return await self.runtime.resolve_permission(request_id, decision, **kwargs)
        except LookupError:
            raise KeyError(request_id) from None

    async def list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        """Pending decision cards (contract §40); empty when the runtime has none."""
        lister = getattr(self.runtime, "list_questions", None)
        if not callable(lister):
            return []
        return await lister(session_id)

    async def question_row(self, request_id: str) -> dict[str, Any] | None:
        """Forward the ledger read the T1124 answer gate needs (`questions.author`).

        Same shape as :meth:`permission_row`: a profile whose agent keeps the
        card in another process answers ``None``, and the gate reads that as
        "nobody can name the asker" — the card stays the host's to answer.
        """
        reader = getattr(self.runtime, "question_row", None)
        if not callable(reader):
            return None
        try:
            return await reader(request_id)  # type: ignore[no-any-return]
        except LookupError:
            return None

    async def resolve_question(
        self,
        request_id: str,
        answers: list[list[str]],
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Same 404 translation as :meth:`resolve_permission` (KeyError ⇒ 404).

        ``reason`` (T806 / contract §40.4) is forwarded only when the inner core
        names it, so an older core keeps the plain three-argument call while a
        current one records ``no_channel`` / ``expired``.
        """
        resolver = getattr(self.runtime, "resolve_question", None)
        if not callable(resolver):
            raise KeyError(request_id)
        kwargs: dict[str, Any] = {}
        if reason is not None and will_handle(resolver, "reason"):
            kwargs["reason"] = reason
        try:
            return await resolver(request_id, answers, by, **kwargs)
        except LookupError:
            raise KeyError(request_id) from None


def _safe_info(runtime: Any) -> dict[str, Any]:
    try:
        info = runtime.info()
    except Exception:  # a half-started runtime must not break the catalogue
        return {}
    return dict(info) if isinstance(info, Mapping) else {}


__all__ = ["CoreAgentRuntime"]
