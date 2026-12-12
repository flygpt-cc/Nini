"""The narrow client seam the TUI codes against.

Production uses :class:`NiniClientAdapter` over ``nini_client.NiniClient`` (so
REST + WS, auth and reconnect logic stay in one place).  Tests use a fake with
the same shape.  The protocol is deliberately tiny: if a method is missing, the
command palette says so instead of the TUI crashing.

Data loading is *paged*, never wholesale: the TUI opens a session with the
newest ``limit`` messages (:meth:`snapshot_page`) and walks backwards with
:meth:`messages_page`.  Every logical request is counted in
:attr:`NiniClientAdapter.requests`, which is what the startup budget (``info`` +
``sessions`` only, zero snapshots) is measured against.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import logging
import re
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol, runtime_checkable

log = logging.getLogger("nini_cli.tui.client")

if TYPE_CHECKING:  # pragma: no cover - typing only
    from nini_client import NiniClient


@runtime_checkable
class TuiClient(Protocol):
    async def info(self) -> dict[str, Any]: ...

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]: ...

    async def page_sessions(
        self, limit: int = 30, before: str | None = None, *, project: str | None = None
    ) -> dict[str, Any]: ...

    #: Project switcher seam: ``GET /api/projects`` (capability ``projects.list``).
    async def list_projects(self) -> list[dict[str, Any]]: ...

    async def create_session(
        self, title: str | None = None, *, model: str | None = None, cwd: str | None = None
    ) -> dict[str, Any]: ...

    async def register_workspace(self, path: str) -> dict[str, Any]: ...

    async def delete_session(self, session_id: str) -> None: ...

    #: Optional seam: ``supports(client, "set_pin")`` gates the sidebar's pin
    #: entry. (`update_session`, used by rename, is gated the same way.)
    async def set_pin(self, session_id: str, *, pinned: bool = True) -> dict[str, Any]: ...

    async def snapshot(self, session_id: str) -> dict[str, Any]: ...

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]: ...

    async def messages_page(
        self, session_id: str, limit: int = 50, before: Any = None
    ) -> dict[str, Any]: ...

    async def session_children(self, session_id: str) -> list[dict[str, Any]]: ...

    async def prompt(self, session_id: str, text: str) -> str: ...

    async def prompt_queued(self, session_id: str, text: str) -> dict[str, Any]: ...

    async def prompt_priority(self, session_id: str, text: str) -> dict[str, Any]: ...

    #: ADR-0007 mid-turn delivery. Present only when the daemon advertises
    #: ``prompt.steer``; ``supports(client, "prompt_steer")`` is the client half
    #: of the capability check.
    async def prompt_steer(self, session_id: str, text: str) -> dict[str, Any]: ...

    async def prompt_queue_delivery(self, session_id: str, text: str) -> dict[str, Any]: ...

    async def prompt_break(self, session_id: str, text: str) -> dict[str, Any]: ...

    async def queue_list(self, session_id: str) -> list[dict[str, Any]]: ...

    async def queue_promote(self, session_id: str, queue_id: str) -> dict[str, Any]: ...

    async def queue_remove(self, session_id: str, queue_id: str) -> dict[str, Any]: ...

    async def abort(self, session_id: str) -> Any: ...

    #: `/compact` (2026-12-08): fold the older transcript into a summary. Gated
    #: on the ``context.compact`` bit — a daemon without it never gets the call.
    async def compact(self, session_id: str, keep: int = 6) -> dict[str, Any]: ...

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None: ...

    #: Contract §40 decision cards: one POST per answered request. Gated on the
    #: `questions` capability bit — an older daemon never sees this call.
    async def resolve_question(
        self, request_id: str, answers: Sequence[Sequence[str]], *, by: str = "cli"
    ) -> dict[str, Any]: ...

    async def list_questions(self, session_id: str) -> list[dict[str, Any]]: ...

    async def relay_status(self) -> dict[str, Any]: ...

    async def files_tree(
        self, path: str = ".", depth: int = 1, *, root: str | None = None
    ) -> Any: ...

    async def files_search(
        self, query: str, limit: int = 10, *, root: str | None = None
    ) -> list[dict[str, Any]]: ...

    async def skills(self) -> list[dict[str, Any]]: ...

    async def run_shell(self, command: str, cwd: str | None = None) -> str: ...

    async def start_shell_job(
        self, command: str, *, cwd: str | None = None, session: str | None = None
    ) -> dict[str, Any]: ...

    # `/loop` (design §5 / §6.2). A daemon without the `loop` bit never gets
    # these calls: the app gates on `loop_capable()` first.
    async def loop_start(
        self, session_id: str, goal: str, *, acknowledged: bool = True
    ) -> dict[str, Any]: ...

    async def loop_get(self, session_id: str) -> dict[str, Any]: ...

    async def loop_action(self, session_id: str, action: str) -> dict[str, Any]: ...

    async def loop_stop(self, session_id: str) -> dict[str, Any]: ...

    async def loop_audit(
        self, session_id: str, *, last: int = 20, round: int | None = None
    ) -> list[dict[str, Any]]: ...

    def events(
        self, since: int = 0, *, reconnect: bool = True
    ) -> AsyncIterator[dict[str, Any]]: ...

    async def aclose(self) -> None: ...


class ShellCwdRefused(Exception):
    """`!cmd` was refused because the session's cwd is not writable any more.

    R4.2: the daemon answers ``403 root_not_allowed`` with a ``hint`` (the
    one-line fix) and the rejected ``path``; the TUI shows both instead of a raw
    HTTP status and **never** changes the session's directory on its own.
    """

    def __init__(self, hint: str | None = None, path: str | None = None) -> None:
        super().__init__(hint or "root_not_allowed")
        self.hint = hint
        self.path = path


@dataclass
class RequestCounter:
    """Per-route count of the requests a client actually sent.

    The startup budget ("info + sessions, zero snapshots") and the E2E numbers
    in ``docs/TUI.md`` are read from here, so they are measured, not asserted by
    faith.  Named by route, never by method chain: ``snapshot`` means one
    ``GET /api/sessions/{id}/snapshot``.
    """

    counts: dict[str, int] = field(default_factory=dict)

    def add(self, name: str, n: int = 1) -> None:
        self.counts[name] = self.counts.get(name, 0) + n

    @property
    def total(self) -> int:
        return sum(self.counts.values())

    def get(self, name: str) -> int:
        return self.counts.get(name, 0)

    def reset(self) -> None:
        self.counts.clear()

    def snapshot(self) -> dict[str, int]:
        return dict(sorted(self.counts.items()))


class NiniClientAdapter:
    """Thin pass-through; ``events`` keeps the SDK's ``since`` replay contract."""

    def __init__(self, client: NiniClient) -> None:
        self._client = client
        self.requests = RequestCounter()

    @property
    def raw(self) -> NiniClient:
        return self._client

    async def info(self) -> dict[str, Any]:
        self.requests.add("info")
        return await self._client.info()

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        self.requests.add("sessions")
        return await self._client.list_sessions(limit=limit)

    async def list_projects(self) -> list[dict[str, Any]]:
        """``GET /api/projects`` — the ``/project`` switcher's rows.

        → ``{items: [{id, path, name, remote, last_used, sessions}]}``, most
        recently used first.  The Python SDK has no typed method yet, so this
        speaks the documented route directly.  A service without the route
        answers 404, which raises; the caller gates on the ``projects.list``
        capability first, so that is a broken server rather than an old one.
        """

        self.requests.add("projects")
        data = await self._client._request("GET", "/api/projects")  # noqa: SLF001
        items = data.get("items") if isinstance(data, dict) else data
        if not isinstance(items, list):
            return []
        return [dict(item) for item in items if isinstance(item, dict)]

    async def page_sessions(
        self,
        limit: int = 30,
        before: str | None = None,
        *,
        project: str | None = None,
    ) -> dict[str, Any]:
        """One keyset page (contract §27/§32): ``items``, ``pinned``, has_more, cursor.

        The session picker resumes from ``next_before``; the startup list keeps
        using :meth:`list_sessions` so a pre-cursor service still works.

        ``project`` (a project id or its absolute path) scopes **both** ``items``
        and ``pinned`` to one project (service contract: an unknown id answers
        ``404 project_not_found``, never the whole list).  The SDK's
        ``list_sessions_page`` predates the filter, so the filtered page is read
        from the same REST entry point every other paged call uses and normalised
        here; leaving ``project`` out keeps the SDK path byte-for-byte.
        """

        self.requests.add("sessions")
        if not project:
            return await self._client.list_sessions_page(limit=limit, before=before)
        params: dict[str, Any] = {"limit": limit, "project": project}
        if before:
            params["before"] = before
        data = await self._client._request(  # noqa: SLF001
            "GET", "/api/sessions", params=params
        )
        return _normalize_page(data)

    async def create_session(
        self, title: str | None = None, *, model: str | None = None, cwd: str | None = None
    ) -> dict[str, Any]:
        self.requests.add("session.create")
        return await self._client.create_session(title=title, model=model, cwd=cwd)

    async def register_workspace(self, path: str) -> dict[str, Any]:
        """R1: make the shell's project root writable before creating a session."""
        self.requests.add("workspace.register")
        return await self._client.register_workspace(path)

    async def delete_session(self, session_id: str) -> None:
        self.requests.add("session.delete")
        await self._client.delete_session(session_id)

    async def set_pin(self, session_id: str, *, pinned: bool = True) -> dict[str, Any]:
        """Contract §32: ``POST`` / ``DELETE /api/sessions/{id}/pin``.

        The Python SDK has no typed method yet, so the adapter speaks the
        documented route directly; a future SDK method wins when present.
        """

        self.requests.add("session.pin")
        raw_setter = getattr(self._client, "set_pin", None)
        if callable(raw_setter):
            return await raw_setter(session_id, pinned=pinned)
        method = "POST" if pinned else "DELETE"
        payload = await self._client._request(method, f"/api/sessions/{_seg(session_id)}/pin")
        body = payload if isinstance(payload, dict) else {}
        session = body.get("session")
        return dict(session) if isinstance(session, dict) else {}

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        self.requests.add("snapshot")
        return await self._client.snapshot(session_id)

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        """``GET /api/sessions/{id}/snapshot?limit=N`` — the newest page only.

        The SDK's ``snapshot()`` predates paging, so this goes through the
        client's REST entry point (same token, base URL and error handling as
        every other call). A service without paging ignores the unknown query
        parameter and answers with the full transcript; ``load_snapshot`` then
        keeps the newest page and reports ``has_more`` accordingly.
        """

        self.requests.add("snapshot")
        data = await self._client._request(  # noqa: SLF001
            "GET", f"/api/sessions/{_seg(session_id)}/snapshot", params={"limit": limit}
        )
        return data if isinstance(data, dict) else {}

    async def messages_page(
        self, session_id: str, limit: int = 50, before: Any = None
    ) -> dict[str, Any]:
        """``GET /api/sessions/{id}/messages?limit=N&before=<seq>`` (older page)."""

        self.requests.add("messages")
        params: dict[str, Any] = {"limit": limit}
        if before is not None:
            params["before"] = before
        data = await self._client._request(  # noqa: SLF001
            "GET", f"/api/sessions/{_seg(session_id)}/messages", params=params
        )
        return data if isinstance(data, dict) else {}

    async def session_children(self, session_id: str) -> list[dict[str, Any]]:
        """``GET /api/sessions/{id}/children`` — every subagent of a parent.

        The fold uses ``subagent_summary`` for the first frame and only pays this
        request when the sample cannot answer "show all" (N140).  A bare array or
        ``{items}`` / ``{children}`` are all accepted; an older service's 404
        raises, which the picker turns into one retry row.
        """

        self.requests.add("children")
        data = await self._client._request(  # noqa: SLF001
            "GET", f"/api/sessions/{_seg(session_id)}/children"
        )
        if isinstance(data, list):
            return [item for item in data if isinstance(item, dict)]
        if isinstance(data, dict):
            for key in ("items", "children"):
                rows = data.get(key)
                if isinstance(rows, list):
                    return [item for item in rows if isinstance(item, dict)]
        return []

    async def prompt(self, session_id: str, text: str) -> str:
        self.requests.add("prompt")
        return await self._client.prompt(session_id, text)

    async def prompt_queued(self, session_id: str, text: str) -> dict[str, Any]:
        """``POST /prompt {"queue": true}`` — returns the 202 receipt body.

        The SDK's ``prompt()`` returns only ``message_id`` (``""`` when queued),
        so the receipt — ``{queued, queue_id, position, message_id}`` — is read
        straight from the same REST entry point every other paged call uses.
        Raises ``NiniHTTPError`` for ``429 queue_full`` / legacy ``409``.
        """

        self.requests.add("prompt")
        data = await self._client._request(  # noqa: SLF001
            "POST",
            f"/api/sessions/{_seg(session_id)}/prompt",
            json_body={"text": text, "queue": True},
        )
        return data if isinstance(data, dict) else {}

    async def prompt_priority(self, session_id: str, text: str) -> dict[str, Any]:
        """``POST /prompt {"priority": true}`` — insert at the queue head.

        Idle: the turn runs normally and the body is ``{message_id}``.  Busy:
        the service answers the same 202 receipt as ``queue:true`` with
        ``position: 1``.  429/409 propagate as ``NiniHTTPError``.

        ``queue:true`` rides along as a **graceful degradation**: a service that
        predates ``priority`` but knows the queue still enqueues it (at the tail
        instead of the head) rather than answering a raw 409.
        """

        self.requests.add("prompt")
        data = await self._client._request(  # noqa: SLF001
            "POST",
            f"/api/sessions/{_seg(session_id)}/prompt",
            json_body={"text": text, "queue": True, "priority": True},
        )
        return data if isinstance(data, dict) else {}

    async def prompt_steer(self, session_id: str, text: str) -> dict[str, Any]:
        """ADR-0007: ``POST /prompt {"delivery":"steer"}``.

        The SDK's ``prompt`` returns a ``str``-compatible :class:`PromptResult`;
        the TUI wants the whole parsed body (``delivered`` / ``delivery_state`` /
        ``queued``/…), so it is read from the result's ``data``.
        """

        self.requests.add("prompt")
        result = await self._client.prompt(session_id, text, delivery="steer")
        return _prompt_payload(result)

    async def prompt_queue_delivery(self, session_id: str, text: str) -> dict[str, Any]:
        """ADR-0007: ``POST /prompt {"delivery":"queue"}`` (force queue)."""

        self.requests.add("prompt")
        result = await self._client.prompt(session_id, text, delivery="queue")
        return _prompt_payload(result)

    async def prompt_break(self, session_id: str, text: str) -> dict[str, Any]:
        """ADR-0007: ``POST /prompt {"delivery":"break"}`` via ``break_turn``."""

        self.requests.add("prompt")
        result = await self._client.break_turn(session_id, text)
        return _prompt_payload(result)

    async def queue_list(self, session_id: str) -> list[dict[str, Any]]:
        """``GET /sessions/{id}/queue`` — the waiting prompts (contract §28)."""

        self.requests.add("queue")
        data = await self._client._request(  # noqa: SLF001
            "GET", f"/api/sessions/{_seg(session_id)}/queue"
        )
        items = data.get("items") if isinstance(data, dict) else data
        if not isinstance(items, list):
            return []
        return [item for item in items if isinstance(item, dict)]

    async def queue_promote(self, session_id: str, queue_id: str) -> dict[str, Any]:
        """``POST /sessions/{id}/queue/{qid}/promote`` — move one to the head."""

        self.requests.add("queue.promote")
        data = await self._client._request(  # noqa: SLF001
            "POST",
            f"/api/sessions/{_seg(session_id)}/queue/{_seg(queue_id)}/promote",
            json_body={},
        )
        return data if isinstance(data, dict) else {}

    async def queue_remove(self, session_id: str, queue_id: str) -> dict[str, Any]:
        """``DELETE /sessions/{id}/queue/{qid}`` — drop one waiting prompt."""

        self.requests.add("queue.remove")
        data = await self._client._request(  # noqa: SLF001
            "DELETE", f"/api/sessions/{_seg(session_id)}/queue/{_seg(queue_id)}"
        )
        return data if isinstance(data, dict) else {}

    async def loop_start(
        self, session_id: str, goal: str, *, acknowledged: bool = True
    ) -> dict[str, Any]:
        """``POST /api/sessions/{id}/loop`` — start a managed run."""

        self.requests.add("loop")
        data = await self._client._request(  # noqa: SLF001
            "POST",
            f"/api/sessions/{_seg(session_id)}/loop",
            json_body={"goal": goal, "acknowledged": bool(acknowledged)},
        )
        return data if isinstance(data, dict) else {}

    async def loop_get(self, session_id: str) -> dict[str, Any]:
        """``GET /api/sessions/{id}/loop`` — `{"loop": state|null}`."""

        self.requests.add("loop")
        data = await self._client._request(  # noqa: SLF001
            "GET", f"/api/sessions/{_seg(session_id)}/loop"
        )
        return data if isinstance(data, dict) else {}

    async def loop_action(self, session_id: str, action: str) -> dict[str, Any]:
        """``PATCH /api/sessions/{id}/loop`` `{"action": pause|resume|done}`."""

        self.requests.add("loop.action")
        data = await self._client._request(  # noqa: SLF001
            "PATCH",
            f"/api/sessions/{_seg(session_id)}/loop",
            json_body={"action": action},
        )
        return data if isinstance(data, dict) else {}

    async def loop_stop(self, session_id: str) -> dict[str, Any]:
        """``DELETE /api/sessions/{id}/loop`` — end the run and clear approvals."""

        self.requests.add("loop.stop")
        data = await self._client._request(  # noqa: SLF001
            "DELETE", f"/api/sessions/{_seg(session_id)}/loop"
        )
        return data if isinstance(data, dict) else {}

    async def loop_audit(
        self, session_id: str, *, last: int = 20, round: int | None = None
    ) -> list[dict[str, Any]]:
        """``GET …/loop/audit?last=N&round=R`` — auto-approved tool calls."""

        self.requests.add("loop.audit")
        query = f"?last={int(last)}"
        if round is not None:
            query += f"&round={int(round)}"
        data = await self._client._request(  # noqa: SLF001
            "GET", f"/api/sessions/{_seg(session_id)}/loop/audit{query}"
        )
        items = data.get("items") if isinstance(data, dict) else data
        if not isinstance(items, list):
            return []
        return [item for item in items if isinstance(item, dict)]

    async def abort(self, session_id: str) -> dict[str, Any]:
        """``POST /abort`` — returns the body so the TUI can restore ``cleared``."""

        self.requests.add("abort")
        data = await self._client._request(  # noqa: SLF001
            "POST", f"/api/sessions/{_seg(session_id)}/abort", json_body={}
        )
        return data if isinstance(data, dict) else {}

    async def compact(self, session_id: str, keep: int = 6) -> dict[str, Any]:
        """``POST /api/sessions/{id}/compact {"keep": N}`` (2026-12-08).

        The SDK has no typed ``compact`` yet, so the documented route is spoken
        directly (same token and error handling as every other call). A refusal
        raises ``NiniHTTPError``: 409 ``turn_running``/``compact_running``,
        400 ``nothing_to_compact``, 501 ``compact_unsupported``.
        """

        self.requests.add("compact")
        data = await self._client._request(  # noqa: SLF001
            "POST",
            f"/api/sessions/{_seg(session_id)}/compact",
            json_body={"keep": int(keep)},
        )
        return data if isinstance(data, dict) else {}

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        # The service stamps `by="cli"` when the caller omits it, matching the
        # web console's attribution for a CLI approval (contract §21).
        # `scope` is contract §23: once / turn / session.
        self.requests.add("permission")
        await self._client.resolve_permission(request_id, decision, scope=scope)

    async def resolve_question(
        self, request_id: str, answers: Sequence[Sequence[str]], *, by: str = "cli"
    ) -> dict[str, Any]:
        """``POST /api/questions/{id} {"answers", "by"}`` (contract §40).

        The SDK has no typed call yet, so the frozen route is spoken directly —
        same token, same error handling as every other REST call. Idempotent,
        first-writer-wins: a second POST returns the stored answers, not a 409.
        """

        self.requests.add("question")
        body = {"answers": [list(item) for item in answers], "by": by}
        data = await self._client._request(  # noqa: SLF001
            "POST", f"/api/questions/{_seg(request_id)}", json_body=body
        )
        return data if isinstance(data, dict) else {}

    async def list_questions(self, session_id: str) -> list[dict[str, Any]]:
        """``GET /api/questions?session=`` — pending only, oldest first (§3)."""

        self.requests.add("questions")
        data = await self._client._request(  # noqa: SLF001
            "GET", "/api/questions", params={"session": session_id}
        )
        items = data.get("questions") if isinstance(data, dict) else data
        if not isinstance(items, list):
            return []
        return [item for item in items if isinstance(item, dict)]

    async def relay_status(self) -> dict[str, Any]:
        """``/api/relay/status`` is not on the SDK surface yet (read-only GET)."""

        try:
            data = await self._client._request("GET", "/api/relay/status")  # noqa: SLF001
        except Exception:  # noqa: BLE001 — the footer is cosmetic
            return {}
        return data if isinstance(data, dict) else {}

    async def files_tree(self, path: str = ".", depth: int = 1, *, root: str | None = None) -> Any:
        """``?root=`` scopes relative paths (and the 403 set) to the session's cwd.

        Omitted, an older daemon answers exactly as before: the workspace.
        """

        return await self._client.files_tree(path, depth=depth, root=root)

    async def files_search(
        self, query: str, limit: int = 10, *, root: str | None = None
    ) -> list[dict[str, Any]]:
        """`GET /api/files/search` (the `@` completion backend).

        Not on the SDK surface yet, so this goes through the client's REST entry
        point — same token, same base URL, same error handling as every other
        call. ``root`` is the session's cwd (R2.1): completion lists the project
        the user is working in, not the directory `nini` happened to start in.
        Older services answer 404; the caller treats that as "no matches".
        """

        params: dict[str, Any] = {"q": query, "limit": limit}
        if root:
            params["root"] = root
        try:
            data = await self._client._request(  # noqa: SLF001
                "GET", "/api/files/search", params=params
            )
        except Exception:  # noqa: BLE001 — completion is best-effort, never fatal
            return []
        items = data.get("items") if isinstance(data, dict) else None
        if not isinstance(items, list):
            return []
        return [item for item in items if isinstance(item, dict)]

    async def skills(self) -> list[dict[str, Any]]:
        """`GET /api/skills` — the picker's Skills group.

        Older daemons answer 404; that is "no skills", not an error the prompt
        should report — `@` still completes files.
        """

        try:
            data = await self._client._request("GET", "/api/skills")  # noqa: SLF001
        except Exception:  # noqa: BLE001 — completion is best-effort
            return []
        items = data.get("items") if isinstance(data, dict) else None
        if not isinstance(items, list):
            return []
        return [item for item in items if isinstance(item, dict)]

    async def start_shell_job(
        self, command: str, *, cwd: str | None = None, session: str | None = None
    ) -> dict[str, Any]:
        """`!cmd` on a daemon that has background jobs: return before it finishes.

        Present only when the SDK has the route (``supports(client,
        "start_shell_job")``), which is how the TUI tells a daemon with
        ``shell.background`` from an older one that can only do :meth:`run_shell`.
        """

        self.requests.add("shell.start")
        return await self._client.start_shell_job(command, cwd=cwd, session=session)

    async def get_shell_job(self, job_id: str) -> dict[str, Any]:
        self.requests.add("shell.get")
        return await self._client.get_shell_job(job_id)

    async def kill_shell_job(self, job_id: str) -> dict[str, Any]:
        self.requests.add("shell.kill")
        return await self._client.kill_shell_job(job_id)

    async def run_shell(self, command: str, cwd: str | None = None) -> str:
        """`!cmd`: one command in a throwaway PTY, output returned as text.

        The daemon owns terminals (contract §25), so this is a real `$SHELL -i`
        in the session's cwd — not a subprocess on the machine running the TUI.
        A sentinel line marks the end (and carries `$?`); the PTY is closed right
        after, because `!cmd` is a one-shot run, not a live terminal.
        """

        import uuid

        marker = f"NINI_DONE_{uuid.uuid4().hex[:8]}"
        buffer = ""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 20.0
        try:
            # Inside the try: a refused cwd is answered by `POST /api/pty`
            # itself (403 root_not_allowed), before any shell exists.
            pty_id = await self._client.create_pty(cwd=cwd, cols=200, rows=60)
            if not pty_id:
                return ""
            async with self._client.pty(pty_id) as session:
                # Wait for the shell to draw its first prompt: an interactive
                # zsh can spend a second in rc files, and a command sent before
                # that is swallowed by the startup. Read until anything arrives,
                # then a short settle so the rest of the prompt is consumed.
                startup = loop.time() + 10.0
                while loop.time() < startup:
                    chunk = await _recv_text(session)
                    if chunk:
                        break
                else:
                    chunk = ""
                for _ in range(3):
                    more = await _recv_text(session, timeout=0.05)
                    if not more:
                        break
                await session.send(f"{command}; printf '\\n{marker}%s\\n' $?\r")
                while loop.time() < deadline:
                    chunk = await _recv_text(session)
                    if chunk is None:
                        continue
                    buffer += chunk
                    if _has_marker(buffer, marker):
                        break
                with contextlib.suppress(Exception):
                    await session.send("exit\r")
        except Exception as exc:  # noqa: BLE001 — a dead shell shows what it printed
            log.debug("run_shell failed: %s", exc)
            if getattr(exc, "code", None) == "root_not_allowed":
                # R4.2: surface the fix; the caller renders it and leaves cwd alone.
                raise ShellCwdRefused(
                    hint=getattr(exc, "hint", None), path=getattr(exc, "path", None)
                ) from exc
        return _clean_shell_output(buffer, marker, command)

    def events(self, since: int = 0, *, reconnect: bool = True) -> AsyncIterator[dict[str, Any]]:
        return self._client.events(since, reconnect=reconnect)

    async def aclose(self) -> None:
        await self._client.aclose()


