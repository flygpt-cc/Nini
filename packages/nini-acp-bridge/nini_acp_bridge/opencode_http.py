"""Nini adapter over opencode's own HTTP/SSE API (user decision 2026-12-09).

The ACP bridge spawns `opencode acp`, whose private `serve --stdio` sub-process
has its **own** event bus: a turn driven from opencode's TUI never reaches Nini
and vice versa. This adapter instead talks to the singleton
`opencode serve --service` that the TUI/desktop use, so both sides share one
session store and one `GET /api/event` feed:

    Nini ──POST /api/session/:id/prompt──▶ opencode service ◀── TUI
         ◀──────── /api/event (SSE) ───────┘

The `AdapterServer` base owns JSON-RPC framing, the event seq and the abstract
store contract; this class implements those hooks plus the SSE mapping.

Discovery: `$XDG_STATE_HOME/opencode/service.json` (`{url, pid, password}`).
Auth: HTTP Basic `opencode:<password>`.
"""

from __future__ import annotations

import argparse
import asyncio
import bisect
import contextlib
import json
import logging
import math
import sqlite3
import time
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
from nini_adapter.server import AdapterServer
from nini_protocol import (
    QUESTION_MAX_DESCRIPTION,
    QUESTION_MAX_HEADER,
    QUESTION_MAX_LABEL,
    QUESTION_MAX_OPTIONS,
    QUESTION_MAX_QUESTION,
    QUESTION_MAX_QUESTIONS,
    Message,
    Part,
    QuestionOption,
    QuestionPrompt,
    QuestionRequest,
    Session,
    SessionStatus,
    trust_env_for_url,
    utcnow,
)

from . import mapping
from .live import (
    EventStream,
    Service,
    basic_auth,
    db_path,
    discover,
    latest_user_message,
    sessions_with_messages,
)

log = logging.getLogger("nini_opencode_http")

CAPABILITIES: dict[str, Any] = {
    "tools": True,
    "pty": False,
    "resume": False,
    "sessions.list": True,
    "sessions.create": True,
    "sessions.delete": True,
    "sessions.rename": True,
    # R2: opencode's `POST /api/session/{id}/move` moves the session directory;
    # `capabilities_for_wire` also derives the bit from the overridden hook.
    "sessions.cwd": True,
    "permissions": True,
    # T1361: opencode 2.4.5's `question` tool is implemented via forms; this
    # adapter maps `form.created` → `question.requested` and answers through
    # `questions.resolve`. `capabilities_for_wire` also derives the bit from
    # the two overridden hooks.
    "questions": True,
    # §36: opencode accepts a prompt while a turn is running (it queues it), so
    # this adapter takes the standard's `delivery`/`queue` values verbatim and
    # says so in the handshake — the daemon never has to guess for it.
    "prompt.delivery": True,
    "prompt.queue": True,
    # T1381 / §29: this adapter publishes `turn.started` (prompt / external
    # execution start) and `turn.finished` (execution settled / idle) itself.
    # Without the bit the daemon treated opencode turns as event-less and the
    # client's turn state relied on per-step `message.completed` frames.
    "turn.events": True,
}

REQUEST_TIMEOUT = 30.0
#: T1361: bounded maps for pending decision-card forms / settled echo sets.
QUESTION_INDEX_CAPACITY = 256
QUESTION_MESSAGE_CAPACITY = 512


def _ms(value: Any) -> datetime:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return utcnow()
    try:
        return datetime.fromtimestamp(float(value) / 1000.0, UTC)
    except (OverflowError, OSError, ValueError):
        return utcnow()


def _iso_z(moment: datetime) -> str:
    """A UTC instant rendered the way the wire expects (``…Z``, ms precision)."""
    return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _number(value: Any) -> float | None:
    """A finite int/float, or ``None`` (bools are not numbers here)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) else None


def _json_object(raw: Any) -> dict[str, Any]:
    """Parse one sqlite JSON column; corrupt/None data reads as ``{}``."""
    if not isinstance(raw, (str, bytes)):
        return {}
    try:
        loaded = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return dict(loaded) if isinstance(loaded, Mapping) else {}


def _readonly_db(target: Path) -> sqlite3.Connection | None:
    """Read-only sqlite handle for opencode's mirror; ``None`` when unreadable."""
    try:
        return sqlite3.connect(f"file:{target}?mode=ro", uri=True, timeout=1.0)
    except sqlite3.Error as exc:
        log.debug("opencode sqlite unavailable at %s: %s", target, exc)
        return None


def _token_count(value: Any) -> int:
    number = _number(value)
    return max(0, int(number)) if number is not None else 0


def _console_usage(data: Mapping[str, Any]) -> dict[str, int]:
    """opencode ``tokens`` → Nini's `/consolelog` usage dict.

    Nini's ``usage.input`` is the provider's **total** input (cache included),
    and ``cache_hit_rate = cached / input``. opencode splits the prompt into
    ``tokens.input`` (non-cached) plus ``tokens.cache.read`` / ``write``, so the
    console total is their sum; ``cached`` is the read half only (what the
    provider served from cache).
    """
    tokens = data.get("tokens") if isinstance(data.get("tokens"), Mapping) else {}
    cache = tokens.get("cache") if isinstance(tokens.get("cache"), Mapping) else {}
    non_cached = _token_count(tokens.get("input"))
    cache_read = _token_count(cache.get("read"))
    cache_write = _token_count(cache.get("write"))
    return {
        "input": non_cached + cache_read + cache_write,
        "output": _token_count(tokens.get("output")),
        "cached": cache_read,
        "reasoning": _token_count(tokens.get("reasoning")),
    }


def _content_counts(data: Mapping[str, Any]) -> tuple[int, int]:
    """Text chars and tool calls from an inline ``content`` list (pre-parts DBs)."""
    text_chars = 0
    tool_calls = 0
    content = data.get("content")
    if not isinstance(content, list):
        return 0, 0
    for part in content:
        if not isinstance(part, Mapping):
            continue
        if part.get("type") == "text":
            text = part.get("text")
            if isinstance(text, str):
                text_chars += len(text)
        elif part.get("type") == "tool":
            tool_calls += 1
    return text_chars, tool_calls


def _part_counts(
    connection: sqlite3.Connection, session_id: str, message_ids: list[str]
) -> dict[str, tuple[int, int, bool]]:
    """``message_id → (text_chars, tool_calls, has_rows)`` from `session_part`."""
    mutable: dict[str, list[Any]] = {mid: [0, 0, False] for mid in message_ids}
    if not message_ids:
        return {}
    placeholders = ",".join("?" for _ in message_ids)
    rows = connection.execute(
        "select message_id, type, data from session_part"
        f" where session_id = ? and message_id in ({placeholders})",
        [session_id, *message_ids],
    ).fetchall()
    for message_id, part_type, raw in rows:
        entry = mutable.get(str(message_id))
        if entry is None:
            continue
        entry[2] = True
        if part_type == "text":
            text = _json_object(raw).get("text")
            if isinstance(text, str):
                entry[0] += len(text)
        elif part_type == "tool":
            entry[1] += 1
    return {mid: (entry[0], entry[1], entry[2]) for mid, entry in mutable.items()}


def console_log_page_from_db(
    session_id: str,
    *,
    limit: int = 50,
    before: str | None = None,
    path: Path | None = None,
) -> dict[str, Any]:
    """One page of opencode's model-call history, newest first (T1375).

    Reads the same sqlite mirror the adapter already uses for history
    (``session_message`` + ``session_part``), read-only. Every assistant row
    with a ``time.completed`` becomes one `/consolelog` record; a row still
    running (or left behind by a crash without ``completed``) is skipped so the
    window never shows a zombie ``running`` call. Pages are keyset-paged on
    ``seq DESC``: ``before`` is the last record ``id`` (message id), resolved
    to its ``seq`` and exclusive. An unknown anchor answers an empty page
    instead of silently restarting from the newest row. Any sqlite failure
    degrades to an empty page — a read model must never turn into a 500.
    """
    size = max(1, min(int(limit), 200))
    empty: dict[str, Any] = {
        "items": [],
        "has_more": False,
        "next_before": None,
        "source": "db",
    }
    target = path or db_path()
    connection = _readonly_db(target)
    if connection is None:
        return empty
    try:
        anchor_seq: int | None = None
        if before:
            anchor = connection.execute(
                "select seq from session_message"
                " where session_id = ? and id = ? and type = 'assistant'",
                (session_id, before),
            ).fetchone()
            if anchor is None:
                return empty
            anchor_seq = int(anchor[0])
        query = (
            "select id, seq, time_created, data from session_message"
            " where session_id = ? and type = 'assistant'"
        )
        args: list[Any] = [session_id]
        if anchor_seq is not None:
            query += " and seq < ?"
            args.append(anchor_seq)
        query += " order by seq desc"
        collected: list[tuple[str, int, int, dict[str, Any]]] = []
        has_more = False
        for message_id, seq, time_created, raw in connection.execute(query, args):
            data = _json_object(raw)
            time_block = data.get("time") if isinstance(data.get("time"), Mapping) else {}
            if _number(time_block.get("completed")) is None:
                continue  # running / crashed row: no completed call to show
            if len(collected) >= size:
                has_more = True
                break
            collected.append((str(message_id), int(seq), int(time_created), data))
        if not collected:
            return empty
        users = connection.execute(
            "select id, seq from session_message"
            " where session_id = ? and type = 'user' order by seq asc",
            (session_id,),
        ).fetchall()
        user_ids = [str(row[0]) for row in users]
        user_seqs = [int(row[1]) for row in users]
        counts = _part_counts(connection, session_id, [item[0] for item in collected])
    except sqlite3.Error:
        log.warning("opencode console log read failed for %s", session_id, exc_info=True)
        return empty
    finally:
        connection.close()

    items: list[dict[str, Any]] = []
    for message_id, seq, time_created, data in collected:
        time_block = data.get("time") if isinstance(data.get("time"), Mapping) else {}
        created = _number(time_block.get("created"))
        if created is None:
            created = _number(time_created)
        completed = _number(time_block.get("completed"))
        if created is None or completed is None:  # pragma: no cover - filtered above
            continue
        started_at = _iso_z(_ms(created))
        finished_at = _iso_z(_ms(completed))
        index = bisect.bisect_left(user_seqs, seq) - 1
        turn = user_ids[index] if index >= 0 else ""
        text_chars, tool_calls, has_parts = counts.get(message_id, (0, 0, False))
        if not has_parts:
            text_chars, tool_calls = _content_counts(data)
        usage = _console_usage(data)
        raw_model = data.get("model")
        model = _model_id(raw_model)
        if model is None and isinstance(raw_model, str):
            model = raw_model
        items.append(
            {
                "id": message_id,
                "at": started_at,
                "started_at": started_at,
                "finished_at": finished_at,
                "turn": turn,
                "model": model or "",
                "status": "done",
                "source": "db",
                "request": {"messages": 0, "chars": 0, "tools": 0, "roles": {}},
                "prefix": {
                    "system_hash": "",
                    "tools_hash": "",
                    "message_ids": [],
                    "message_hashes": [],
                    "common_prefix": None,
                    "diverged_at": None,
                    "reason": "none",
                },
                "response": {"text_chars": text_chars, "tool_calls": tool_calls},
                "usage": usage,
                "cache_hit_rate": (usage["cached"] / usage["input"] if usage["input"] else None),
                "duration_ms": max(0, int(completed - created)),
            }
        )
    return {
        "items": items,
        "has_more": has_more,
        "next_before": collected[-1][0] if has_more else None,
        "source": "db",
    }


