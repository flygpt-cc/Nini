"""Working-state ledger: what the model has *already* learned this session.

Why this exists
---------------
The provider transcript is a lossy sliding window: over budget, the oldest
request units are silently dropped (:mod:`nini_core.context`), and a manual
``/compact`` replaces them with a model-written summary that routinely loses
exact paths, sizes and the dead ends already ruled out. The next steps of the
same task then re-read whole files or re-run a command that already failed.

This module keeps a small, **runtime-observed** ledger next to the transcript:

* ``files`` — path, which ops touched it (read/edit/write), line/byte counts
  and a short content hash. Never the content itself: this is an index, not a
  copy.
* ``commands`` — argv (clipped), exit code, first stderr/output line. A
  consecutive identical ``(argv, exit_code)`` collapses into a hit counter.
* ``dead_ends`` — ``what`` failed and ``why`` (model-written via ``note``).
* ``facts`` — decided facts (model-written via ``note``), de-duplicated by text
  with a hit counter.
* ``next`` — the concrete next steps (model-written via ``note``).

The ledger is rendered into the system prompt **after** the compaction summary
(see ``Agent._effective_system``) under :data:`WORKSTATE_HEADER`, followed by
:data:`WORKSTATE_PREAMBLE` and a per-note timestamp: the ledger is append-only,
so after the user switches goals the old ``next`` lines are still present and
without a stamp they read exactly like the current plan. It is empty for a
fresh session, so the block is simply absent then.

Injection timing (deliberate)
-----------------------------
The rendered block comes from a **per-turn snapshot**, not from the live
ledger: observations and ``note`` writes are persisted immediately, but the
system prompt is frozen at the turn boundary and refreshed at the start of the
next turn. The trade-off is explicit and intentional:

* **why** — a system prompt that changed on every tool step would break the
  provider prefix cache for the whole history on every step and would also
  defeat ADR-0010's "one turn has a byte-identical system prompt" invariant
  (``tests/test_turn_prefix_cache.py`` and ``tests/test_tail_system_directive.py``
  pin it). Keeping the prompt fixed for a turn is worth far more than showing a
  note one step earlier.
* **cost** — a note written during turn *N* is **not visible to the model in
  turn N** (including a replay of that turn); it becomes visible in turn *N+1*,
  after a compaction, or after a restart. This is not a bug: do not "fix" it by
  reading the live ledger from ``_effective_system`` without reworking the
  prefix-cache contract as a whole.

Injection budget
----------------
The rendered block is capped at :data:`WORKSTATE_MAX_CHARS` (4 000 characters,
``NINI_WORKSTATE_MAX_CHARS``). When it does not fit, eviction follows one fixed
order so the loss is predictable:

1. the oldest command's ``stderr_head``;
2. the oldest file entry;
3. the oldest dead end;
4. as a last resort the *text* of facts / next is compressed to 200, 120, 80,
   40 and finally 20 characters each.

``facts`` and ``next`` are never dropped by the *render* budget: they are the
conclusions the model cannot cheaply rediscover, so only their prose is
shortened. Storage has its own caps (:data:`FACTS_STORAGE_LIMIT` /
:data:`NEXT_STORAGE_LIMIT`), applied by ``(hits, at)`` so the most repeated and
most recent notes win.
"""

from __future__ import annotations

import logging
from typing import Any

log = logging.getLogger("nini_core.workstate")

#: Hard ceiling of the rendered block (characters).
WORKSTATE_MAX_CHARS = 4_000
ENV_WORKSTATE_MAX_CHARS = "NINI_WORKSTATE_MAX_CHARS"

#: One stored entry may not exceed this (a runaway ``note`` must not bloat a row).
ENTRY_MAX_CHARS = 500
#: ``note`` text is shortened to this before it reaches the ledger.
NOTE_MAX_CHARS = 300
#: How many of each section the *injection* shows. The ledger itself keeps more
#: (see :data:`STORAGE_LIMIT`) so a later read/search is not the render limit.
FILES_RENDER_LIMIT = 10
COMMANDS_RENDER_LIMIT = 5

#: Storage cap for append-only sections. Beyond it the oldest entry is dropped:
#: bounded disk, bounded rewrite cost. Facts/next have their own, higher-value
#: caps below (they are the never-evicted conclusions; the render budget
#: shortens them instead of dropping them).
STORAGE_LIMIT = 200
#: `facts` / `next` storage caps. When exceeded, the entries with the lowest
#: ``(hits, at)`` are dropped first, so a fact that keeps coming back and a
#: recent next-step survive. The renderer still caps the block at 4 000 chars.
FACTS_STORAGE_LIMIT = 200
NEXT_STORAGE_LIMIT = 50