def make_client(service_url: str, *, token: str | None, timeout: float = 30.0) -> TuiClient:
    # ``nini_client`` pulls in httpx (~50 ms of import) which a pure ``nini``
    # start would otherwise pay before the first frame is painted.
    from nini_client import NiniClient

    return NiniClientAdapter(NiniClient(service_url, token=token, timeout=timeout))


ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07")


PROMPT_RE = re.compile(r"^\s*(?:\S+@\S+\s+.*|nini\$|[$#%])\s*$")


async def _recv_text(session: Any, timeout: float = 0.25) -> str | None:
    """One text frame from a PTY socket; ``None`` on timeout or a control frame."""

    try:
        chunk = await session.recv(timeout=timeout)
    except TimeoutError:
        return None
    if isinstance(chunk, (dict, bytes)):
        return None
    return str(chunk)


def _has_marker(buffer: str, marker: str) -> bool:
    """The sentinel **line** (`MARK<code>`), not the echoed `printf '…MARK%s…'`.

    The command line is echoed back by the terminal before it runs, so a plain
    substring test would stop at the echo and return zero output.
    """

    text = ANSI_RE.sub("", buffer).replace("\r", "")
    return re.search(rf"(?m)^{re.escape(marker)}\d+\s*$", text) is not None


def _clean_shell_output(raw: str, marker: str, command: str = "") -> str:
    """Drop ANSI, CR, the echoed command and the shell prompt lines."""

    text = ANSI_RE.sub("", raw).replace("\r\n", "\n").replace("\r", "")
    lines: list[str] = []
    for line in text.split("\n"):
        if marker in line:
            continue
        stripped = line.strip()
        if not stripped:
            lines.append("")
            continue
        if stripped.startswith(command) and "printf" in stripped:
            continue
        if stripped == command:
            continue
        if PROMPT_RE.match(line):
            continue
        lines.append(line)
    while lines and not lines[-1].strip():
        lines.pop()
    while lines and not lines[0].strip():
        lines.pop(0)
    return "\n".join(lines)


