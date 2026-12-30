"""Tool contract shared by every built-in tool.

Design rules
------------
* **Every** path is normalised through :func:`safe_path`, which resolves symlinks
  and rejects anything that escapes the workspace root with a structured
  ``path_escape`` error — tools never trust the model's path.
* Tools raise :class:`ToolError`; :meth:`Tool.run` converts it (and any other
  exception) into :class:`ToolResult`, so the agent always gets a structured
  answer instead of a traceback.
* ``ToolResult`` matches contract v1: ``{ok, output, error, duration_ms}`` plus
  an optional machine-readable ``code`` and ``meta``.
"""

from __future__ import annotations

import asyncio
import os
import tempfile
import time
from abc import ABC, abstractmethod
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..permission import EXTERNAL_PATH_DENIED

DEFAULT_MAX_OUTPUT = 100_000  # 100 KB, contract default
DEFAULT_BASH_TIMEOUT = 30.0

#: Actionable hints for the structured failure codes tools return. The hint is
#: additive (``ToolResult.hint``, tool part ``state.hint``, the error text the
#: model sees); ``error``/``code`` and the protocol shape stay unchanged.
ERROR_HINTS: dict[str, str] = {
    "path_escape": (
        "Use a path inside the workspace (relative paths resolve from the workspace "
        "root); use glob or grep to locate the file first."
    ),
    "external_path_denied": (
        "The outside-workspace path was not approved; stay inside the workspace or "
        "ask the user to approve that path."
    ),
    "not_found": (
        "Check the path/spelling with glob; for edit, copy old_string exactly from "
        "the current file."
    ),
    "bad_arguments": (
        "Check the tool schema: provide all required arguments with the right types "
        "and non-empty values."
    ),
    "binary_file": (
        "This is not a text file; inspect it with bash (file, xxd/hexdump) instead of read."
    ),
    "timeout": (
        "The output printed before the deadline is kept above; rerun once with a "
        "larger timeout_s instead of polling with sleep, or split the work into "
        "smaller steps."
    ),
    "ambiguous_match": (
        "old_string matches more than once; add surrounding context or pass replace_all=true."
    ),
    "is_directory": "This path is a directory; use glob or bash ls and read a file inside it.",
    "not_a_directory": "The path is not a directory; point cwd/path at a real directory.",
    "bad_pattern": "Fix the regular expression (or pass literal=true for plain text) and retry.",
    "exit_code": (
        "Read the command output/stderr, fix the failing command, then rerun; do not "
        "repeat it unchanged."
    ),
    "unknown_tool": "Use one of the tool names from the provided tool list.",
    "internal_error": "Check the arguments; if it persists, report the error instead of retrying.",
    "workstate_unavailable": (
        "The working-state ledger is unavailable in this session; keep going without note."
    ),
    "question_unavailable": "No user channel is attached; decide yourself or explain the blocker.",
    "skill_unavailable": "Skills are unavailable in this session; work from the project files.",
    "skill_not_found": "Use a skill name exactly as listed in the Skills index.",
    "skill_denied": "The skill permission refused loading its body; do not retry the same call.",
    "subagent_unavailable": "Subagents are unavailable in this session; do the work directly.",
}


def error_hint(code: str | None) -> str | None:
    """Actionable hint for a structured tool failure code, or ``None``."""

    if not code:
        return None
    return ERROR_HINTS.get(str(code))


#: Loose wall-clock ceiling for a single ``Tool.run`` (seconds). Deliberately far
#: above any honest call: its job is to keep one wedged tool from holding the
#: turn open forever, not to police slow-but-working operations.
DEFAULT_TOOL_DEADLINE = 300.0


#: The temporary-file prefix the daemon's file watcher already ignores
#: (`.nini-write-*.tmp`, T882). Same-directory mkstemp + fsync + os.replace means
#: a crash leaves either the old file or the new one, never half a chapter.
ATOMIC_WRITE_PREFIX = ".nini-write-"