def message_turns_from_db(session_id: str, *, path: Path | None = None) -> dict[str, str] | None:
    """``assistant message id → nearest preceding user message id`` by ``seq``.

    The same join key the `/consolelog` records carry, so the transcript text
    is found by `turn` on reload. Returns ``None`` when the sqlite mirror cannot
    be read (the caller falls back to the item order).
    """
    target = path or db_path()
    connection = _readonly_db(target)
    if connection is None:
        return None
    try:
        rows = connection.execute(
            "select id, type, seq from session_message where session_id = ? order by seq asc",
            (session_id,),
        ).fetchall()
    except sqlite3.Error:
        log.debug("opencode sqlite turn lookup failed for %s", session_id, exc_info=True)
        return None
    finally:
        connection.close()
    turns: dict[str, str] = {}
    last_user = ""
    for message_id, kind, _seq in rows:
        if kind == "user":
            last_user = str(message_id)
        elif kind == "assistant" and last_user:
            turns[str(message_id)] = last_user
    return turns


def _item_turns(items: list[Any], db_turns: Mapping[str, str] | None) -> dict[str, str]:
    """Turn map for one HTTP message list, filling gaps from chronological order."""
    turns = dict(db_turns or {})
    ordered: list[tuple[float, int, int, Mapping[str, Any]]] = []
    for index, item in enumerate(items):
        if not isinstance(item, Mapping):
            continue
        message_id = item.get("id")
        if not isinstance(message_id, str) or not message_id:
            continue
        time_block = item.get("time") if isinstance(item.get("time"), Mapping) else {}
        created = _number(time_block.get("created")) or 0.0
        # A user prompt at the same millisecond precedes its response.
        rank = 0 if item.get("type") == "user" else 1
        ordered.append((created, rank, index, item))
    ordered.sort(key=lambda row: (row[0], row[1], row[2]))
    last_user = ""
    for _created, _rank, _index, item in ordered:
        message_id = str(item["id"])
        if item.get("type") == "user":
            last_user = message_id
        elif item.get("type") == "assistant" and last_user and message_id not in turns:
            turns[message_id] = last_user
    return turns


def _tool_ref(name: str, call_id: str | None) -> str | dict[str, Any]:
    """Part.tool accepts a bare name or ``{name, call_id}`` (T1293)."""
    if call_id:
        return {"name": name, "call_id": call_id}
    return name


def _question_options(
    raw_field: Mapping[str, Any], *, workspace: str | None = None
) -> tuple[list[dict[str, str]], list[dict[str, Any]]]:
    """One opencode form field's options → Nini options + original-value meta."""
    raw_options = raw_field.get("options")
    if not isinstance(raw_options, list):
        return [], []
    public: list[dict[str, str]] = []
    meta: list[dict[str, Any]] = []
    for raw in raw_options:
        if len(public) >= QUESTION_MAX_OPTIONS:
            break
        if not isinstance(raw, Mapping):
            continue
        raw_label = raw.get("label")
        raw_value = raw.get("value")
        label_source = (
            raw_label
            if isinstance(raw_label, str) and raw_label.strip()
            else (raw_value if isinstance(raw_value, str) and raw_value.strip() else None)
        )
        if label_source is None:
            continue
        value = raw_value if isinstance(raw_value, str) and raw_value else label_source
        label = mapping.sanitize_text(label_source, workspace)[:QUESTION_MAX_LABEL].strip()
        if not label:
            continue
        raw_description = raw.get("description")
        description = (
            mapping.sanitize_text(raw_description, workspace)[:QUESTION_MAX_DESCRIPTION].strip()
            if isinstance(raw_description, str)
            else ""
        )
        public.append({"label": label, "description": description})
        meta.append({"value": value, "label": label})
    return public, meta


def _form_question(
    form: Any,
    *,
    created: Any = None,
    workspace: str | None = None,
    session_hint: str | None = None,
) -> dict[str, Any] | None:
    """One opencode ``Form.Info`` → Nini decision-card data, or ``None``.

    Only ``metadata.kind == "question"`` forms map to Nini cards (opencode also
    uses forms for MCP elicitation, which has no Nini equivalent and is ignored).
    Malformed forms / fields are skipped, never raised: the SSE loop must not
    die on one bad frame. Original option values and field keys are kept in the
    returned ``fields`` meta so an answer can be mapped back for the reply.
    """
    if not isinstance(form, Mapping):
        return None
    form_id = form.get("id")
    session_id = form.get("sessionID") or form.get("session_id") or session_hint
    if not isinstance(form_id, str) or not form_id:
        return None
    if not isinstance(session_id, str) or not session_id:
        return None
    metadata = form.get("metadata")
    if not isinstance(metadata, Mapping) or metadata.get("kind") != "question":
        return None
    tool = metadata.get("tool")
    tool_call_id: str | None = None
    message_id: str | None = None
    if isinstance(tool, Mapping):
        raw_call = tool.get("id")
        tool_call_id = raw_call if isinstance(raw_call, str) and raw_call else None
        raw_message = tool.get("messageID") or tool.get("message_id")
        message_id = raw_message if isinstance(raw_message, str) and raw_message else None
    raw_fields = form.get("fields")
    if not isinstance(raw_fields, list):
        return None
    prompts: list[QuestionPrompt] = []
    fields: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    for index, raw_field in enumerate(raw_fields):
        if len(prompts) >= QUESTION_MAX_QUESTIONS:
            break
        if not isinstance(raw_field, Mapping):
            continue
        raw_key = raw_field.get("key")
        key = raw_key if isinstance(raw_key, str) and raw_key else f"q{index}"
        if key in seen_keys:
            continue
        multiple = raw_field.get("type") == "multiselect"
        options, option_meta = _question_options(raw_field, workspace=workspace)
        if not options:
            continue
        raw_title = raw_field.get("title")
        title_text = raw_title if isinstance(raw_title, str) and raw_title.strip() else ""
        header_source = title_text or f"Q {index + 1}"
        header = (
            mapping.sanitize_text(header_source, workspace)[:QUESTION_MAX_HEADER].strip()
            or f"Q {index + 1}"
        )
        raw_description = raw_field.get("description")
        description_text = (
            raw_description
            if isinstance(raw_description, str) and raw_description.strip()
            else title_text
        )
        question = (
            mapping.sanitize_text(description_text or f"Question {index + 1}", workspace)[
                :QUESTION_MAX_QUESTION
            ].strip()
            or f"Question {index + 1}"
        )
        prompts.append(
            QuestionPrompt(
                question=question,
                header=header,
                options=[
                    QuestionOption(label=option["label"], description=option["description"])
                    for option in options
                ],
                multiple=multiple,
            )
        )
        fields.append(
            {
                "key": key,
                "type": "multiselect" if multiple else "string",
                "options": option_meta,
            }
        )
        seen_keys.add(key)
    if not prompts:
        return None
    model = QuestionRequest(
        id=form_id,
        session=session_id,
        tool_call_id=tool_call_id,
        created_at=_ms(created) if created is not None else utcnow(),
        expires_at=None,
        questions=prompts,
    )
    return {
        "form_id": form_id,
        "session": session_id,
        "tool_call_id": tool_call_id,
        "message_id": message_id,
        "request": model.model_dump(mode="json"),
        "fields": fields,
    }


def _form_created_ms(form: Mapping[str, Any]) -> Any:
    if form.get("created") is not None:
        return form.get("created")
    time_block = form.get("time")
    if isinstance(time_block, Mapping):
        return time_block.get("created")
    return None


def _answer_value(field: Mapping[str, Any], raw: str) -> str:
    """A Nini answer label → the original opencode option ``value`` (else raw)."""
    target = raw.strip().casefold()
    for option in field.get("options") or []:
        label = str(option.get("label") or "").strip().casefold()
        value = option.get("value")
        if value is not None and (label == target or str(value) == raw):
            return str(value)
    return raw


def _answer_label(field: Mapping[str, Any], raw: str) -> str:
    """An opencode stored ``value`` → the Nini option label (else raw)."""
    for option in field.get("options") or []:
        value = option.get("value")
        label = option.get("label")
        if (value is not None and str(value) == raw) or (label is not None and str(label) == raw):
            return str(label) if label is not None else raw
    return raw


def _opencode_form_answer(
    fields: list[Mapping[str, Any]], answers: Any
) -> tuple[dict[str, Any], list[list[str]]]:
    """Nini ``answers`` → opencode ``{"answer": {key: value}}`` + normalized answers.

    Live probe finding (T1361): a ``type:"string"`` field MUST carry a scalar
    string (an array is HTTP 400 ``FormInvalidAnswerError``); a
    ``type:"multiselect"`` field carries an array of strings. Values are the
    original option ``value`` (custom text stays as typed).
    """
    mapped: dict[str, Any] = {}
    normalized: list[list[str]] = []
    for index, field in enumerate(fields):
        group = (
            answers[index]
            if isinstance(answers, list)
            and index < len(answers)
            and isinstance(answers[index], list)
            else []
        )
        values = [value for value in group if isinstance(value, str)]
        normalized.append(values)
        key = str(field.get("key") or f"q{index}")
        if field.get("type") == "multiselect":
            mapped[key] = [_answer_value(field, value) for value in values]
        else:
            mapped[key] = _answer_value(field, values[0]) if values else ""
    return mapped, normalized


def _nini_answers(fields: list[Mapping[str, Any]], raw_answer: Any) -> list[list[str]]:
    """opencode ``answer`` dict → Nini ``answers`` (one list per field, in order)."""
    source = raw_answer if isinstance(raw_answer, Mapping) else {}
    result: list[list[str]] = []
    for field in fields:
        raw = source.get(field.get("key"))
        if field.get("type") == "multiselect":
            items = raw if isinstance(raw, list) else ([] if raw is None else [raw])
            result.append([_answer_label(field, item) for item in items if isinstance(item, str)])
        elif isinstance(raw, str) and raw != "":
            result.append([_answer_label(field, raw)])
        else:
            result.append([])
    return result


def _model_id(raw: Any) -> str | None:
    if not isinstance(raw, Mapping):
        return None
    provider = raw.get("providerID")
    model = raw.get("id")
    if isinstance(provider, str) and isinstance(model, str) and provider and model:
        return f"{provider}/{model}"
    return None


def _model_body(raw: str | None) -> dict[str, str] | None:
    """``provider/id`` → opencode's ``{"providerID", "id"}``; ``None`` if unusable."""
    if not isinstance(raw, str) or "/" not in raw:
        return None
    provider, _, name = raw.partition("/")
    provider, name = provider.strip(), name.strip()
    if not provider or not name:
        return None
    return {"providerID": provider, "id": name}


def _tokens_total(tokens: Any) -> int:
    """opencode ``tokens`` dict → one integer (all buckets, cache included)."""
    if not isinstance(tokens, Mapping):
        return 0
    cache = tokens.get("cache") if isinstance(tokens.get("cache"), Mapping) else {}
    return sum(
        _token_count(value)
        for value in (
            tokens.get("input"),
            tokens.get("output"),
            tokens.get("reasoning"),
            cache.get("read"),
            cache.get("write"),
        )
    )


def _session_is_running(raw: Mapping[str, Any]) -> bool:
    """Fallback running test from opencode's ``time.busy`` / ``time.idle`` pair.

    T1381: only a **completed** pair can prove a live turn. opencode writes
    ``time.idle`` when a run settles, so a row with ``busy`` set and ``idle``
    missing/None is a crashed run's leftover (live case: ses_d62a… stayed
    "running" forever). The live truth is ``GET /api/session/active``; this
    fallback is used only when that read fails (and for the sqlite mirror).
    """
    time_block = raw.get("time") if isinstance(raw.get("time"), Mapping) else {}
    busy = _number(time_block.get("busy"))
    idle = _number(time_block.get("idle"))
    if busy is None or idle is None:
        return False
    return busy > idle