def _seg(value: str) -> str:
    """Path-segment quoting (session ids are opaque, never trusted raw)."""

    from urllib.parse import quote

    return quote(str(value), safe="")


def _normalize_page(data: Any) -> dict[str, Any]:
    """One ``GET /api/sessions`` body → the paged shape the TUI reads.

    Mirrors ``NiniClient.list_sessions_page`` (a bare list, a pre-cursor body
    without ``has_more`` and an older daemon that ignores ``?project=`` all
    normalise to the same four keys), so the filter path and the unfiltered path
    cannot drift apart.
    """

    if isinstance(data, list):
        items = [item for item in data if isinstance(item, dict)]
        return {"items": items, "pinned": [], "has_more": False, "next_before": None}
    body = data if isinstance(data, dict) else {}
    raw_items = body.get("items")
    raw_pinned = body.get("pinned")
    cursor = body.get("next_before")
    return {
        "items": [item for item in raw_items if isinstance(item, dict)]
        if isinstance(raw_items, list)
        else [],
        "pinned": [item for item in raw_pinned if isinstance(item, dict)]
        if isinstance(raw_pinned, list)
        else [],
        "has_more": bool(body.get("has_more")) if "has_more" in body else False,
        "next_before": cursor if isinstance(cursor, str) and cursor else None,
    }