def atomic_write_bytes(path: Path, data: bytes) -> None:
    """Replace *path* atomically with *data*, preserving an existing file's mode."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        mode: int | None = path.stat().st_mode & 0o7777
    except OSError:
        mode = None
    fd, temp_name = tempfile.mkstemp(
        dir=str(path.parent), prefix=ATOMIC_WRITE_PREFIX, suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if mode is not None:
            os.chmod(temp_name, mode)
        os.replace(temp_name, path)
    except BaseException:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise


class ToolError(Exception):
    """Structured tool failure (message + machine readable code)."""

    code = "tool_error"

    def __init__(self, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        if code is not None:
            self.code = code


@dataclass(slots=True)
class ToolResult:
    ok: bool
    output: str = ""
    error: str | None = None
    duration_ms: int = 0
    code: str | None = None
    meta: dict[str, Any] = field(default_factory=dict)
    #: Optional actionable hint for a failed call (see :data:`ERROR_HINTS`).
    #: Additive: existing fields and the v1 wire shape are unchanged.
    hint: str | None = None
    #: Images the tool returned for the model to *see*: ``[{"mime": "image/png",
    #: "data": "<base64>"}]``. Not part of ``to_dict`` (the v1 wire shape is
    #: unchanged); the agent persists them under ``uploads_dir`` and replays
    #: them as ``image_url`` parts on the tool message.
    images: list[dict[str, str]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "ok": self.ok,
            "output": self.output,
            "error": self.error,
            "duration_ms": self.duration_ms,
            "code": self.code,
        }
        if self.hint is not None:
            payload["hint"] = self.hint
        return payload


@dataclass(slots=True)
class ToolContext:
    """Everything a tool may read from the outside world."""

    workspace: Path
    bash_timeout: float = DEFAULT_BASH_TIMEOUT
    max_output: int = DEFAULT_MAX_OUTPUT
    env: dict[str, str] | None = None
    #: The session this turn belongs to. Required by `task` (a subagent needs a
    #: parent to hang off and a depth to inherit); every other tool ignores it.
    session_id: str | None = None
    #: The assistant message this tool call belongs to, and the model's own
    #: call id (``call_…``). `question` forwards both so the decision card joins
    #: the exact tool part it came from (contract §40).
    message_id: str | None = None
    tool_call_id: str | None = None
    #: The runtime's decision-card manager (contract §40). Typed as ``Any`` for
    #: the same import-graph reason as ``subagents``: ``tools/`` sits at the
    #: bottom and must not import the runtime. ``None`` means "no channel to a
    #: person" — `question` answers ``question_unavailable`` rather than hang.
    questions: Any = None
    #: T1124: who initiated this turn, read **when the tool asks** (a callable,
    #: not a snapshot: a steer that arrives mid-turn makes the visitor driving it
    #: the asker). The agent builds it from `nini_core.permission.turn_author` —
    #: the same expression its permission requests use — so `permissions.author`
    #: and `questions.author` are one fact, not two derivations.
    initiator: Any = None
    #: The `task` tool's door to the runtime (ADR-0020 "agent as tool").
    #:
    #: Typed as ``Any`` on purpose: this module is the bottom of the import
    #: graph — `nini_core.subagent` imports nothing from `tools`, so naming the
    #: protocol here would invert the dependency. A tool must still feature-detect
    #: (``ctx.subagents is None``) and answer ``subagent_unavailable`` rather than
    #: assume a runtime is attached.
    subagents: Any = None
    #: Asks the permission manager whether a path outside the workspace may be
    #: used. ``async (resolved: Path, raw: str) -> bool``. ``None`` means "no one
    #: to ask" — the strict :func:`safe_path` behaviour applies instead.
    #:
    #: Typed as ``Any`` for the same import-graph reason as ``subagents``: the
    #: agent builds this closure, and ``tools`` must not import the agent.
    request_external: Any = None
    #: Who refused an outside-workspace path during this turn, in order
    #: (``[(by, reason), ...]``). The tool only learns ``False``, so the decider
    #: is captured where the permission outcome still exists and read back when
    #: the tool part is recorded.
    external_refusals: list[tuple[str, str | None]] | None = None
    #: Directories the turn may **read** without an approval, even though they
    #: sit outside the workspace. Today that is the base directory of each skill
    #: this turn expanded.
    #:
    #: This exists because a skill's own text hands the model paths it must
    #: follow — ``dir="<base>"``, ``scripts/…``, and the ``offset=`` hint on a
    #: capped body — and every one of those used to land on the ``external_path``
    #: dialog. Outside an attended session that dialog is not an inconvenience
    #: but a wall: a subagent has no one to answer it (``UNATTENDED_REASON``), so
    #: the documented way to read the rest of a skill was exactly the case where
    #: it could not run. Read-only by construction: only call sites that pass
    #: ``for_read=True`` to :func:`resolve_path` consult this list, so the
    #: ``write``/``edit``/``bash`` paths keep asking exactly as before.
    readable_roots: tuple[Path, ...] = ()
    #: Directories the turn is **trusted** to read, write and execute in: the
    #: configured NINI_HOME data dir, every registered project root and the
    #: real directories of local skills loaded/referenced this turn. Inside a
    #: trusted root a host/subagent turn skips approval for `write`/`edit`,
    #: `bash` cwd and external path access; a guest-initiated turn is never
    #: exempt (checked lazily through :attr:`initiator`).
    trusted_roots: tuple[Path, ...] = ()
    #: Master switch for the trusted-root exemption (`NINI_PROJECT_WRITES` is
    #: not `ask`). False restores the per-call approval path everywhere.
    trusted_roots_auto: bool = True
    #: Scratch directory for temporary scripts (`<NINI_HOME>/tmp`). `bash`
    #: creates it (0700) and points TMPDIR/TMP/TEMP here unless the caller
    #: explicitly overrode them in :attr:`env`.
    scratch_dir: Path | None = None
    #: The store this turn belongs to (T807). `history_search` reads the session
    #: transcript through it — including rows the request window already
    #: dropped. Typed ``Any`` for the same import-graph reason as ``subagents``:
    #: ``tools`` sits at the bottom and must not import ``store``/``agent``.
    #: ``None`` makes the tool answer an empty array rather than crash.
    store: Any = None
    #: Write channel into the session's working-state ledger (T807):
    #: ``async (kind, text) -> bool`` returning ``True`` when the note was new.
    #: ``None`` means no ledger is attached; `note` answers
    #: ``workstate_unavailable`` instead of pretending it was stored.
    workstate_note: Any = None
    #: The turn's resolved skill catalogue (T1287): an object with
    #: ``find(name) -> Skill | None``, ``async load_body(name) -> (body, Skill)``
    #: and ``record_use(name)``. ``None`` makes the `skill` tool answer
    #: ``skill_unavailable`` instead of pretending the index exists. Typed
    #: ``Any`` for the same import-graph reason as ``subagents``: ``tools`` sits
    #: at the bottom and must not import the runtime's skill state.
    skills: Any = None
    #: Asks the permission manager whether a skill whose frontmatter says
    #: ``permission: ask`` may have its body loaded (T1287).
    #: ``async (name: str, skill: Any) -> PermissionOutcome``-like object with
    #: ``allowed`` / ``reason`` / ``by`` attributes. ``None`` means "no approval
    #: channel" — the `skill` tool denies immediately, never loads the body.
    request_skill_permission: Any = None
    #: Event publisher bound to the current session: ``async (type, data) -> None``.
    #: Used by `skill` for ``skill.body.loaded`` / ``skill.denied`` without
    #: importing the runtime's bus.
    publish_event: Any = None

    def __post_init__(self) -> None:
        self.workspace = Path(self.workspace).resolve()
        self.readable_roots = tuple(
            Path(root).expanduser().resolve() for root in self.readable_roots
        )
        self.trusted_roots = tuple(
            Path(root).expanduser().resolve() for root in self.trusted_roots
        )
        if self.scratch_dir is not None:
            self.scratch_dir = Path(self.scratch_dir).expanduser().resolve()


def _outside(root: Path, path: Path) -> bool:
    """True when *path* is neither *root* nor beneath it."""

    return path != root and not path.is_relative_to(root)


def safe_path(root: Path | str, path: str | None, *, must_exist: bool = False) -> Path:
    """Resolve ``path`` inside ``root`` or raise ``ToolError(code='path_escape')``.

    This is the *strict* check: it refuses anything outside the root. Tools that
    can ask a human should use :func:`resolve_path` instead — the workspace is a
    declaration of where work defaults to, not a cage.
    """
    workspace = Path(root).resolve()
    raw = str(path).strip() if path not in (None, "") else "."
    candidate = Path(raw).expanduser()
    if not candidate.is_absolute():
        candidate = workspace / candidate
    resolved = candidate.resolve()
    if _outside(workspace, resolved):
        raise ToolError(
            f"path escapes workspace: {raw} (workspace={workspace})", code="path_escape"
        )
    if must_exist and not resolved.exists():
        raise ToolError(f"path does not exist: {raw}", code="not_found")
    return resolved


def initiator_is_guest(ctx: ToolContext) -> bool:
    """Whether the current turn is driven by a paired visitor (guest)."""

    initiator = ctx.initiator
    try:
        author = initiator() if callable(initiator) else initiator
    except Exception:  # noqa: BLE001 - attribution must never break a tool
        return False
    if isinstance(author, Mapping):
        return str(author.get("kind") or "").strip().lower() == "guest"
    return False


def within_trusted_roots(ctx: ToolContext, resolved: Path) -> bool:
    """True when *resolved* is inside a trusted root for a non-guest turn.

    Guest turns never inherit the exemption, even if the paths were written
    into the context: the visitor must still go through the approval gate.
    """

    if not ctx.trusted_roots_auto or initiator_is_guest(ctx):
        return False
    return any(not _outside(root, resolved) for root in ctx.trusted_roots)


def _within_readable_roots(ctx: ToolContext, resolved: Path) -> bool:
    """True when *resolved* is inside a directory this turn may read freely.

    Both sides are already resolved by the time this runs — *resolved* by the
    caller, the roots by :meth:`ToolContext.__post_init__`. That matters more
    than it looks: the comparison is lexical, so a root left in its ``/var``
    spelling while the candidate arrived as ``/private/var`` would make the
    exemption silently never match. It would fail closed into the exact wall the
    list exists to remove, and the only symptom would be the approval prompt
    coming back.
    """

    return any(not _outside(root, resolved) for root in ctx.readable_roots)


async def resolve_path(
    ctx: ToolContext,
    path: str | None,
    *,
    must_exist: bool = False,
    for_read: bool = False,
) -> Path:
    """Resolve ``path``, asking for approval before leaving the workspace.

    The workspace states where work happens *by default*. A path that lands
    outside it is not an error: it raises one ``external_path`` approval and is
    refused only when that approval is refused. Keeping the boundary declarative
    is what makes it honest — a hard wall here does not stop a ``bash`` command
    from ``cd``-ing anywhere, it only pushes the model into doing exactly that.

    ``for_read=True`` is what lets a path inside
    :attr:`ToolContext.readable_roots` skip the question: those roots are the
    base directories of the skills this turn expanded, so *reading* them is the
    turn following its own instructions rather than a new request. The flag is
    opt-in per call site and never inferred from the directory, because the same
    helper serves ``write``/``edit``/``bash`` — and "the model can read its own
    skill" must not quietly become "the model can edit its own skill".
    ``must_exist`` still applies either way: the exemption is about *where*, not
    *what*.
    """
    workspace = Path(ctx.workspace).resolve()
    raw = str(path).strip() if path not in (None, "") else "."
    candidate = Path(raw).expanduser()
    if not candidate.is_absolute():
        candidate = workspace / candidate
    resolved = candidate.resolve()
    exempt = for_read and _within_readable_roots(ctx, resolved)
    if not exempt and within_trusted_roots(ctx, resolved):
        exempt = True
    if not exempt and _outside(workspace, resolved):
        if ctx.request_external is None:
            raise ToolError(
                f"path escapes workspace: {raw} (workspace={workspace})", code="path_escape"
            )
        if not await ctx.request_external(resolved, raw):
            raise ToolError(
                f"access outside the workspace was not approved: {resolved}",
                code=EXTERNAL_PATH_DENIED,
            )
    if must_exist and not resolved.exists():
        raise ToolError(f"path does not exist: {raw}", code="not_found")
    return resolved


def relative(root: Path | str, path: Path) -> str:
    try:
        return str(path.resolve().relative_to(Path(root).resolve()))
    except ValueError:
        return str(path)


def truncate(text: str, limit: int) -> tuple[str, int]:
    """Cut ``text`` to ``limit`` bytes (utf-8 safe). Returns (text, dropped_bytes)."""
    if limit <= 0:
        return text, 0
    encoded = text.encode("utf-8")
    if len(encoded) <= limit:
        return text, 0
    kept = encoded[:limit].decode("utf-8", "ignore")
    return kept, len(encoded) - len(kept.encode("utf-8"))


def require_str(args: dict[str, Any], key: str, *, allow_empty: bool = False) -> str:
    value = args.get(key)
    if value is None:
        raise ToolError(f"missing required argument: {key}", code="bad_arguments")
    if not isinstance(value, str):
        raise ToolError(f"argument {key} must be a string", code="bad_arguments")
    if not allow_empty and not value:
        raise ToolError(f"argument {key} must not be empty", code="bad_arguments")
    return value


class Tool(ABC):
    name: str = ""
    description: str = ""
    schema: dict[str, Any] = {"type": "object", "properties": {}}
    #: Wall-clock ceiling for one :meth:`run`, in seconds; ``None`` disables it.
    #: The tools that own their own timer opt out: ``bash`` hands ``timeout_s``
    #: to the child process, ``task`` waits on a whole child turn, and an MCP
    #: tool waits on a remote session's own deadline. Everything else answers
    #: ``{ok: False, code: "timeout"}`` rather than holding the turn hostage.
    #:
    #: Note this is a *turn* guard, not a thread killer: a tool that has already
    #: handed work to ``asyncio.to_thread`` cannot be un-run, so the worker
    #: finishes in the background while the loop goes free.
    deadline_s: float | None = DEFAULT_TOOL_DEADLINE

    def spec(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.schema,
            },
        }

    def approval_label(self, args: dict[str, Any] | None = None) -> str | None:
        """Optional human label for the permission dialog (``None`` = default)."""
        return None

    async def run(self, args: dict[str, Any] | None, ctx: ToolContext) -> ToolResult:
        started = time.perf_counter()
        try:
            result = await self._run_within_deadline(dict(args or {}), ctx)
            if not isinstance(result, ToolResult):  # pragma: no cover - defensive
                result = ToolResult(ok=True, output=str(result))
        except ToolError as exc:
            result = ToolResult(
                ok=False, error=exc.message, code=exc.code, hint=error_hint(exc.code)
            )
        except Exception as exc:  # noqa: BLE001 - tools must never crash a turn
            result = ToolResult(
                ok=False,
                error=f"{type(exc).__name__}: {exc}",
                code="internal_error",
                hint=error_hint("internal_error"),
            )
        if not result.ok and result.hint is None:
            result.hint = error_hint(result.code)
        result.duration_ms = int((time.perf_counter() - started) * 1000)
        return result

    async def _run_within_deadline(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        """Await ``_run`` under :attr:`deadline_s`, if the tool has one.

        ``timer.expired()`` is what keeps this honest: a ``TimeoutError`` raised
        *by the tool itself* (``bash`` does, on its own shorter timeout) must
        pass through as itself, not get relabelled as this guard firing.
        """

        deadline = self.deadline_s
        if deadline is None:
            return await self._run(args, ctx)
        timer = asyncio.timeout(deadline)
        try:
            async with timer:
                return await self._run(args, ctx)
        except TimeoutError:
            if not timer.expired():  # pragma: no cover - a tool's own TimeoutError
                raise
            return ToolResult(
                ok=False,
                error=f"tool {self.name or type(self).__name__} timed out after {deadline:g}s",
                code="timeout",
                meta={"timed_out": True, "deadline_s": deadline},
            )

    @abstractmethod
    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult: ...


class ToolRegistry:
    """Name -> tool lookup plus OpenAI ``tools`` schema generation."""

    def __init__(self, tools: list[Tool] | None = None) -> None:
        self._tools: dict[str, Tool] = {tool.name: tool for tool in tools or ()}

    def register(self, tool: Tool) -> None:
        self._tools[tool.name] = tool

    def unregister(self, name: str) -> Tool | None:
        """Remove a tool (used when an MCP connector stops or is reconfigured)."""
        return self._tools.pop(name, None)

    def get(self, name: str) -> Tool | None:
        return self._tools.get(name)

    def __contains__(self, name: object) -> bool:
        return name in self._tools

    @property
    def names(self) -> list[str]:
        return sorted(self._tools)

    def specs(self) -> list[dict[str, Any]]:
        return [self._tools[name].spec() for name in self.names]

    async def execute(self, name: str, args: dict[str, Any] | None, ctx: ToolContext) -> ToolResult:
        tool = self._tools.get(name)
        if tool is None:
            return ToolResult(
                ok=False,
                error=f"unknown tool: {name}",
                code="unknown_tool",
                meta={"tool": name},
                hint=error_hint("unknown_tool"),
            )
        return await tool.run(args or {}, ctx)