def _subagent_info_from_session(raw: Mapping[str, Any], *, running: bool) -> dict[str, Any]:
    """One opencode child session → contract §33 ``SubagentInfo`` row (T1376)."""
    session_id = raw.get("id")
    time_block = raw.get("time") if isinstance(raw.get("time"), Mapping) else {}
    agent = raw.get("agent") if isinstance(raw.get("agent"), str) else ""
    title = raw.get("title") if isinstance(raw.get("title"), str) else ""
    label = agent.strip() or title.strip() or "subagent"
    outcome = raw.get("outcome") if isinstance(raw.get("outcome"), str) else ""
    if not outcome and isinstance(raw.get("idle_outcome"), str):
        outcome = str(raw.get("idle_outcome"))
    created = _number(time_block.get("created"))
    updated = _number(time_block.get("updated"))
    idle = _number(time_block.get("idle"))
    if running:
        status = "running"
    elif outcome.strip().lower() in {"failed", "error", "errored", "cancelled", "aborted"}:
        status = "error"
    else:
        status = "idle"
    finished = idle if idle is not None else (updated if updated is not None else created)
    return {
        "id": str(session_id),
        "label": label[:120],
        "status": status,
        "started_at": _iso_z(_ms(created)) if created is not None else None,
        "finished_at": None if running or finished is None else _iso_z(_ms(finished)),
        "tool_calls": 0,
        "tokens": _tokens_total(raw.get("tokens")),
        "cost": _number(raw.get("cost")),
    }


def _subagent_summary_of(children: list[dict[str, Any]]) -> dict[str, Any]:
    running = sum(1 for child in children if child.get("status") == "running")
    return {
        "total": len(children),
        "running": running,
        "descendants": len(children),
        "children": children,
    }


def subagent_summaries_from_db(
    parent_ids: list[str] | tuple[str, ...], *, path: Path | None = None
) -> dict[str, dict[str, Any]]:
    """T1376: §33 subagent aggregates from opencode's sqlite mirror (fallback).

    Read-only over ``session_v2`` (``parent_id`` is the child link). Used when
    the opencode HTTP service is unreachable (``service.json`` absent / down),
    so the running panel still sees children. Running falls back to the
    ``time_busy > time_idle`` pair opencode itself writes (both sides must be
    present: a one-sided busy row is a crashed run, not a live one); a missing
    table or DB degrades to ``{}`` (a read model must never raise).
    """
    ids = [str(value) for value in parent_ids if isinstance(value, str) and value]
    if not ids:
        return {}
    connection = _readonly_db(path or db_path())
    if connection is None:
        return {}
    buckets: dict[str, list[dict[str, Any]]] = {parent: [] for parent in ids}
    try:
        placeholders = ",".join("?" for _ in ids)
        rows = connection.execute(
            "select id, parent_id, agent, title, time_created, time_updated,"
            " time_busy, time_idle, cost, tokens_input, tokens_output,"
            " tokens_reasoning, tokens_cache_read, tokens_cache_write, idle_outcome"
            f" from session_v2 where parent_id in ({placeholders})"
            " order by time_created desc",
            ids,
        ).fetchall()
    except sqlite3.Error:
        log.debug("opencode subagent sqlite read failed", exc_info=True)
        return {}
    finally:
        connection.close()
    for row in rows:
        (
            session_id,
            parent_id,
            agent,
            title,
            created,
            updated,
            busy,
            idle,
            cost,
            tokens_input,
            tokens_output,
            tokens_reasoning,
            cache_read,
            cache_write,
            idle_outcome,
        ) = row
        raw: dict[str, Any] = {
            "id": session_id,
            "parentID": parent_id,
            "agent": agent,
            "title": title,
            "time": {
                "created": created,
                "updated": updated,
                "busy": busy,
                "idle": idle,
            },
            "cost": cost,
            "tokens": {
                "input": tokens_input,
                "output": tokens_output,
                "reasoning": tokens_reasoning,
                "cache": {"read": cache_read, "write": cache_write},
            },
            "idle_outcome": idle_outcome,
        }
        bucket = buckets.get(str(parent_id))
        if bucket is None:
            continue
        bucket.append(_subagent_info_from_session(raw, running=_session_is_running(raw)))
    found: dict[str, dict[str, Any]] = {}
    for parent, children in buckets.items():
        if children:
            found[parent] = _subagent_summary_of(children)
    return found


_OPENCODE_JOB_STATUS = {
    "running": "running",
    "completed": "exited",
    "error": "failed",
    "cancelled": "killed",
}


def _job_row(
    *,
    job_id: str,
    session: str | None,
    command: str | None,
    kind: str | None,
    status: Any,
    started: Any,
) -> dict[str, Any]:
    """One opencode job → the daemon ``/api/shell/jobs`` row shape (T1376)."""
    raw_status = status.strip().lower() if isinstance(status, str) else ""
    mapped = _OPENCODE_JOB_STATUS.get(raw_status, raw_status or "unknown")
    started_number = _number(started)
    return {
        "job_id": job_id,
        # Mobile's parseJobs requires `id`; web accepts either spelling.
        "id": job_id,
        "session": session,
        "command": command or job_id,
        **({"kind": kind} if isinstance(kind, str) and kind else {}),
        "status": mapped,
        "started_at": _iso_z(_ms(started_number)) if started_number is not None else None,
        "exit_code": None,
    }


def list_jobs_from_db(session_id: str, *, path: Path | None = None) -> list[dict[str, Any]]:
    """T1376: opencode background jobs for one session (sqlite fallback).

    Reads the same ``job`` table opencode's ``GET /api/experimental/job`` serves,
    including nested subagent sessions via a recursive ``session_v2`` walk. The
    ``kind='subagent'`` rows are skipped: a subagent is listed by
    ``subagent_summaries``, never as a background job (counting it twice would
    show one run as ``⇉ 1 ▣ 1``). A missing table or DB degrades to ``[]``.
    """
    if not isinstance(session_id, str) or not session_id:
        return []
    connection = _readonly_db(path or db_path())
    if connection is None:
        return []
    try:
        rows = connection.execute(
            "with recursive tree(id) as ("
            " select ? union all"
            " select s.id from session_v2 s join tree t on s.parent_id = t.id"
            ") select id, session_id, kind, title, status, time_created"
            " from job where session_id in (select id from tree)"
            " and kind != 'subagent' order by time_created desc",
            (session_id,),
        ).fetchall()
    except sqlite3.Error:
        log.debug("opencode job sqlite read failed", exc_info=True)
        return []
    finally:
        connection.close()
    jobs: list[dict[str, Any]] = []
    for job_id, owner, kind, title, status, created in rows:
        if not isinstance(job_id, str) or not job_id:
            continue
        jobs.append(
            _job_row(
                job_id=job_id,
                session=str(owner) if isinstance(owner, str) and owner else None,
                command=str(title) if isinstance(title, str) and title.strip() else None,
                kind=str(kind) if isinstance(kind, str) else None,
                status=status,
                started=created,
            )
        )
    return jobs


def session_of(raw: Any, *, running: bool | None = None) -> Session | None:
    """One opencode `SessionInfo` → a Nini `Session`.

    ``running`` overrides the ``time.busy`` / ``time.idle`` fallback with the
    authoritative ``/api/session/active`` map (T1381: dirty rows with a busy
    timestamp and no idle one used to report running forever).
    """
    if not isinstance(raw, Mapping):
        return None
    session_id = raw.get("id")
    if not isinstance(session_id, str) or not session_id:
        return None
    location = raw.get("location")
    directory = location.get("directory") if isinstance(location, Mapping) else None
    time = raw.get("time") if isinstance(raw.get("time"), Mapping) else {}
    is_running = _session_is_running(raw) if running is None else bool(running)
    parent = raw.get("parentID")
    title = raw.get("title")
    return Session(
        id=session_id,
        title=title if isinstance(title, str) and title.strip() else "New session",
        cwd=directory if isinstance(directory, str) and directory else None,
        model=_model_id(raw.get("model")),
        status=SessionStatus.RUNNING if is_running else SessionStatus.IDLE,
        created_at=_ms(time.get("created")),
        updated_at=_ms(time.get("updated")),
        parent_id=parent if isinstance(parent, str) and parent else None,
        kind="subagent" if isinstance(parent, str) and parent else "root",
    )


def _tool_error_text(raw: Any) -> str:
    """opencode `session.tool.failed.error` → the one-line message a card shows."""
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    if isinstance(raw, Mapping):
        for key in ("message", "text"):
            value = raw.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return ""


def _tool_status(content: Mapping[str, Any]) -> str:
    state = content.get("state")
    if isinstance(state, Mapping):
        status = state.get("status")
        if isinstance(status, str) and status:
            return status
    return "done"


def message_of(raw: Any, session_id: str, *, turn: str | None = None) -> Message | None:
    """One opencode message → a Nini `Message` (user / assistant only).

    ``turn`` is the preceding user message id (T1375): the same join key the
    `/consolelog` records carry, so `transcriptTextByTurn` can attach the
    response text to its call record. Optional and defaulted so existing pure
    callers keep their exact shape.
    """
    if not isinstance(raw, Mapping):
        return None
    message_id = raw.get("id")
    if not isinstance(message_id, str) or not message_id:
        return None
    kind = raw.get("type")
    time = raw.get("time") if isinstance(raw.get("time"), Mapping) else {}
    created = _ms(time.get("created"))
    if kind == "user":
        text = raw.get("text")
        parts = (
            [Part(id=f"{message_id}:text:0", message_id=message_id, type="text", text=str(text))]
            if isinstance(text, str) and text
            else []
        )
        return Message(
            id=message_id, session=session_id, role="user", created_at=created, parts=parts
        )
    if kind != "assistant":
        return None
    parts: list[Part] = []
    for index, content in enumerate(raw.get("content") or []):
        if not isinstance(content, Mapping):
            continue
        ctype = content.get("type")
        if ctype in ("text", "reasoning"):
            text = content.get("text")
            if isinstance(text, str) and text:
                parts.append(
                    Part(
                        id=f"{message_id}:{ctype}:{index}",
                        message_id=message_id,
                        type=ctype,
                        text=text,
                    )
                )
        elif ctype == "tool":
            raw_name = content.get("name")
            name = raw_name if isinstance(raw_name, str) and raw_name else "tool"
            raw_call = content.get("id")
            call_id = raw_call if isinstance(raw_call, str) and raw_call else None
            state_raw = content.get("state")
            state: dict[str, Any] = {"status": _tool_status(content)}
            if isinstance(state_raw, Mapping):
                for key in ("input", "output", "error", "title"):
                    if key in state_raw:
                        state[key] = state_raw[key]
            if "output" not in state and content.get("content") is not None:
                state["output"] = content.get("content")
            # T1361: opencode's real tool item carries the model call id (`id` =
            # `call_…`). Keep the same deterministic part id the live synthetic
            # `question` part uses, and expose `{name, call_id}` so Web/Mobile's
            # `parsePart` / `questionForPart` can link a reloaded card inline.
            parts.append(
                Part(
                    id=f"{message_id}:tool:{call_id}" if call_id else f"{message_id}:tool:{index}",
                    message_id=message_id,
                    type="tool",
                    tool=_tool_ref(name, call_id),
                    state=state,
                )
            )
    return Message(
        id=message_id,
        session=session_id,
        role="assistant",
        created_at=created,
        parts=parts,
        turn=turn,
    )