SECTIONS = ("files", "commands", "dead_ends", "facts", "next")
NOTE_KINDS = ("facts", "dead_ends", "next")

WORKSTATE_HEADER = "## 工作台状态"

#: Rendered directly under the header. The ledger is append-only history, so
#: after a goal switch the old "下一步" lines are still there — without this
#: line the model reads them as the *current* plan. The rule is one-way: the
#: block may inform, it may never overrule a newer user message.
WORKSTATE_PREAMBLE = (
    "（以下是本会话累积的历史记录，每行末尾是它最近一次被记录的时间；"
    "与本轮用户消息冲突时，以本轮用户消息为准，时间越新越可信。）"
)

#: One eviction order for every *rendered context* budget, shared by the ledger
#: renderer here and the compaction-input renderer in :mod:`nini_core.agent`.
#: Lower rank = dropped first; inside one rank the oldest line goes first.
#: Raw tool output is the cheapest thing to lose, then long assistant prose;
#: a user's own words go last. ``facts`` / ``dead_ends`` are deliberately not in
#: this table: they are conclusions, never dropped by a character cap.
EVICTION_RANKS: dict[str, int] = {
    "tool_result": 0,
    "assistant_text": 1,
    "tool_call": 2,
    "user_text": 3,
}


def eviction_rank(kind: str) -> int:
    """Rank of one rendered line class (unknown classes go last)."""
    return EVICTION_RANKS.get(kind, max(EVICTION_RANKS.values(), default=0))


#: Degradation ladder before anything is dropped (opencode's transcript tiers,
#: CLIP=2000): a single huge tool output is first cut to this many characters,
#: then long assistant / tool-call lines, then user lines; only when the
#: clipped transcript still overflows does :func:`drop_to_limit` evict whole
#: entries by :data:`EVICTION_RANKS`.
COMPACT_CLIP_CHARS = 2000
CLIP_MARKER = " …[clipped {count} chars]"


def _clip_line(text: str, clip: int) -> str:
    """``text`` cut to ``clip`` chars plus a marker naming what was cut."""

    if clip <= 0:
        return text
    if len(text) <= clip:
        return text
    return text[:clip] + CLIP_MARKER.format(count=len(text) - clip)


def _clip_rank(kept: list[tuple[str, str]], rank: int, clip: int) -> None:
    for index, (kind, text) in enumerate(kept):
        if eviction_rank(kind) == rank and len(text) > clip:
            kept[index] = (kind, _clip_line(text, clip))


def drop_to_limit(
    entries: list[tuple[str, str]], limit: int, *, clip: int = COMPACT_CLIP_CHARS
) -> tuple[list[str], int]:
    """Fit ``(kind, line)`` entries into ``limit`` chars, degrading by tier.

    Tiers, in order (opencode's transcript tiers with ``CLIP = 2000``):

    1. the transcript already fits — nothing changes;
    2. clip the raw tool output (rank 0) to ``clip`` chars;
    3. clip the assistant text (rank 1) and tool-call lines (rank 2);
    4. clip the user's own text (rank 3);
    5. still over budget → drop whole entries, in :data:`EVICTION_RANKS` order
       (tool output first, user text last) and, inside one rank, oldest first.

    Returns ``(kept_lines, dropped_count)`` preserving the original order;
    ``dropped_count`` counts whole entries only (a clipped line is not a drop).
    ``limit <= 0`` drops everything, which is the degenerate "no room" case
    (facts/dead ends are not passed here and are therefore never lost).
    """
    kept = list(entries)
    total = sum(len(text) for _, text in kept) + max(len(kept) - 1, 0)
    if total > limit:
        for rank in sorted(set(EVICTION_RANKS.values())):
            _clip_rank(kept, rank, clip)
            total = sum(len(text) for _, text in kept) + max(len(kept) - 1, 0)
            if total <= limit:
                break
    dropped = 0
    while kept and total > limit:
        index = min(range(len(kept)), key=lambda i: (eviction_rank(kept[i][0]), i))
        total -= len(kept[index][1]) + (1 if len(kept) > 1 else 0)
        kept.pop(index)
        dropped += 1
    return [text for _, text in kept], dropped


def empty_workstate() -> dict[str, list[dict[str, Any]]]:
    """A fresh ledger: five empty arrays, keyed exactly like the stored JSON."""
    return {name: [] for name in SECTIONS}


