"""Host-side errors of the adapter seam, mapped to HTTP by the daemon.

`nini-service` already has an exception handler for `nini_core.errors.NiniError`
(`code` + `http_status`), so the adapter inherits the same typed behaviour when
core is importable. When it is not (e.g. the adapter SDK installed standalone in
an agent's venv) a minimal look-alike base class keeps the attributes stable —
the SDK must never hard-require nini-core.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

try:  # pragma: no cover - depends on the install set
    from nini_core.errors import NiniError as _HostError

    _CORE_ERRORS = True
except Exception:  # pragma: no cover - standalone SDK install

    class _HostError(Exception):
        code = "adapter_error"
        http_status = 502

        def __init__(self, message: str = "", *, code: str | None = None) -> None:
            super().__init__(message or type(self).__name__)
            if code is not None:
                self.code = code

    _CORE_ERRORS = False


class AdapterFailed(_HostError):
    """The adapter answered with ``adapter_failed`` (or crashed mid-call)."""

    code = "adapter_failed"
    http_status = 502


class AdapterAuthRequired(AdapterFailed):
    """The agent wants ``authenticate`` first; the login URL rides along.

    An adapter reports this in ``error.data`` (``code="auth_required"`` plus
    ``auth_url``/``method``/``available``). Without a typed host-side error the
    proxy used to collapse it into a bare ``adapter_failed``: the client saw
    "failed" and the login URL was gone, so "new session" could only spin.
    """

    code = "auth_required"
    http_status = 502

    def __init__(
        self,
        message: str,
        *,
        auth_url: str | None = None,
        method: str | None = None,
        available: Sequence[str] | None = None,
        acp_message: str | None = None,
        data: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.auth_url = auth_url
        self.method = method
        self.available = list(available) if available else None
        self.acp_message = acp_message
        self.data: dict[str, Any] = dict(data or {})


class AdapterUnavailable(AdapterFailed):
    """No live adapter connection (never started, or restarting)."""

    code = "adapter_unavailable"
    http_status = 503


class AdapterSessionBusy(AdapterFailed):
    """``-32011``: a turn is already running for that session (§25)."""

    code = "session_busy"
    http_status = 409


class AdapterSessionMissing(AdapterFailed):
    """The agent no longer has the session it was asked to run.

    ACP sessions live in the agent process's memory. After a bridge/agent
    restart, or when the user deletes the conversation on the agent side, the
    agent answers ``-32602 Invalid params: session not found`` — which used to
    reach the client as a generic ``acp_error`` (or, through this seam, a bare
    ``502 adapter_failed``). It is neither: the Nini session row is fine, its
    *agent-side* counterpart is gone, and only the user can decide what happens
    next (start a new session, or re-import).

    ``409`` for the same reason ``session_busy`` / ``loop_*`` are 409: a refusal
    the client can act on, not an engine fault. The code — not the status — is
    what clients switch on, and ``session_missing`` is distinct from
    ``not_found`` (which means "Nini has no such row", a 404).
    """

    code = "session_missing"
    http_status = 409

    def __init__(self, message: str, *, data: Mapping[str, Any] | None = None) -> None:
        super().__init__(message)
        self.data: dict[str, Any] = dict(data or {})


class AdapterTimeout(AdapterFailed, TimeoutError):
    """The adapter did not answer within the request timeout."""

    code = "adapter_timeout"
    http_status = 504


class AdapterProtocolError(AdapterFailed):
    """The adapter answered with something that is not a valid frame."""

    code = "adapter_protocol_error"
    http_status = 502


class AdapterConfigError(ValueError):
    """``~/.nini/config.toml`` ``[runtime]`` is unusable (missing command/url)."""


class DeliveryUnsupported(_HostError):
    """The agent a session was routed to cannot take a §36 ``delivery`` value.

    `AgentRouter.prompt` probes the owning runtime before it forwards anything.
    An explicit ``steer`` / ``break`` on an agent that never accepted the kwarg
    (the adapter protocol v1 proxy, an ACP bridge) is refused here instead of
    being silently downgraded to a queued prompt: the user asked to cut in, and
    "your message is at the back of the queue" is a different promise.

    `nini-service` maps this to ``409 {"code": "delivery_unsupported"}``. The
    client decides what to offer next (retry as ``delivery:"queue"``, or say
    "this agent cannot be steered") — the server never rewrites the request.
    """

    code = "delivery_unsupported"
    http_status = 409


class ModelSwitchUnsupported(AdapterFailed):
    """The agent a session was routed to cannot switch its model (contract §35.5).

    `AgentRouter.set_session_model` routes to the agent that owns the session and
    probes it for ``set_session_model`` before forwarding. An agent that never
    declared ``sessions.model`` (the ACP bridge, a stock adapter proxy) has no
    such hook, so an in-conversation switch is refused here — **never** rewritten
    as "change the default model": `PUT /api/providers/default` only aims *new*
    sessions, which is the exact no-op this contract increment exists to remove.

    It subclasses :class:`AdapterFailed` (so a caller catching adapter errors still
    sees it), but carries ``501`` / ``model_switch_unsupported`` — the code
    `nini-service` documents for a runtime without the hook. The service's
    ``NiniError`` handler maps ``http_status`` verbatim, so the per-session
    refusal reads the same as the single-runtime one.
    """

    code = "model_switch_unsupported"
    http_status = 501


class RenameUnsupported(AdapterFailed):
    """The agent a session was routed to cannot rename it (contract §35).

    `AgentRouter.rename_session` routes to the agent that owns the session and
    must probe it for ``rename_session`` before forwarding: an agent that never
    declared ``sessions.rename`` (a stock adapter proxy) has no such hook. This
    class is the typed answer — before it existed the router called the hook
    unconditionally and a proxy without it raised ``AttributeError``, which
    `nini-service` could only render as an HTTP **500**.

    It subclasses :class:`AdapterFailed` (so callers catching adapter errors still
    see it) but carries ``501`` / ``rename_unsupported``, the code the service
    documents for a runtime without the hook. An unsupported optional capability
    is always ``501 + <name>_unsupported``, never a 500.
    """

    code = "rename_unsupported"
    http_status = 501


class ConsoleLogUnsupported(AdapterFailed):
    """The agent a session was routed to has no `/consolelog` record hook.

    The per-call ring lives in the built-in runtime (see
    ``nini_core.agent.Agent.console_log``); an ACP bridge / stock adapter proxy
    never had a model-call log and cannot answer for one (T1375: an adapter with
    a record store — opencode's sqlite mirror — overrides ``console_log_page``
    and declares ``console.log``). `AgentRouter` probes the owning runtime and
    refuses here instead of letting ``AttributeError`` surface as a 500:
    `nini-service` maps this to ``501 {"code": "console_log_unsupported"}``,
    exactly like the other optional capabilities (an unsupported capability is
    always ``501 + <name>_unsupported``).
    """

    code = "console_log_unsupported"
    http_status = 501


class SessionJobsUnsupported(AdapterFailed):
    """The agent a session was routed to cannot list/cancel its background jobs.

    T1376: `/api/shell/jobs?session=` merges daemon shell jobs with the owning
    agent's own background jobs (opencode's ``job`` table: subagent runs are
    excluded here because they are listed through ``sessions.subagents``). Only
    an adapter that overrides ``list_session_jobs`` and ``cancel_session_job``
    declares ``sessions.jobs``; a core session or a stock adapter is refused
    with this typed 501 instead of an ``AttributeError`` / 500.
    """

    code = "session_jobs_unsupported"
    http_status = 501


class CompactUnsupported(AdapterFailed):
    """The agent a session was routed to cannot compact its own context.

    `/compact` folds the *stored transcript* into a summary and pins a floor for
    later requests — a fact only the engine that owns the transcript knows
    (``nini_core.agent.Agent.compact``). An ACP agent (opencode, workbuddy) keeps
    its context on its own side and has no such hook: its transcript here is a
    read-only mirror, so summarising it would produce a summary that the agent
    it belongs to never reads. `AgentRouter` probes the owning runtime and
    refuses here instead of letting ``AttributeError`` surface as a 500;
    `nini-service` maps this to ``501 {"code": "compact_unsupported"}`` — the
    same "unsupported optional capability is always 501 + <name>_unsupported"
    rule as every other capability.
    """

    code = "compact_unsupported"
    http_status = 501


class CwdUnsupported(AdapterFailed):
    """The agent a session was routed to cannot **move** it to another directory (R2).

    `PATCH /api/sessions/{id} {"cwd": …}` is a core-store fact: the directory the
    next turn runs in, and the project row the session files under. Core serves it
    through ``update_session``; an ACP bridge (opencode, a stock adapter proxy)
    owns its own workspace and has no such hook, so the move is refused here.

    It subclasses :class:`AdapterFailed` (callers catching adapter errors still see
    it) but carries ``501`` / ``cwd_unsupported`` — the exact code the single-core
    route answers when the runtime has no ``update_session`` at all. The service's
    ``NiniError`` handler maps ``http_status`` verbatim, so the multi-agent answer
    reads the same as the single-agent one: an unsupported optional capability is
    ``501 + <name>_unsupported``, never a 500 and never a silent success.
    """

    code = "cwd_unsupported"
    http_status = 501


class EchoUnsupported(AdapterFailed):
    """This daemon has no store to file the echo bucket in (T833).

    The echo bucket (`project_id="echo"`, `agent="echo"`) is a **stored** row:
    guests see it through the visibility rule, and it lives in the daemon's own
    (core) store. A router configured with no ``transport = "core"`` profile
    owns no store at all, so "create an echo session" has nowhere to land — it
    would become a plain session of the default agent, outside the bucket and
    visible to no guest, which is the bug T833 fixes.

    ``501`` for the same reason ``cwd_unsupported`` / ``loop_unsupported`` are
    501: an optional capability this daemon does not have. Callers normally
    never see it: the service asks ``echo_supported()`` / probes the signature
    first (the one judgement in ``nini_service.echo_area.echo_host``). It exists
    so a caller that skips that check fails loudly instead of misfiling a row.
    """

    code = "echo_unsupported"
    http_status = 501


class LoopUnsupported(AdapterFailed):
    """The agent a session was routed to cannot run loop mode (``/loop``).

    `AgentRouter.start_loop` / ``stop_loop`` / ``resume_loop`` / ``loop_status``
    route to the agent that owns the session and probe it for the hook before
    forwarding. Only a core-backed profile serves ``/loop``; an external agent
    (an ACP bridge, a stock adapter proxy) has no such hook, so the operation is
    refused here — **never** served by some other agent because *it* happens to
    support loop mode. A session belongs to exactly one agent, and loop mode's
    unconditional tool bypass (see ``nini_core.loop``) is not something a global
    "some agent can do it" bit may grant.

    It subclasses :class:`AdapterFailed` (callers catching adapter errors still
    see it) but carries ``501`` / ``loop_unsupported``, the code `nini-service`
    documents for a runtime without the hook — an unsupported optional capability
    is always ``501 + <name>_unsupported``, never a 500.
    """

    code = "loop_unsupported"
    http_status = 501


class PagingUnsupported(_HostError):
    """The routed runtime cannot page the *merged* session list.

    Keyset paging (`GET /api/sessions?before=`) is a core-store feature: the
    router's list is a union over agents that each keep their own timestamps, so
    there is no cursor that resumes across them. Before this class the service
    answered ``501 paging_unsupported`` from its "no ``page_sessions``" branch;
    the router now *has* the method (it must, to filter by project), so the same
    answer is raised here instead of silently replaying page one.
    """

    code = "paging_unsupported"
    http_status = 501


class SubagentsUnsupported(_HostError):
    """The routed runtime cannot list a parent's subagents by ``parent_id``.

    Same story as :class:`PagingUnsupported`: the union has no notion of one
    agent's parent/child tree, so a filtered read is refused loudly rather than
    answered with the unfiltered list (which would look filtered).
    """

    code = "subagents_unsupported"
    http_status = 501


class PinUnsupported(_HostError):
    """The agent a session was routed to cannot pin it (contract §32).

    `AgentRouter` exposes ``pin_session`` once a core profile can serve the
    `pinned` block; a session that belongs to an external agent which never
    declared ``sessions.pin`` is refused here. `nini-service`'s error handler
    sees a ``NiniError`` and maps this to ``501 {"code": "pin_unsupported"}``,
    the same code the single-adapter path uses when the runtime has no
    ``pin_session`` at all.
    """

    code = "pin_unsupported"
    http_status = 501


__all__ = [
    "AdapterAuthRequired",
    "AdapterConfigError",
    "AdapterFailed",
    "AdapterProtocolError",
    "AdapterSessionBusy",
    "AdapterSessionMissing",
    "AdapterTimeout",
    "AdapterUnavailable",
    "CompactUnsupported",
    "CwdUnsupported",
    "DeliveryUnsupported",
    "EchoUnsupported",
    "LoopUnsupported",
    "ModelSwitchUnsupported",
    "PagingUnsupported",
    "PinUnsupported",
    "RenameUnsupported",
    "SubagentsUnsupported",
]