def _prompt_payload(result: Any) -> dict[str, Any]:
    """The full prompt response body from a ``PromptResult`` (or a bare dict)."""

    if isinstance(result, Mapping):
        return dict(result)
    data = getattr(result, "data", None)
    if isinstance(data, Mapping):
        payload = dict(data)
        payload.setdefault("message_id", str(result) if isinstance(result, str) else "")
        return payload
    return {"message_id": str(result) if isinstance(result, str) else ""}


def supports(client: object, method: str) -> bool:
    return callable(getattr(client, method, None))


def accepts_keyword(fn: object, name: str) -> bool:
    """True when ``fn`` takes ``name=`` (explicitly or through ``**kwargs``).

    Protocol doubles and the screenshot fakes predate ``root=``; asking the
    signature keeps them working instead of a TypeError on the file path.
    """

    try:
        parameters = inspect.signature(fn).parameters.values()  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False
    return any(
        parameter.name == name or parameter.kind is inspect.Parameter.VAR_KEYWORD
        for parameter in parameters
    )


def load_text(value: Any) -> str:
    return value if isinstance(value, str) else ""


def mapping(value: Any) -> Mapping[str, Any]:
    return value if isinstance(value, Mapping) else {}


__all__ = [
    "NiniClientAdapter",
    "RequestCounter",
    "TuiClient",
    "accepts_keyword",
    "load_text",
    "make_client",
    "mapping",
    "supports",
]