def normalize_workstate(raw: Any) -> dict[str, list[dict[str, Any]]]:
    """Coerce anything read from storage into the ledger shape.

    A missing row, a hand-edited blob or a pre-T807 row must never break a
    turn: unrecognised keys are dropped, non-list sections become empty, and
    non-dict entries are skipped.
    """
    state = empty_workstate()
    if not isinstance(raw, dict):
        return state
    for name in SECTIONS:
        entries = raw.get(name)
        if isinstance(entries, list):
            state[name] = [dict(entry) for entry in entries if isinstance(entry, dict)]
    return state


def _clip(value: Any, limit: int) -> str:
    text = str(value or "").strip()
    if limit <= 0 or len(text) <= limit:
        return text
    return text[: max(limit - 3, 0)] + "..."


def _bounded(entries: list[dict[str, Any]]) -> None:
    """Drop the oldest entries of a storage-capped section, in place."""
    if len(entries) > STORAGE_LIMIT:
        del entries[: len(entries) - STORAGE_LIMIT]


def _prune_notes(entries: list[dict[str, Any]], limit: int) -> None:
    """Keep the ``limit`` most valuable notes: highest ``(hits, at)`` first.

    A fact that keeps recurring (high hits) and a recent next-step are the ones
    worth keeping; "oldest" is the tie-breaker, not the primary key. After the
    cut the kept entries return to chronological order so the rendered block
    still reads oldest → newest.
    """
    if len(entries) <= limit:
        return
    ranked = sorted(
        enumerate(entries),
        key=lambda item: (int(item[1].get("hits") or 1), str(item[1].get("at") or ""), item[0]),
        reverse=True,
    )
    kept = [entry for _, entry in ranked[:limit]]
    kept.sort(key=lambda entry: str(entry.get("at") or ""))
    entries[:] = kept


def _find_path(entries: list[dict[str, Any]], path: str) -> dict[str, Any] | None:
    for entry in entries:
        if entry.get("path") == path:
            return entry
    return None


def _add_op(entry: dict[str, Any], op: str) -> None:
    ops = entry.get("ops")
    if not isinstance(ops, list):
        ops = []
    if op not in ops:
        ops.append(op)
    entry["ops"] = ops


def observe_read(
    state: dict[str, list[dict[str, Any]]],
    *,
    path: str,
    at: str,
    lines: int | None = None,
    bytes: int | None = None,
    sha256_16: str | None = None,
) -> None:
    """Record a ``read``. A repeated path updates ``at``/size, never duplicates."""
    if not path:
        return
    entry = _find_path(state["files"], path)
    if entry is None:
        entry = {"path": path, "ops": []}
        state["files"].append(entry)
    _add_op(entry, "read")
    entry["at"] = at
    if lines is not None:
        entry["lines"] = int(lines)
    if bytes is not None:
        entry["bytes"] = int(bytes)
    if sha256_16:
        entry["sha256_16"] = str(sha256_16)[:16]
    _bounded(state["files"])


def observe_change(
    state: dict[str, list[dict[str, Any]]],
    *,
    path: str,
    op: str,
    at: str,
    change: str | None = None,
    lines: int | None = None,
    bytes: int | None = None,
) -> None:
    """Record an ``edit``/``write``. Same path merges into one entry."""
    if not path:
        return
    entry = _find_path(state["files"], path)
    if entry is None:
        entry = {"path": path, "ops": []}
        state["files"].append(entry)
    _add_op(entry, op)
    entry["at"] = at
    if change:
        entry["change"] = _clip(change, ENTRY_MAX_CHARS)
    if lines is not None:
        entry["lines"] = int(lines)
    if bytes is not None:
        entry["bytes"] = int(bytes)
    _bounded(state["files"])


def observe_bash(
    state: dict[str, list[dict[str, Any]]],
    *,
    argv: str,
    exit_code: int,
    at: str,
    stderr_head: str | None = None,
) -> None:
    """Record a ``bash`` call; a consecutive identical result only bumps hits."""
    argv = _clip(argv, 200)
    if not argv:
        return
    commands = state["commands"]
    last = commands[-1] if commands else None
    if (
        last is not None
        and last.get("argv") == argv
        and int(last.get("exit_code", 0)) == int(exit_code)
    ):
        last["hits"] = int(last.get("hits") or 1) + 1
        last["at"] = at
        if stderr_head:
            last["stderr_head"] = _clip(stderr_head, 300)
        return
    commands.append(
        {
            "argv": argv,
            "exit_code": int(exit_code),
            "stderr_head": _clip(stderr_head, 300) if stderr_head else None,
            "at": at,
            "hits": 1,
        }
    )
    _bounded(commands)