class OpenCodeHttpAdapter(AdapterServer):
    """The Nini adapter for the opencode singleton service."""

    capabilities = CAPABILITIES
    # T1231: ``list_messages`` honours ``before`` and reports the honest page
    # cursor (1-based index in the ascending transcript).
    message_cursor_trusted = True

    def __init__(
        self,
        service: Service | None = None,
        *,
        name: str = "OpenCode",
        version: str = "0.1.0",
        workspace: str | None = None,
        auto_approve: bool = False,
        model: str | None = None,
    ) -> None:
        super().__init__(name=name, version=version, workspace=workspace)
        self.service = service or discover()
        # T1210: opencode's `ask` is the user's own safety net. Answering it
        # automatically on the user's behalf used to be the default *and*
        # publish nothing, so "opencode asked and Nini allowed it" was
        # indistinguishable from "opencode never asked". Auto-approving is now
        # an explicit opt-in (`--auto-approve` / `auto_approve=True`), and when
        # used it publishes `permission.resolved{by:"policy"}` + a log line.
        self.auto_approve = bool(auto_approve)
        self._permission_tools: dict[str, str] = {}
        #: ``provider/id`` used when ``sessions.create`` does not name a model.
        #: opencode keeps per-session models, so this is only a creation default.
        self.default_model = _model_body(model)
        self._client: httpx.AsyncClient | None = None
        self._prompted: set[str] = set()
        self._parts: dict[tuple[str, str, str, int], Part] = {}
        #: T1372: live `session.tool.*` parts keyed (session, message, call id).
        #: Their deterministic id (`<mid>:tool:<call_id>`) matches `message_of`
        #: so a live tool card and the reloaded snapshot fold into one row.
        self._tools: dict[tuple[str, str, str], Part] = {}
        self._permission_sessions: dict[str, str] = {}
        #: T1225: ``request_id`` this adapter itself answered over HTTP, so the
        #: `permission.replied` echo opencode broadcasts for that same reply is
        #: not mistaken for a TUI decision (and published a second time).
        self._locally_replied: set[str] = set()
        #: T1225: ``request_id → {decision, by, scope, tool?}`` for asks that
        #: opencode settled outside Nini (its TUI/desktop answered them, seen as
        #: `permission.replied`). Kept so a late click in Nini is answered
        #: idempotently without POSTing an already-expired reply.
        self._externally_resolved: dict[str, dict[str, Any]] = {}
        #: T1361: ``form id → pending decision card``. One map for the card's
        #: normalized request, original form field meta (keys/types/option
        #: values for the reply mapping), and synthetic tool part linkage.
        #: Bounded: an agent that leaks forms must not grow this forever.
        self._questions: dict[str, dict[str, Any]] = {}
        #: T1361: ``form id`` this adapter itself replied to (through
        #: `questions.resolve` / `no_channel`), so the `form.replied` /
        #: `form.cancelled` SSE echo is consumed instead of double-broadcast.
        self._local_question_replies: set[str] = set()
        #: T1361: settled card rows remembered briefly so a late / duplicate
        #: answer is idempotent (first answer wins) instead of 404.
        self._resolved_questions: dict[str, dict[str, Any]] = {}
        #: T1361: assistant message ids this adapter already emitted
        #: `message.created` for (bounded), so a form's synthetic tool part does
        #: not duplicate a message start the delta stream already sent.
        self._messages_created: dict[str, None] = {}
        #: T1224: ``session → [author, ...]`` — one FIFO entry per ``prompt()``
        #: this adapter sent whose turn has not ended yet. opencode can queue a
        #: prompt behind a running turn (§36 ``prompt.queue``), so one session
        #: may owe several turns at once; the **head** belongs to the turn whose
        #: asks we are seeing. An entry is ``None`` when the daemon named no
        #: initiator (a TUI turn, an old client) — still a real entry, so a
        #: later turn's identity never slides onto it. The queue is the only
        #: place an ask's ``author`` comes from, and every turn end pops one
        #: head, so a finished guest turn cannot leak onto the next ask.
        self._turn_authors: dict[str, list[dict[str, Any] | None]] = {}
        #: T1224: sessions whose running turn was opened by the opencode TUI/CLI
        #: (an `execution.started` nobody sent an author for). Its asks are
        #: unattributed — a queued Nini prompt's author belongs to the *next*
        #: turn, not this one — and its turn end must not pop that queued entry.
        self._external_turns: set[str] = set()
        self._seq = 0
        #: Override for tests; production reads `live.db_path()`.
        self.opencode_db: Path | None = None
        #: ``session id → last user message id already emitted``. opencode's SSE
        #: never carries the prompt a human typed in its own TUI, so the reverse
        #: direction (opencode → Nini) is read from the same sqlite mirror; a
        #: low-rate follower keeps that under a second without replaying history.
        self._followed: dict[str, str] = {}
        self._followed_at: dict[str, float] = {}

    # ------------------------------------------------------------------ HTTP
    def _http(self) -> httpx.AsyncClient:
        if self.service is None:
            raise RuntimeError("opencode service is not registered")
        if self._client is None:
            self._client = httpx.AsyncClient(
                base_url=self.service.url,
                headers={"authorization": basic_auth(self.service.password)},
                timeout=httpx.Timeout(REQUEST_TIMEOUT),
                # opencode serve is a local loopback service; a system/env
                # proxy must never intercept its requests.
                trust_env=trust_env_for_url(self.service.url),
            )
        return self._client

    async def _request(self, method: str, path: str, body: Any = None) -> Any:
        client = self._http()
        response = await client.request(method, path, json=body)
        if response.status_code >= 400:
            raise RuntimeError(
                f"opencode {method} {path} -> HTTP {response.status_code}: {response.text[:200]}"
            )
        if response.status_code == 204 or not response.content:
            return None
        try:
            return response.json()
        except ValueError:
            return None

    # ------------------------------------------------------- AdapterServer hooks
    async def _fetch_all_sessions(self) -> list[Mapping[str, Any]]:
        """Every opencode session (root + child), following ``cursor.next``.

        opencode pages at 200 and its list includes subagent sessions; one
        paginated read feeds both :meth:`list_sessions` and the T1376 subagent
        aggregates instead of one HTTP query per parent session.
        """
        items: list[Mapping[str, Any]] = []
        cursor: str | None = None
        for _ in range(100):
            query = "/api/session?limit=200"
            if cursor:
                query += f"&cursor={quote(cursor, safe='')}"
            raw = await self._request("GET", query)
            page = raw.get("data") if isinstance(raw, Mapping) else raw
            items.extend(item for item in (page or []) if isinstance(item, Mapping))
            next_cursor = (
                ((raw.get("cursor") or {}).get("next")) if isinstance(raw, Mapping) else None
            )
            if not isinstance(next_cursor, str) or not next_cursor or next_cursor == cursor:
                break
            cursor = next_cursor
        return items

    async def list_sessions(
        self,
        limit: int = 50,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
    ) -> list[Session]:
        # The multi-agent union has no cross-agent cursor, so one call must hand
        # over the whole list. opencode pages at 200; follow `cursor.next` to the
        # end (returning only the first page looked like "missing sessions").
        items = await self._fetch_all_sessions()
        # T1381: `/api/session/active` is the only authoritative "running right
        # now" source; the list also carries old rows with `time.busy` set and
        # `time.idle` missing, so `time.busy > time.idle` alone reports a
        # crashed run as running forever. Fall back only when the probe fails.
        active = await self._active_session_ids()
        sessions: list[Session] = []
        for item in items:
            raw_id = item.get("id")
            running = (str(raw_id) in active) if active is not None else None
            session = session_of(item, running=running)
            if session is not None:
                sessions.append(session)
        if parent_id:
            sessions = [s for s in sessions if s.parent_id == parent_id]
        elif not include_all:
            sessions = [s for s in sessions if not s.parent_id]
        # "Empty" sessions (created but never prompted) are noise: keep only ids
        # that have at least one `session_message` row. An unreadable DB leaves
        # the list untouched rather than hiding everything.
        known = sessions_with_messages([s.id for s in sessions], path=self.opencode_db)
        if known is not None:
            sessions = [s for s in sessions if s.id in known]
        sessions.sort(key=lambda s: s.updated_at, reverse=True)
        return sessions

    async def create_session(
        self, *, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> Session:
        body: dict[str, Any] = {}
        if title:
            body["title"] = title
        if cwd:
            body["location"] = {"directory": cwd}
        # An explicit per-session model wins; otherwise the adapter's `--model`
        # default (set at construction) fills in. Nini's UI has no model picker
        # for this adapter, so without the default every session would depend on
        # opencode's own remembered choice.
        chosen = _model_body(model) or self.default_model
        if chosen:
            body["model"] = chosen
        raw = await self._request("POST", "/api/session", body)
        payload = (
            raw.get("data")
            if isinstance(raw, Mapping) and isinstance(raw.get("data"), Mapping)
            else raw
        )
        session = session_of(payload)
        if session is None:
            raise RuntimeError("opencode did not return a session")
        return session

    async def get_session(self, session_id: str) -> Session:
        raw = await self._request("GET", f"/api/session/{session_id}")
        payload = (
            raw.get("data")
            if isinstance(raw, Mapping) and isinstance(raw.get("data"), Mapping)
            else raw
        )
        # T1381: prefer the live active map for "running"; a dirty session row
        # (busy set, idle missing) must not stay running forever.
        active = await self._active_session_ids()
        running = (session_id in active) if active is not None else None
        session = session_of(payload, running=running)
        if session is None:
            raise self.not_found(session_id)
        return session

    async def delete_session(self, session_id: str) -> None:
        await self._request("DELETE", f"/api/session/{session_id}")

    async def rename_session(self, session_id: str, title: str) -> Session:
        await self._request("PATCH", f"/api/session/{session_id}", {"title": title})
        return await self.get_session(session_id)

    async def update_session(self, session_id: str, *, cwd: str) -> Session:
        await self._request("POST", f"/api/session/{session_id}/move", {"directory": cwd})
        return await self.get_session(session_id)

    async def list_messages(
        self, session_id: str, *, limit: int | None = 200, before: Any = None
    ) -> dict[str, Any]:
        raw = await self._request("GET", f"/api/session/{session_id}/message")
        items = raw.get("data") if isinstance(raw, Mapping) else raw
        raw_items = [item for item in (items or []) if isinstance(item, Mapping)]
        turns = _item_turns(raw_items, message_turns_from_db(session_id, path=self.opencode_db))
        messages = [
            m
            for item in raw_items
            if (
                m := message_of(
                    item,
                    session_id,
                    turn=turns.get(str(item.get("id")))
                    if isinstance(item.get("id"), str)
                    else None,
                )
            )
            is not None
        ]
        messages.sort(key=lambda m: m.created_at)
        endpoint = len(messages)
        token = str(before).strip() if before is not None else ""
        if token:
            if token.isdigit():
                endpoint = max(0, min(int(token) - 1, len(messages)))
            else:
                for index, message in enumerate(messages):
                    if message.id == token:
                        endpoint = index
                        break
        window = max(1, int(limit or 200))
        start = max(0, endpoint - window)
        page = messages[start:endpoint]
        return {
            "items": page,
            "has_more": start > 0,
            "oldest_seq": start + 1 if page else None,
        }

    async def console_log_page(
        self, session_id: str, *, limit: int = 50, before: str | None = None
    ) -> dict[str, Any]:
        """One page of opencode's model-call history from its sqlite mirror.

        T1375: read-only, newest first, paginated by message id. A missing or
        unreadable DB answers an empty `source: "db"` page (never a 500).
        """
        return console_log_page_from_db(
            session_id, limit=limit, before=before, path=self.opencode_db
        )

    async def _active_session_ids(self) -> set[str] | None:
        """opencode's live ``/api/session/active`` map, or ``None`` on failure."""
        try:
            raw = await self._request("GET", "/api/session/active")
        except Exception:  # noqa: BLE001 - a probe falls back to time.busy/idle
            return None
        data = raw.get("data") if isinstance(raw, Mapping) else raw
        if not isinstance(data, Mapping):
            return None
        return {str(key) for key in data if isinstance(key, str)}

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        """T1376: contract §33 aggregates from opencode's child sessions.

        Reads ``GET /api/session?parentID=<parent>`` (following the cursor) and
        uses ``GET /api/session/active`` for the live running flag, so a child
        whose run crashed (busy set, idle null) is not reported as running
        forever. When the HTTP service is unreachable the read falls back to the
        sqlite mirror (``session_v2.parent_id``) — strictly read-only.
        """
        ids = [str(value) for value in parent_ids if isinstance(value, str) and value]
        if not ids:
            return {}
        wanted = set(ids)
        try:
            active = await self._active_session_ids()
            items = await self._fetch_all_sessions()
            grouped: dict[str, list[Mapping[str, Any]]] = {}
            for item in items:
                parent = item.get("parentID")
                if isinstance(parent, str) and parent in wanted:
                    grouped.setdefault(parent, []).append(item)
            found: dict[str, dict[str, Any]] = {}
            for parent_id in ids:
                children: list[dict[str, Any]] = []
                for item in grouped.get(parent_id, []):
                    child_id = item.get("id")
                    if not isinstance(child_id, str) or not child_id:
                        continue
                    running = (
                        child_id in active if active is not None else _session_is_running(item)
                    )
                    children.append(_subagent_info_from_session(item, running=running))
                if children:
                    children.sort(key=lambda child: child.get("started_at") or "", reverse=True)
                    found[parent_id] = _subagent_summary_of(children)
            return found
        except Exception as exc:  # noqa: BLE001 - read model falls back to sqlite
            log.debug("opencode subagent HTTP read failed: %s", exc)
            return subagent_summaries_from_db(ids, path=self.opencode_db)

    async def list_session_jobs(self, session_id: str) -> list[dict[str, Any]]:
        """T1376: opencode background jobs owned by ``session_id`` (read-only).

        ``GET /api/experimental/job?sessionID=…&descendants=true`` returns both
        subagent runs (``kind="subagent"``) and real background jobs; the former
        are excluded here because they belong to ``subagent_summaries``. If the
        HTTP service is unreachable the same read falls back to the sqlite
        ``job`` table (``kind != 'subagent'``).
        """
        if not isinstance(session_id, str) or not session_id:
            return []
        try:
            raw = await self._request(
                "GET",
                f"/api/experimental/job?sessionID={quote(session_id, safe='')}&descendants=true",
            )
            data = raw.get("data") if isinstance(raw, Mapping) else raw
            if not isinstance(data, list):
                data = []
            jobs: list[dict[str, Any]] = []
            for job in data:
                if not isinstance(job, Mapping):
                    continue
                if job.get("kind") == "subagent":
                    continue
                job_id = job.get("id")
                if not isinstance(job_id, str) or not job_id:
                    continue
                time_block = job.get("time") if isinstance(job.get("time"), Mapping) else {}
                title = job.get("command")
                if not isinstance(title, str) or not title.strip():
                    title = job.get("title") if isinstance(job.get("title"), str) else None
                if (not isinstance(title, str) or not title.strip()) and isinstance(
                    job.get("description"), str
                ):
                    title = str(job.get("description"))
                session = job.get("sessionID")
                jobs.append(
                    _job_row(
                        job_id=job_id,
                        session=str(session) if isinstance(session, str) and session else None,
                        command=title.strip() if isinstance(title, str) and title.strip() else None,
                        kind=str(job.get("kind")) if isinstance(job.get("kind"), str) else None,
                        status=job.get("status"),
                        started=time_block.get("started"),
                    )
                )
            jobs.sort(key=lambda row: row.get("started_at") or "", reverse=True)
            return jobs
        except Exception as exc:  # noqa: BLE001 - read model falls back to sqlite
            log.debug("opencode job HTTP read failed: %s", exc)
            return list_jobs_from_db(session_id, path=self.opencode_db)

    async def cancel_session_job(self, job_id: str) -> dict[str, Any]:
        """T1376: cancel one opencode background job (real HTTP cancel call).

        ``POST /api/experimental/job/{id}/cancel`` — opencode interrupts the work
        the job started; cancelling an already-finished job is a documented no-op
        (204). A failed request raises, so the daemon returns an error instead of
        reporting a fake success.
        """
        await self._request("POST", f"/api/experimental/job/{quote(job_id, safe='')}/cancel")
        return {"ok": True, "job_id": job_id, "status": "cancelled"}

    async def prompt(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: Any = None,
        delivery: str | None = None,
        queue: bool = False,
        priority: bool = False,
        author: dict[str, Any] | None = None,
    ) -> str:
        # `delivery`/`queue`/`priority` are the same §36 values core takes. The
        # opencode HTTP API has one way to accept a mid-turn prompt (the service
        # queues it), so the values are accepted and the service decides; no
        # steer receipt is invented for the client.
        #
        # T1224: `author` is who opened this turn (T816/T847, `capability:
        # prompt.author`). opencode's own `permission.asked` never says who asked
        # — it is a per-process dialog with no turn identity in it — so the
        # adapter keeps the identity the daemon handed it and echoes it on the
        # ask (contract §25 `PermissionRequest.author`). Naming the kwarg is the
        # capability declaration (`AdapterServer.capabilities_for_wire` →
        # `declares(prompt, "author")`), which is what makes the daemon send it.
        raw = await self._request("POST", f"/api/session/{session_id}/prompt", {"text": text})
        payload = (
            raw.get("data")
            if isinstance(raw, Mapping) and isinstance(raw.get("data"), Mapping)
            else raw
        )
        message_id = payload.get("id") if isinstance(payload, Mapping) else None
        if not isinstance(message_id, str) or not message_id:
            raise RuntimeError("opencode prompt returned no message id")
        self._prompted.add(session_id)
        self._queue_author(session_id, author)
        # opencode's `/api/event` stream never carries the user's prompt, and the
        # assistant's reasoning can arrive before any history refresh. Emit the
        # user message from the prompt result so it is on screen *before* the
        # stream starts (no "reasoning first, sent message later" gap).
        # T1154: carry the same author the turn's ask echoes, from the same
        # `mapping.message_author` conversion (unknown when the daemon named none).
        user_part = Part(id=f"{message_id}:text:0", message_id=message_id, type="text", text=text)
        await self.emit(
            "message.created",
            session_id,
            {
                "message": {
                    "id": message_id,
                    "session": session_id,
                    "role": "user",
                    "author": mapping.message_author(author).model_dump(mode="json"),
                }
            },
        )
        await self.emit(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": user_part.model_dump(mode="json")},
        )
        self.track_session(session_id, message_id=message_id)
        await self.emit("turn.started", session_id, {"message_id": message_id})
        return message_id

    async def abort(self, session_id: str) -> None:
        await self._request("POST", f"/api/session/{session_id}/interrupt")

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        *,
        scope: str = "once",
        tool: str | None = None,
        by: str | None = None,
    ) -> dict[str, Any]:
        session_id = self._permission_sessions.get(request_id)
        if not session_id:
            known = self._externally_resolved.get(request_id)
            if known is not None:
                # T1225: opencode already settled this ask outside Nini (its TUI
                # answered it and `permission.replied` closed the card). A late
                # click must neither POST an expired reply nor claim its own
                # verdict; report what opencode actually decided.
                return {
                    "ok": True,
                    "request_id": request_id,
                    "decision": known["decision"],
                    "by": known["by"],
                    "scope": known["scope"],
                    **({"tool": known["tool"]} if known.get("tool") else {}),
                    "resolved": True,
                    "noop": True,
                }
            return {"ok": False}
        allowed = decision == "allow"
        tool = self._permission_tools.get(request_id) or tool
        reply = _permission_reply_value(decision, scope)
        # Nini advertises only `once` in `scope_options`, but the contract (§23)
        # still lets a caller ask for `session`; that maps to opencode's `always`.
        effective_scope = "session" if allowed and scope == "session" else "once"
        self._remember_local_reply(request_id)
        try:
            await self._request(
                "POST",
                f"/api/session/{session_id}/permission/{request_id}/reply",
                {"decision": reply},
            )
        except RuntimeError as exc:
            if not _permission_not_found(exc):
                self._locally_replied.discard(request_id)
                raise
            # T1225: the SSE frame was missed (or the TUI answered just before
            # this click): opencode answers `404 PermissionNotFoundError` for a
            # request that no longer exists. That is settled, not a server
            # error — drop the local mapping and return the idempotent answer.
            self._permission_sessions.pop(request_id, None)
            self._permission_tools.pop(request_id, None)
            log.info(
                "opencode-http: permission %s on session %s was already settled by opencode",
                request_id,
                session_id,
            )
            return {
                "ok": True,
                "request_id": request_id,
                "resolved": True,
                "noop": True,
            }
        self._permission_sessions.pop(request_id, None)
        self._permission_tools.pop(request_id, None)
        # T1210: the card in Nini only closes on `permission.resolved`; the
        # adapter used to send the reply to opencode and tell Nini nothing.
        resolved: dict[str, Any] = {
            "request_id": request_id,
            "decision": "allow" if allowed else "deny",
            "by": by or "cli",
            "scope": effective_scope,
        }
        if tool:
            resolved["tool"] = tool
        await self.emit("permission.resolved", session_id, resolved)
        return {"ok": True}

    def _remember_local_reply(self, request_id: str) -> None:
        """Bound the set of self-answered ids whose SSE echo must be ignored."""
        if len(self._locally_replied) >= 256:
            self._locally_replied.pop()
        self._locally_replied.add(request_id)

    def _remember_external_resolution(self, request_id: str, known: dict[str, Any]) -> None:
        """Bound the late-click memory so a long-lived adapter cannot grow forever."""
        if len(self._externally_resolved) >= 256:
            self._externally_resolved.pop(next(iter(self._externally_resolved)))
        self._externally_resolved[request_id] = known

    # ----------------------------------------------------- decision cards (T1361)
    def _remember_question(self, meta: dict[str, Any]) -> None:
        request_id = meta["id"]
        self._questions.pop(request_id, None)
        self._questions[request_id] = meta
        while len(self._questions) > QUESTION_INDEX_CAPACITY:
            self._questions.pop(next(iter(self._questions)))

    def _remember_resolved_question(self, row: dict[str, Any]) -> None:
        request_id = str(row.get("id") or "")
        if not request_id:
            return
        self._resolved_questions.pop(request_id, None)
        self._resolved_questions[request_id] = dict(row)
        while len(self._resolved_questions) > QUESTION_INDEX_CAPACITY:
            self._resolved_questions.pop(next(iter(self._resolved_questions)))

    def _remember_local_question_reply(self, form_id: str) -> None:
        if len(self._local_question_replies) >= QUESTION_INDEX_CAPACITY:
            self._local_question_replies.pop()
        self._local_question_replies.add(form_id)

    def _note_message(self, message_id: str) -> None:
        if not message_id:
            return
        self._messages_created.pop(message_id, None)
        self._messages_created[message_id] = None
        while len(self._messages_created) > QUESTION_MESSAGE_CAPACITY:
            self._messages_created.pop(next(iter(self._messages_created)))

    def _message_known(self, message_id: str) -> bool:
        return bool(message_id) and message_id in self._messages_created

    def _question_row(
        self,
        card: Mapping[str, Any],
        answers: list[list[str]],
        by: str,
        *,
        status: str = "resolved",
        reason: str | None = None,
    ) -> dict[str, Any]:
        request = card.get("request") if isinstance(card.get("request"), Mapping) else {}
        return {
            "id": request.get("id") or card.get("id"),
            "session": request.get("session") or card.get("session"),
            "tool_call_id": request.get("tool_call_id"),
            "created_at": request.get("created_at"),
            "expires_at": request.get("expires_at"),
            "questions": request.get("questions") or [],
            "status": status,
            "answers": answers,
            "by": by,
            "reason": reason,
        }

    def _hydrate_question(
        self, item: Mapping[str, Any], session_hint: str | None = None
    ) -> dict[str, Any] | None:
        """Store one fetched form as pending meta (no events, idempotent).

        Used by `list_questions` and by `resolve_question` when the card was not
        seen on SSE (adapter restart): a later resolve can still answer it.
        """
        form_id = str(item.get("form_id") or "")
        if not form_id or form_id in self._resolved_questions:
            return None
        if form_id in self._local_question_replies:
            return None
        existing = self._questions.get(form_id)
        if existing is not None:
            return existing
        session_id = item.get("session") or session_hint
        if not isinstance(session_id, str) or not session_id:
            return None
        request = dict(item.get("request") or {})
        request["session"] = session_id
        author = self._turn_author(session_id)
        if author is not None and "author" not in request:
            request["author"] = dict(author)
        message_id = item.get("message_id") or f"msg_question_{form_id}"
        tool_call_id = item.get("tool_call_id")
        part_id = (
            f"{message_id}:tool:{tool_call_id}" if tool_call_id else f"{message_id}:tool:question"
        )
        meta = {
            "id": form_id,
            "session": session_id,
            "request": request,
            "fields": list(item.get("fields") or []),
            "tool_call_id": tool_call_id,
            "message_id": message_id,
            "part_id": part_id,
            "created_at": request.get("created_at"),
        }
        self._remember_question(meta)
        return meta

    async def _fetch_question_forms(self, session_id: str | None = None) -> list[dict[str, Any]]:
        if session_id:
            raw = await self._request("GET", f"/api/session/{session_id}/form")
        else:
            raw = await self._request("GET", "/api/form")
        items = raw.get("data") if isinstance(raw, Mapping) else raw
        if not isinstance(items, list):
            return []
        forms: list[dict[str, Any]] = []
        for form in items:
            if not isinstance(form, Mapping):
                continue
            item = _form_question(
                form,
                created=_form_created_ms(form),
                workspace=self.workspace,
                session_hint=session_id,
            )
            if item is not None:
                forms.append(item)
        return forms

    def _question_public_row(self, meta: Mapping[str, Any]) -> dict[str, Any]:
        request = meta.get("request") if isinstance(meta.get("request"), Mapping) else {}
        row = dict(request)
        row["session"] = request.get("session") or meta.get("session")
        row.setdefault("questions", [])
        return row

    async def list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        """T1361: pending decision cards from opencode's form endpoints (§40).

        `GET /api/session/{sid}/form` (or `GET /api/form` when unscoped) lists the
        opencode forms; only ``metadata.kind == "question"`` forms become cards.
        Local pending cards / the author echoed on SSE are reused when known,
        and fetched forms are hydrated into ``self._questions`` so a resolve
        after an adapter restart still works (author absent → fail-closed).
        An HTTP failure falls back to the locally pending rows instead of
        failing the request.
        """
        rows: dict[str, dict[str, Any]] = {}
        try:
            items: list[dict[str, Any]] | None = await self._fetch_question_forms(session_id)
        except Exception:  # noqa: BLE001 - a list failure must not kill the card path
            log.warning(
                "opencode-http: listing decision-card forms failed (session=%s)", session_id
            )
            items = None
        if items is not None:
            for item in items:
                meta = self._hydrate_question(item, session_id)
                if meta is None:
                    continue
                if session_id is not None and meta.get("session") != session_id:
                    continue
                rows[str(meta["id"])] = self._question_public_row(meta)
        else:
            for meta in list(self._questions.values()):
                if session_id is not None and meta.get("session") != session_id:
                    continue
                rows[str(meta["id"])] = self._question_public_row(meta)
        return sorted(rows.values(), key=lambda row: str(row.get("created_at") or ""))

    async def _emit_question_tool_result(
        self, card: Mapping[str, Any], *, status: str, output: Any
    ) -> None:
        message_id = card.get("message_id")
        part_id = card.get("part_id")
        if not isinstance(message_id, str) or not isinstance(part_id, str):
            return
        await self.emit(
            "tool.result",
            card.get("session"),
            {
                "message_id": message_id,
                "part_id": part_id,
                "status": status,
                "output": output,
            },
        )

    async def _form_detail(self, session_id: str, form_id: str) -> Mapping[str, Any]:
        raw = await self._request("GET", f"/api/session/{session_id}/form/{form_id}")
        if isinstance(raw, Mapping) and isinstance(raw.get("data"), Mapping):
            return raw["data"]
        return raw if isinstance(raw, Mapping) else {}

    async def _settled_question_row(self, card: dict[str, Any], by: str) -> dict[str, Any]:
        """A `409 FormAlreadySettledError` reply: report what opencode stored.

        Do not overwrite the answer and do not emit a duplicate
        `question.resolved`; the SSE frame (or an earlier answer) already owns
        the announcement. The stored ``state.answer`` is mapped back to Nini's
        label lists for the response row.
        """
        request_id = str(card["id"])
        session_id = str(card["session"])
        self._questions.pop(request_id, None)
        detail: Mapping[str, Any] = {}
        try:
            detail = await self._form_detail(session_id, request_id)
        except Exception:  # noqa: BLE001 - best-effort read of the settled state
            log.warning(
                "opencode-http: could not read settled form %s on session %s",
                request_id,
                session_id,
            )
        state = detail.get("state") if isinstance(detail.get("state"), Mapping) else {}
        raw_answer = state.get("answer") if "answer" in state else detail.get("answer")
        answers = _nini_answers(card.get("fields") or [], raw_answer)
        stored_by = state.get("by") if state.get("by") in {"cli", "web", "mobile"} else None
        row = self._question_row(card, answers, stored_by or by, status="resolved", reason=None)
        self._remember_resolved_question(row)
        return row

    async def _withdraw_question(
        self, card: dict[str, Any], by: str, reason: str | None
    ) -> dict[str, Any]:
        """Close a card without an answer (`reason="no_channel"` etc.)."""
        request_id = str(card["id"])
        session_id = str(card["session"])
        empty = [[] for _ in card.get("fields") or []]
        self._remember_local_question_reply(request_id)
        try:
            await self._request(
                "DELETE",
                f"/api/session/{session_id}/form/{request_id}?message={quote(str(reason or ''))}",
            )
        except RuntimeError as exc:
            if _form_not_found(exc):
                self._local_question_replies.discard(request_id)
                self._questions.pop(request_id, None)
                raise KeyError(request_id) from None
            self._local_question_replies.discard(request_id)
            raise
        self._questions.pop(request_id, None)
        row = self._question_row(card, empty, by, status="expired", reason=reason)
        self._remember_resolved_question(row)
        await self.emit(
            "question.resolved",
            session_id,
            {
                "request_id": request_id,
                "answers": empty,
                "by": by,
                "tool_call_id": card.get("tool_call_id"),
                "reason": reason,
            },
        )
        await self._emit_question_tool_result(
            card, status="completed", output={"answers": empty, "reason": reason}
        )
        return row

    async def resolve_question(
        self,
        request_id: str,
        answers: Any,
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """T1361: deliver one decision-card answer to opencode's forms API.

        A pending card known from SSE is answered directly; otherwise the pending
        forms are refreshed over HTTP (adapter restart / missed frame). Unknown
        ids raise ``KeyError`` — the adapter not-found sentinel the daemon maps
        to ``404 unknown_question``. A card opencode already settled (409) is
        reported from its stored state instead of overwriting the first answer.
        """
        card = self._questions.get(request_id)
        if card is None and request_id not in self._resolved_questions:
            try:
                items = await self._fetch_question_forms(None)
            except Exception:  # noqa: BLE001 - refresh is best-effort
                log.warning("opencode-http: could not refresh forms for %s", request_id)
                items = []
            for item in items:
                self._hydrate_question(item)
            card = self._questions.get(request_id)
        if card is None:
            known = self._resolved_questions.get(request_id)
            if known is not None:
                return dict(known)
            raise KeyError(request_id)
        if reason is not None:
            return await self._withdraw_question(card, by, reason)
        session_id = str(card["session"])
        fields = card.get("fields") or []
        mapped, normalized = _opencode_form_answer(fields, answers)
        self._remember_local_question_reply(request_id)
        try:
            await self._request(
                "POST",
                f"/api/session/{session_id}/form/{request_id}/reply",
                {"answer": mapped},
            )
        except RuntimeError as exc:
            if _form_not_found(exc):
                self._local_question_replies.discard(request_id)
                self._questions.pop(request_id, None)
                raise KeyError(request_id) from None
            if _form_already_settled(exc):
                return await self._settled_question_row(card, by)
            self._local_question_replies.discard(request_id)
            raise
        self._questions.pop(request_id, None)
        row = self._question_row(card, normalized, by, status="resolved", reason=None)
        self._remember_resolved_question(row)
        await self.emit(
            "question.resolved",
            session_id,
            {
                "request_id": request_id,
                "answers": normalized,
                "by": by,
                "tool_call_id": card.get("tool_call_id"),
                "reason": None,
            },
        )
        await self._emit_question_tool_result(
            card, status="completed", output={"answers": normalized}
        )
        return row

    async def _form_created(
        self, session_id: str, data: Mapping[str, Any], event: Mapping[str, Any]
    ) -> None:
        """opencode `form.created` → synthetic assistant tool part + question card."""
        form = data.get("form")
        item = _form_question(
            form,
            created=event.get("created"),
            workspace=self.workspace,
            session_hint=session_id,
        )
        if item is None:
            return
        form_id = str(item["form_id"])
        if (
            form_id in self._questions
            or form_id in self._local_question_replies
            or form_id in self._resolved_questions
        ):
            return
        session = str(item.get("session") or session_id)
        request = dict(item["request"])
        author = self._turn_author(session)
        if author is not None:
            request["author"] = dict(author)
        message_id = item.get("message_id") or f"msg_question_{form_id}"
        tool_call_id = item.get("tool_call_id")
        part_id = (
            f"{message_id}:tool:{tool_call_id}" if tool_call_id else f"{message_id}:tool:question"
        )
        meta = {
            "id": form_id,
            "session": session,
            "request": request,
            "fields": list(item.get("fields") or []),
            "tool_call_id": tool_call_id,
            "message_id": message_id,
            "part_id": part_id,
            "created_at": request.get("created_at"),
        }
        self._remember_question(meta)
        if not self._message_known(message_id):
            self._note_message(message_id)
            await self.emit(
                "message.created",
                session,
                {"message": {"id": message_id, "session": session, "role": "assistant"}},
            )
        input_data: dict[str, Any] = {"questions": request.get("questions") or []}
        part = Part(
            id=part_id,
            message_id=message_id,
            type="tool",
            tool=_tool_ref("question", tool_call_id),
            state={"status": "pending", "input": input_data},
        )
        await self.emit(
            "part.updated",
            session,
            {"message_id": message_id, "part": part.model_dump(mode="json")},
        )
        tool_call: dict[str, Any] = {
            "message_id": message_id,
            "part_id": part_id,
            "tool": "question",
            "input": input_data,
        }
        if tool_call_id:
            tool_call["call_id"] = tool_call_id
        await self.emit("tool.call", session, tool_call)
        await self.emit("question.requested", session, {"request": request})

    async def _external_form_reply(self, session_id: str, data: Mapping[str, Any]) -> None:
        """opencode `form.replied` → close a Nini card answered outside Nini."""
        form_id = data.get("id") or data.get("formID") or data.get("form_id")
        if not isinstance(form_id, str) or not form_id:
            return
        if form_id in self._local_question_replies:
            self._local_question_replies.discard(form_id)
            return
        card = self._questions.pop(form_id, None)
        if card is None:
            return
        answers = _nini_answers(card.get("fields") or [], data.get("answer"))
        session = str(card.get("session") or session_id)
        # OpenCode's own TUI/desktop is a human CLI-like decider; QuestionBy has
        # no `external` literal (contract §40).
        row = self._question_row(card, answers, "cli", status="resolved", reason=None)
        self._remember_resolved_question(row)
        await self.emit(
            "question.resolved",
            session,
            {
                "request_id": form_id,
                "answers": answers,
                "by": "cli",
                "tool_call_id": card.get("tool_call_id"),
                "reason": None,
            },
        )
        await self._emit_question_tool_result(card, status="completed", output={"answers": answers})

    async def _external_form_cancel(self, session_id: str, data: Mapping[str, Any]) -> None:
        """opencode `form.cancelled` → close the card as system/aborted."""
        form_id = data.get("id") or data.get("formID") or data.get("form_id")
        if not isinstance(form_id, str) or not form_id:
            return
        if form_id in self._local_question_replies:
            self._local_question_replies.discard(form_id)
            return
        card = self._questions.pop(form_id, None)
        if card is None:
            return
        answers = [[] for _ in card.get("fields") or []]
        session = str(card.get("session") or session_id)
        row = self._question_row(card, answers, "system", status="expired", reason="aborted")
        self._remember_resolved_question(row)
        await self.emit(
            "question.resolved",
            session,
            {
                "request_id": form_id,
                "answers": answers,
                "by": "system",
                "tool_call_id": card.get("tool_call_id"),
                "reason": "aborted",
            },
        )
        await self._emit_question_tool_result(card, status="error", output={"reason": "aborted"})

    # ------------------------------------------------------------ turn author
    def _queue_author(self, session_id: str, author: Any) -> None:
        """Remember who opened the turn this ``prompt`` is about to start.

        ``None`` is queued as a real entry: a prompt nobody attributed still
        owes a turn, and the FIFO has to stay aligned with the turns whose
        ends pop it.
        """
        entry = dict(author) if isinstance(author, Mapping) else None
        self._turn_authors.setdefault(session_id, []).append(entry)

    def _turn_author(self, session_id: str) -> dict[str, Any] | None:
        """The initiator of the turn running now, or ``None`` when unknown.

        An external (TUI) turn is never attributed: nobody handed the adapter an
        identity for it, so its asks stay unprefixed by any queued prompt's
        author — T1109's fail-closed answer.
        """
        if session_id in self._external_turns:
            return None
        queue = self._turn_authors.get(session_id)
        return queue[0] if queue else None

    def _end_turn_author(self, session_id: str) -> bool:
        """Drop the author of the turn that just ended (``False`` if none owed)."""
        queue = self._turn_authors.get(session_id)
        if not queue:
            return False
        queue.pop(0)
        if not queue:
            self._turn_authors.pop(session_id, None)
        return True

    def _clear_turn_authors(self, session_id: str) -> None:
        """Forget every owed author: an external turn's asks carry none of them."""
        self._turn_authors.pop(session_id, None)

    # -------------------------------------------------------------------- SSE
    #: How often the reverse direction is polled (opencode TUI → Nini).
    FOLLOW_INTERVAL = 1.0
    #: Only the conversations a client actually opened are followed, and only for
    #: this long after the last touch — polling hundreds of sessions would hammer
    #: opencode's sqlite for no one's benefit.
    FOLLOW_TTL = 900.0
    FOLLOW_MAX = 8

    def track_session(self, session_id: str, *, message_id: str | None = None) -> None:
        """Start (or refresh) following one conversation for the reverse direction."""
        if not isinstance(session_id, str) or not session_id:
            return
        self._followed_at[session_id] = time.time()
        if session_id not in self._followed:
            found = latest_user_message(session_id)
            self._followed[session_id] = found[0] if found else (message_id or "")
        if len(self._followed_at) > self.FOLLOW_MAX:
            oldest = min(self._followed_at, key=self._followed_at.get)
            self._followed_at.pop(oldest, None)
            self._followed.pop(oldest, None)

    async def follow_user_input(self) -> None:
        """Report a prompt typed in opencode's own TUI within ~1 s.

        The SSE feed has no user messages, and the turn-start mirror only fires
        once the turn actually starts (opencode can sit on a queued prompt), so a
        short poll of the sqlite mirror is what makes the conversation
        bidirectional in real time. Only tracked sessions are read.
        """
        while True:
            await asyncio.sleep(self.FOLLOW_INTERVAL)
            now = time.time()
            for session_id in list(self._followed):
                if now - self._followed_at.get(session_id, 0) > self.FOLLOW_TTL:
                    self._followed.pop(session_id, None)
                    self._followed_at.pop(session_id, None)
                    continue
                found = latest_user_message(session_id)
                if found is None:
                    continue
                message_id, text = found
                if self._followed.get(session_id) == message_id:
                    continue
                self._followed[session_id] = message_id
                await self._emit_user(session_id, message_id, text)

    async def _emit_user(self, session_id: str, message_id: str, text: str) -> None:
        part = Part(id=f"{message_id}:text:0", message_id=message_id, type="text", text=text)
        await self.emit(
            "message.created",
            session_id,
            {"message": {"id": message_id, "session": session_id, "role": "user"}},
        )
        await self.emit(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": part.model_dump(mode="json")},
        )

    async def run_events(self) -> None:
        """Subscribe to the service's `/api/event` and translate to Nini frames."""
        if self.service is None:
            return
        log.info("opencode-http: mirroring %s", self.service.url)
        follower = asyncio.create_task(self.follow_user_input())
        try:
            async for event in EventStream(self.service).events():
                try:
                    await self.on_event(event)
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001 - one bad frame never kills the link
                    log.debug("opencode-http event failed", exc_info=True)
        finally:
            follower.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await follower

    async def on_event(self, event: Mapping[str, Any]) -> None:
        kind = event.get("type")
        if not isinstance(kind, str):
            return
        data = event.get("data")
        if not isinstance(data, Mapping):
            data = {}
        session_id = _event_session(data)
        if not session_id:
            return
        if kind == "session.text.delta":
            await self._delta(session_id, data, "text")
        elif kind == "session.reasoning.delta":
            await self._delta(session_id, data, "reasoning")
        elif kind == "session.tool.input.started":
            await self._tool_started(session_id, data)
        elif kind == "session.tool.input.ended":
            await self._tool_input(session_id, data)
        elif kind == "session.tool.called":
            await self._tool_called(session_id, data)
        elif kind == "session.tool.success":
            await self._tool_finished(session_id, data, ok=True)
        elif kind == "session.tool.failed":
            await self._tool_finished(session_id, data, ok=False)
        elif kind == "session.execution.started":
            if session_id in self._prompted or self._turn_authors.get(session_id):
                # T1224: this turn is one of ours — a prompt just sent, or one
                # opencode queued behind the previous turn (§36 `prompt.queue`)
                # and only now opened. The head of the FIFO is its initiator.
                self._prompted.add(session_id)
                self._external_turns.discard(session_id)
            else:
                # An external TUI turn: nobody handed us an initiator for it. Its
                # asks must carry none, and any author still owed from an earlier
                # turn is stale (T1109's fail-closed answer).
                self._external_turns.add(session_id)
                self._clear_turn_authors(session_id)
                await self._external_user(session_id)
                await self.emit("turn.started", session_id, {"message_id": None})
        elif kind in (
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.idle",
        ):
            if session_id in self._external_turns:
                # The TUI turn is over; a Nini prompt queued behind it still
                # owns its author entry for the turn it is about to open.
                self._external_turns.discard(session_id)
            elif session_id in self._prompted:
                # A Nini prompt's turn ended: its author must not outlive it.
                self._prompted.discard(session_id)
                self._end_turn_author(session_id)
            await self.emit("turn.finished", session_id, {"reason": "completed"})
        elif kind == "permission.asked":
            await self._permission(session_id, data)
        elif kind == "permission.replied":
            await self._external_permission_reply(session_id, data)
        elif kind == "form.created":
            await self._form_created(session_id, data, event)
        elif kind == "form.replied":
            await self._external_form_reply(session_id, data)
        elif kind == "form.cancelled":
            await self._external_form_cancel(session_id, data)

    def _live_message_id(self, data: Mapping[str, Any]) -> str:
        raw = data.get("assistantMessageID") or data.get("assistant_message_id")
        return raw if isinstance(raw, str) and raw else "live"

    async def _ensure_live_message(self, session_id: str, message_id: str) -> None:
        """Open the assistant message a live part belongs to, once.

        T1372: a tool frame can be the first frame of a step (or the reasoning
        delta before it), so every live part path shares this single guard.
        """
        if self._message_known(message_id):
            return
        self._note_message(message_id)
        await self.emit(
            "message.created",
            session_id,
            {"message": {"id": message_id, "session": session_id, "role": "assistant"}},
        )

    # ------------------------------------------- T1372 live tool frames
    # opencode's SSE publishes `session.tool.*` (input streaming, called,
    # success/failed). Dropping them left a live turn as reasoning-only messages
    # -> `summaryRun.calls === 0` -> `ToolRunRow` painted every `思考` mark
    # unfolded until a reload. These map to the same tool part shape `message_of`
    # builds for history: same id, same `{name, call_id}` ref.
    async def _tool_started(self, session_id: str, data: Mapping[str, Any]) -> None:
        call_id = data.get("id")
        if not isinstance(call_id, str) or not call_id:
            return
        message_id = self._live_message_id(data)
        await self._ensure_live_message(session_id, message_id)
        key = (session_id, message_id, call_id)
        if key in self._tools:
            return
        raw_name = data.get("name")
        name = raw_name.strip() if isinstance(raw_name, str) and raw_name.strip() else "tool"
        part = Part(
            id=f"{message_id}:tool:{call_id}",
            message_id=message_id,
            type="tool",
            tool=_tool_ref(name, call_id),
            state={"status": "pending"},
        )
        self._tools[key] = part
        await self.emit(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": part.model_dump(mode="json")},
        )

    async def _tool_input(self, session_id: str, data: Mapping[str, Any]) -> None:
        call_id = data.get("id")
        if not isinstance(call_id, str) or not call_id:
            return
        message_id = self._live_message_id(data)
        part = self._tools.get((session_id, message_id, call_id))
        if part is None:
            return
        text = data.get("text")
        if not isinstance(text, str) or not text.strip():
            return
        try:
            value: Any = json.loads(text)
        except ValueError:
            value = text
        state = dict(part.state or {})
        state["input"] = value
        part.state = state
        await self.emit(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": part.model_dump(mode="json")},
        )

    async def _tool_called(self, session_id: str, data: Mapping[str, Any]) -> None:
        call_id = data.get("id")
        if not isinstance(call_id, str) or not call_id:
            return
        message_id = self._live_message_id(data)
        await self._ensure_live_message(session_id, message_id)
        key = (session_id, message_id, call_id)
        part = self._tools.get(key)
        if part is None:
            raw_name = data.get("name")
            name = raw_name.strip() if isinstance(raw_name, str) and raw_name.strip() else "tool"
            part = Part(
                id=f"{message_id}:tool:{call_id}",
                message_id=message_id,
                type="tool",
                tool=_tool_ref(name, call_id),
                state={"status": "running"},
            )
            self._tools[key] = part
        state = dict(part.state or {})
        state["status"] = "running"
        if data.get("input") is not None:
            state["input"] = data.get("input")
        part.state = state
        await self.emit(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": part.model_dump(mode="json")},
        )
        tool_name = part.tool.get("name") if isinstance(part.tool, Mapping) else part.tool
        payload: dict[str, Any] = {
            "message_id": message_id,
            "part_id": part.id,
            "tool": tool_name if isinstance(tool_name, str) and tool_name else "tool",
            "input": state.get("input"),
            "call_id": call_id,
        }
        await self.emit("tool.call", session_id, payload)

    async def _tool_finished(self, session_id: str, data: Mapping[str, Any], *, ok: bool) -> None:
        call_id = data.get("id")
        if not isinstance(call_id, str) or not call_id:
            return
        message_id = self._live_message_id(data)
        key = (session_id, message_id, call_id)
        part = self._tools.pop(key, None)
        if part is None:
            await self._ensure_live_message(session_id, message_id)
            part = Part(
                id=f"{message_id}:tool:{call_id}",
                message_id=message_id,
                type="tool",
                tool=_tool_ref("tool", call_id),
                state={"status": "running"},
            )
        state = dict(part.state or {})
        content = data.get("content")
        error_text = "" if ok else _tool_error_text(data.get("error"))
        if ok:
            state["status"] = "completed"
        else:
            state["status"] = "error"
            if error_text:
                state["error"] = error_text
        if content is not None:
            state["output"] = content
        part.state = state
        await self.emit(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": part.model_dump(mode="json")},
        )
        payload: dict[str, Any] = {
            "message_id": message_id,
            "part_id": part.id,
            "status": "completed" if ok else "failed",
            "output": content if content is not None else state.get("output"),
        }
        if error_text:
            payload["error"] = error_text
        await self.emit("tool.result", session_id, payload)

    async def _delta(self, session_id: str, data: Mapping[str, Any], part_type: str) -> None:
        text = data.get("delta")
        if not isinstance(text, str) or not text:
            return
        raw_id = data.get("assistantMessageID")
        message_id = raw_id if isinstance(raw_id, str) and raw_id else "live"
        ordinal = data.get("ordinal")
        ordinal = (
            int(ordinal)
            if isinstance(ordinal, (int, float)) and not isinstance(ordinal, bool)
            else 0
        )
        key = (session_id, message_id, part_type, ordinal)
        part = self._parts.get(key)
        if part is None:
            part = Part(id=self._id(), message_id=message_id, type=part_type, text="")
            self._parts[key] = part
            self._note_message(message_id)
            await self.emit(
                "message.created",
                session_id,
                {"message": {"id": message_id, "session": session_id, "role": "assistant"}},
            )
            await self.emit(
                "part.updated",
                session_id,
                {"message_id": message_id, "part": part.model_dump(mode="json")},
            )
        part.text = (part.text or "") + text
        await self.emit(
            "part.delta", session_id, {"message_id": message_id, "part_id": part.id, "delta": text}
        )

    async def _external_user(self, session_id: str) -> None:
        found = latest_user_message(session_id)
        if found is None:
            return
        message_id, text = found
        self._followed[session_id] = message_id
        await self._emit_user(session_id, message_id, text)

    async def _permission(self, session_id: str, data: Mapping[str, Any]) -> None:
        request_id = data.get("id") or data.get("requestID")
        if not isinstance(request_id, str) or not request_id:
            return
        self._permission_sessions[request_id] = session_id
        tool, title, message_id, payload = _permission_details(data, workspace=self.workspace)
        self._permission_tools[request_id] = tool
        if self.auto_approve:
            self._remember_local_reply(request_id)
            try:
                await self._request(
                    "POST",
                    f"/api/session/{session_id}/permission/{request_id}/reply",
                    {"decision": _permission_reply_value("allow", "session")},
                )
            except Exception:  # noqa: BLE001 - never kill the feed over a reply
                self._locally_replied.discard(request_id)
                log.warning(
                    "opencode-http: permission auto-approve failed for %s on session %s",
                    request_id,
                    session_id,
                    exc_info=True,
                )
                return
            # B (T1210): an auto-approval must be visible. Without this event and
            # log line the transcript is identical to opencode never asking.
            log.info(
                "opencode-http: auto-approved permission %s (tool=%s) on session %s "
                "on the user's behalf (--auto-approve)",
                request_id,
                tool,
                session_id,
            )
            await self.emit(
                "permission.resolved",
                session_id,
                {
                    "request_id": request_id,
                    "decision": "allow",
                    "by": "policy",
                    "scope": "session",
                    "tool": tool,
                },
            )
            self._permission_sessions.pop(request_id, None)
            self._permission_tools.pop(request_id, None)
            return
        # A (T1210): forward opencode's ask as a Nini approval card.
        # T1224: echo the initiator of the turn that caused this ask (contract §25
        # `PermissionRequest.author`), exactly as the ACP bridge does (T1145). The
        # value is the daemon's `prompt.author` for the owning turn, queued FIFO
        # per session and dropped at the turn's end; an ask whose turn nobody
        # attributed (a TUI turn, an old client, a stale author already cleared)
        # **omits** the key so T1109's fail-closed rule keeps it host-only. The
        # adapter is a courier: "guest-initiated ⇒ host-only" and "host-initiated
        # ⇒ a granted visitor may settle" are `nini_service.approvals`'s answers.
        request: dict[str, Any] = {
            "id": request_id,
            "session": session_id,
            "message_id": message_id,
            "tool": tool,
            "title": title,
            "payload": payload,
            "created_at": utcnow().isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "scope_options": ["once"],
        }
        author = self._turn_author(session_id)
        if author is not None:
            request["author"] = author
        await self.emit("permission.requested", session_id, {"request": request})

    async def _external_permission_reply(self, session_id: str, data: Mapping[str, Any]) -> None:
        """T1225: opencode's `permission.replied` → close the Nini card.

        The shared `/api/event` feed carries a reply made by opencode's own TUI /
        desktop as `permission.replied{sessionID, requestID, reply}` with
        ``reply ∈ once|always|reject`` (opencode 2.4.5 schema). Without this the
        Nini card stayed open forever and a later click posted a reply for an id
        opencode had already dropped. The adapter's own HTTP reply produces the
        same frame, so a locally-sent reply is filtered out by `_locally_replied`.
        """
        request_id = data.get("requestID") or data.get("request_id")
        if not isinstance(request_id, str) or not request_id:
            return
        if request_id in self._locally_replied:
            return
        known_session = self._permission_sessions.get(request_id)
        if not known_session:
            # Unknown to this adapter (or already announced once): never invent a
            # resolution for a card Nini does not hold.
            return
        raw_reply = data.get("reply")
        decision = _OPENCODE_REPLY_DECISIONS.get(raw_reply) if isinstance(raw_reply, str) else None
        if decision is None:
            # A reply vocabulary this adapter does not know: leave the ask
            # pending for the normal resolve path rather than guessing.
            return
        scope = "session" if raw_reply == "always" else "once"
        self._permission_sessions.pop(request_id, None)
        tool = self._permission_tools.pop(request_id, None)
        # T1242: this reply came from a person in opencode's own TUI/desktop,
        # not from Nini's clients and not from the system/policy.
        stored: dict[str, Any] = {"decision": decision, "by": "external", "scope": scope}
        if tool:
            stored["tool"] = tool
        self._remember_external_resolution(request_id, stored)
        log.info(
            "opencode-http: permission %s on session %s was replied to outside Nini "
            "(reply=%s) -> %s/%s",
            request_id,
            known_session,
            raw_reply,
            decision,
            scope,
        )
        resolved: dict[str, Any] = {
            "request_id": request_id,
            "decision": decision,
            "by": "external",
            "scope": scope,
        }
        if tool:
            resolved["tool"] = tool
        await self.emit("permission.resolved", known_session, resolved)


def _permission_not_found(exc: BaseException) -> bool:
    """True when opencode answered `404 PermissionNotFoundError` for a reply.

    Live probe 2026-12-14 on opencode 2.4.5: replying to a settled/missing
    request returns ``HTTP 404`` with
    ``{"_tag":"PermissionNotFoundError","requestID":...,"message":"..."}``.
    """
    text = str(exc)
    return "HTTP 404" in text and "PermissionNotFoundError" in text


def _form_not_found(exc: BaseException) -> bool:
    """True when opencode answered `404 FormNotFoundError` for a form reply."""
    text = str(exc)
    return "HTTP 404" in text and "FormNotFoundError" in text


def _form_already_settled(exc: BaseException) -> bool:
    """True when opencode answered `409 FormAlreadySettledError` for a reply."""
    text = str(exc)
    return "HTTP 409" in text and "FormAlreadySettledError" in text


#: T1225: opencode's ``permission.replied.reply`` → Nini's
#: ``permission.resolved.decision``. opencode 2.4.5 schema
#: ``components.schemas["Permission.Reply"]`` is ``once|always|reject``.
_OPENCODE_REPLY_DECISIONS: dict[str, str] = {
    "once": "allow",
    "always": "allow",
    "reject": "deny",
}


#: T1240: Nini's ``decision`` + ``scope`` → opencode's ``Permission.Reply``
#: (opencode 2.4.5 ``components.schemas["Permission.Reply"]`` is
#: ``once|always|reject``; ``allow``/``deny`` are rejected with HTTP 400
#: ``InvalidRequestError: Expected Permission.Reply``). Contract §23's
#: ``session`` scope maps onto opencode's ``always``; ``once`` and ``turn``
#: both map onto ``once`` (opencode has no turn-scoped reply). Any deny —
#: whatever scope Nini sent — is ``reject``.
def _permission_reply_value(decision: str, scope: str = "once") -> str:
    if decision != "allow":
        return "reject"
    return "always" if scope == "session" else "once"


def _permission_details(
    data: Mapping[str, Any], *, workspace: str | None = None
) -> tuple[str, str, str | None, dict[str, Any]]:
    """Map one opencode ``permission.asked`` payload onto Nini's request shape.

    Two shapes are accepted. The live one (opencode 2.4.5
    ``components.schemas["permission.asked"]``) is
    ``{id, sessionID, action, resources, save?, metadata?, source?, message?}``;
    the pre-T1225 fixture shape was
    ``{permission, patterns, messageID, title}``. The live ``action`` is the
    tool and its ``resources`` describe what the tool wants to touch; a
    ``source.messageID`` names the asking assistant message.
    """
    raw_tool = data.get("action") or data.get("permission") or data.get("tool")
    if isinstance(raw_tool, Mapping):
        raw_tool = raw_tool.get("name") or raw_tool.get("tool")
    tool = raw_tool.strip() if isinstance(raw_tool, str) and raw_tool.strip() else "tool"
    tool = mapping.sanitize_text(tool, workspace) or "tool"
    raw_resources = data.get("resources")
    if raw_resources is None:
        raw_resources = data.get("patterns")
    resources = (
        [str(item) for item in raw_resources if isinstance(item, (str, int, float))]
        if isinstance(raw_resources, list)
        else []
    )
    # T1144: resources/patterns are path-like and become part of the title and
    # payload a guest can see — keep them workspace-relative (never /Users/...).
    resources = [mapping.sanitize_text(item, workspace) for item in resources]
    raw_title = data.get("title")
    if isinstance(raw_title, str) and raw_title.strip():
        title = mapping.sanitize_text(raw_title, workspace)
    elif isinstance(data.get("message"), str) and data["message"].strip():
        title = mapping.sanitize_text(data["message"].strip(), workspace)
    elif resources:
        title = f"Allow {tool}: {', '.join(resources)}?"
    else:
        title = f"Allow {tool}?"
    source = data.get("source")
    raw_message = (
        data.get("messageID")
        or data.get("message_id")
        or data.get("messageId")
        or (source.get("messageID") if isinstance(source, Mapping) else None)
    )
    message_id = raw_message if isinstance(raw_message, str) and raw_message else None
    # T1144: ``metadata`` is opencode's free-form tool input (raw args) — do
    # not forward it to guests; every remaining string is path-sanitized.
    payload = {
        key: mapping.sanitize_public(data[key], workspace)
        for key in (
            "permission",
            "patterns",
            "tool",
            "always",
            "callID",
            "messageID",
            "action",
            "resources",
            "save",
            "source",
            "message",
        )
        if key in data
    }
    if "resources" in payload:
        payload["resources"] = resources
    return tool, title, message_id, payload


def _event_session(data: Mapping[str, Any]) -> str | None:
    for key in ("sessionID", "session_id"):
        value = data.get(key)
        if isinstance(value, str) and value:
            return value
    # T1361: a `form.created` frame nests its Form.Info under `data.form`
    # (`{form: {id, sessionID, title, metadata, fields}}`); `form.replied` /
    # `form.cancelled` carry `sessionID` at the top level.
    form = data.get("form")
    if isinstance(form, Mapping):
        for key in ("sessionID", "session_id"):
            value = form.get(key)
            if isinstance(value, str) and value:
                return value
    durable = data.get("durable")
    if isinstance(durable, Mapping):
        for key in ("aggregateID", "aggregate_id"):
            value = durable.get(key)
            if isinstance(value, str) and value:
                return value
    return None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="nini-opencode-http", description="Nini adapter over opencode's HTTP/SSE API"
    )
    parser.add_argument("--workspace", default=None)
    parser.add_argument(
        "--model",
        default=None,
        help="provider/id used for sessions created without an explicit model",
    )
    parser.add_argument("--name", default="OpenCode (HTTP)")
    parser.add_argument("--version", default="0.1.0")
    permission = parser.add_mutually_exclusive_group()
    permission.add_argument(
        "--auto-approve",
        dest="auto_approve",
        action="store_true",
        default=False,
        help=(
            "answer opencode permission asks automatically on the user's behalf "
            "(publishes permission.resolved{by:policy} and logs each approval)"
        ),
    )
    permission.add_argument(
        "--no-auto-approve",
        dest="auto_approve",
        action="store_false",
        help="forward opencode's asks to Nini as approval cards (the default)",
    )
    parser.add_argument("--verbose", "-v", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    import sys

    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        stream=sys.stderr,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    service = discover()
    if service is None:
        print(
            "opencode service is not registered (~/.local/state/opencode/service.json)",
            file=sys.stderr,
        )
        return 2
    adapter = OpenCodeHttpAdapter(
        service,
        name=args.name,
        version=args.version,
        workspace=args.workspace,
        auto_approve=args.auto_approve,
        model=args.model,
    )
    try:
        asyncio.run(adapter.run_stdio(background=adapter.run_events))
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