def add_note(
    state: dict[str, list[dict[str, Any]]],
    kind: str,
    text: str,
    *,
    at: str,
) -> bool:
    """Append a model-written note; return ``True`` if it was new.

    The three note kinds map onto the ledger's model:

    * ``facts`` → ``{text, at, hits}`` — de-duplicated, hits increments;
    * ``dead_ends`` → ``{what, why, at, hits}`` — ``what`` is the note text;
    * ``next`` → ``{text, at, hits}``.

    Repeated text never appends a second line; ``facts`` and its siblings carry
    an ``hits`` counter so "this keeps coming up" survives without growth.
    """
    if kind not in NOTE_KINDS:
        raise ValueError(f"unknown note kind: {kind!r}")
    text = _clip(text, NOTE_MAX_CHARS)
    if not text:
        return False
    entries = state[kind]
    key = "what" if kind == "dead_ends" else "text"
    for entry in entries:
        if str(entry.get(key) or "") == text:
            entry["hits"] = int(entry.get("hits") or 1) + 1
            return False
    entry: dict[str, Any] = {"at": at, "hits": 1}
    entry[key] = text
    if kind == "dead_ends":
        entry["why"] = ""
    entries.append(entry)
    if kind == "facts":
        _prune_notes(entries, FACTS_STORAGE_LIMIT)
    elif kind == "next":
        _prune_notes(entries, NEXT_STORAGE_LIMIT)
    return True


def resolve_max_chars(env: dict[str, str] | None = None) -> int:
    """``NINI_WORKSTATE_MAX_CHARS`` if it is a positive int, else the default."""
    source = env if env is not None else _environ()
    raw = str(source.get(ENV_WORKSTATE_MAX_CHARS) or "").strip()
    if not raw:
        return WORKSTATE_MAX_CHARS
    try:
        value = int(raw)
    except (TypeError, ValueError):
        log.warning(
            "invalid %s value %r; falling back to %d",
            ENV_WORKSTATE_MAX_CHARS,
            raw,
            WORKSTATE_MAX_CHARS,
        )
        return WORKSTATE_MAX_CHARS
    if value <= 0:
        log.warning(
            "%s must be > 0, got %r; falling back to %d",
            ENV_WORKSTATE_MAX_CHARS,
            raw,
            WORKSTATE_MAX_CHARS,
        )
        return WORKSTATE_MAX_CHARS
    return value


def _environ() -> dict[str, str]:
    import os

    return dict(os.environ)


def _human_bytes(value: Any) -> str | None:
    try:
        size = int(value)
    except (TypeError, ValueError):
        return None
    if size < 1024:
        return f"{size}B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f}KB"
    return f"{size / (1024 * 1024):.1f}MB"


def _file_line(entry: dict[str, Any]) -> str:
    ops = "/".join(str(op) for op in entry.get("ops") or []) or "?"
    details: list[str] = []
    change = str(entry.get("change") or "").strip()
    if change:
        details.append(change)
    lines = entry.get("lines")
    if isinstance(lines, int):
        details.append(f"{lines}行")
    size = _human_bytes(entry.get("bytes"))
    if size:
        details.append(size)
    digest = str(entry.get("sha256_16") or "").strip()
    if digest:
        details.append(f"sha {digest[:16]}")
    suffix = f"（{'，'.join(details)}）" if details else ""
    return f"- {entry.get('path')}（{ops}）{suffix}"


def _command_line(entry: dict[str, Any]) -> str:
    line = f"- {entry.get('argv')} → exit {entry.get('exit_code')}"
    hits = int(entry.get("hits") or 1)
    if hits > 1:
        line += f"（×{hits}）"
    head = str(entry.get("stderr_head") or "").strip()
    if head:
        line += f"：{head}"
    return line


def _note_stamp(entry: dict[str, Any]) -> str:
    """``at`` cut to second precision: sub-seconds only bloat the block."""
    return str(entry.get("at") or "").strip()[:19]


def _note_line(entry: dict[str, Any], key: str) -> str:
    line = f"- {entry.get(key) or ''}"
    why = str(entry.get("why") or "").strip() if key == "what" else ""
    if why:
        line += f"（{why}）"
    hits = int(entry.get("hits") or 1)
    if hits > 1:
        line += f"（×{hits}）"
    # The stamp is what lets the model tell a stale next-step from a fresh one
    # after the user switched goals; without it every line looks equally current.
    stamp = _note_stamp(entry)
    if stamp:
        line += f"（{stamp}）"
    return line


def _render(
    nexts: list[dict[str, Any]],
    facts: list[dict[str, Any]],
    dead_ends: list[dict[str, Any]],
    files: list[dict[str, Any]],
    commands: list[dict[str, Any]],
) -> str:
    lines = [WORKSTATE_HEADER, WORKSTATE_PREAMBLE]
    if nexts:
        lines.append("下一步：")
        lines.extend(_note_line(entry, "text") for entry in nexts)
    if facts:
        lines.append("已确认事实：")
        lines.extend(_note_line(entry, "text") for entry in facts)
    if dead_ends:
        lines.append("死路（已试过，别再重试）：")
        lines.extend(_note_line(entry, "what") for entry in dead_ends)
    if files:
        lines.append("最近读写文件：")
        lines.extend(_file_line(entry) for entry in files)
    if commands:
        lines.append("最近命令：")
        lines.extend(_command_line(entry) for entry in commands)
    return "\n".join(lines)


def render_workstate(
    raw: Any,
    *,
    max_chars: int | None = None,
    env: dict[str, str] | None = None,
) -> str:
    """Render the injection block, or ``""`` when the ledger is empty.

    The eviction order is fixed (see the module docstring). The result is
    **never longer** than ``max_chars``: facts/next text is compressed first,
    and the final fallback hard-cuts with a marker. Nothing here mutates the
    stored ledger — every stage works on copies.
    """
    state = normalize_workstate(raw)
    if not any(state[name] for name in SECTIONS):
        return ""

    limit = max_chars if max_chars is not None else resolve_max_chars(env)
    files = [dict(entry) for entry in state["files"][-FILES_RENDER_LIMIT:]]
    commands = [dict(entry) for entry in state["commands"][-COMMANDS_RENDER_LIMIT:]]
    dead_ends = [dict(entry) for entry in state["dead_ends"]]
    facts = [dict(entry) for entry in state["facts"]]
    nexts = [dict(entry) for entry in state["next"]]

    text = _render(nexts, facts, dead_ends, files, commands)

    # 1. Strip the oldest command's stderr first: the argv + exit code are the
    #    durable part ("it failed"), the error line is the cheap-to-lose one.
    while len(text) > limit:
        oldest = next((entry for entry in commands if entry.get("stderr_head")), None)
        if oldest is None:
            break
        oldest["stderr_head"] = None
        text = _render(nexts, facts, dead_ends, files, commands)

    # 2. Then the oldest file entry, then 3. the oldest dead end.
    while len(text) > limit and files:
        files.pop(0)
        text = _render(nexts, facts, dead_ends, files, commands)
    while len(text) > limit and dead_ends:
        dead_ends.pop(0)
        text = _render(nexts, facts, dead_ends, files, commands)

    # 4. Facts / next are never dropped; their prose is shortened instead.
    if len(text) > limit:
        for width in (200, 120, 80, 40, 20):
            for entry in facts:
                entry["text"] = _clip(entry.get("text"), width)
            for entry in nexts:
                entry["text"] = _clip(entry.get("text"), width)
            text = _render(nexts, facts, dead_ends, files, commands)
            if len(text) <= limit:
                break

    if len(text) > limit:
        marker = "\n…[已截断]"
        text = text[: max(limit - len(marker), 0)] + marker if limit > len(marker) else text[:limit]
    return text


__all__ = [
    "COMMANDS_RENDER_LIMIT",
    "ENTRY_MAX_CHARS",
    "ENV_WORKSTATE_MAX_CHARS",
    "CLIP_MARKER",
    "COMPACT_CLIP_CHARS",
    "EVICTION_RANKS",
    "FACTS_STORAGE_LIMIT",
    "FILES_RENDER_LIMIT",
    "NOTE_KINDS",
    "NOTE_MAX_CHARS",
    "NEXT_STORAGE_LIMIT",
    "SECTIONS",
    "STORAGE_LIMIT",
    "WORKSTATE_HEADER",
    "WORKSTATE_PREAMBLE",
    "WORKSTATE_MAX_CHARS",
    "add_note",
    "drop_to_limit",
    "empty_workstate",
    "eviction_rank",
    "normalize_workstate",
    "observe_bash",
    "observe_change",
    "observe_read",
    "render_workstate",
    "resolve_max_chars",
]
