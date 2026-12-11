"""`GET /api/search` — 全文搜索本机会话正文（「联网搜索全部」的服务端）。

Why the daemon and not the browser: the Web console keeps only the conversations
it has loaded in an on-demand local index, so "search everything" has to ask the
machine that holds the whole history. That machine is this daemon, and its store
is the runtime's own database — the same one `/api/sessions` and the ws stream
read (`nini.db` under `$NINI_HOME`).

Scope is therefore structural, not enforced by a filter the caller could bend:
the route takes `q` and `limit` and **nothing else**. There is no `path`, `root`,
`session` or `db` parameter, so a request cannot be aimed at another home,
another OS account's `~/.nini`, or another machine's database; and because the
route lives on the daemon (not in the relay's fan-out), a paired client only
ever searches the daemon it is paired with. Authentication is the daemon-wide
bearer gate (`TokenAuthMiddleware`): the path starts with `/api`, so the
middleware answers 401 before this module runs.

The index (FTS5, trigram) lives in `nini_core.store` next to the schema it
indexes; this module owns the wire shape: the `limit` clamp, the character-safe
snippet, and the camelCase keys the Web client reads.
"""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, Request

from nini_service.errors import bad_request

log = logging.getLogger("nini_service.search")

router = APIRouter(prefix="/api")

#: `limit` is optional; the Web console asks for 25. A page smaller than one hit
#: is useless, and a bigger one buys nothing the client can render.
SEARCH_DEFAULT_LIMIT = 20
SEARCH_MAX_LIMIT = 50

#: Snippet window, in **characters** (never bytes): context on both sides of the
#: hit. A byte slice would cut a CJK codepoint in half and render as mojibake.
SNIPPET_BEFORE = 30
SNIPPET_AFTER = 90

#: Bounded fallback for a runtime without `search_messages` (an adapter that
#: speaks only the contract's 9 methods). Every one of those reads is an RPC, so
#: the scan is capped instead of walking a whole history: newest sessions and
#: newest messages first, and the answer is marked `degraded`.
FALLBACK_SESSIONS = 50
FALLBACK_MESSAGES = 200
FALLBACK_MESSAGE_CAP = 2000


def clamp_limit(value: int | None) -> int:
    """`limit` in `1..SEARCH_MAX_LIMIT`; missing → the default.

    Clamped, never rejected: an old or careless client asking for 1000 gets the
    maximum page, and `0`/negative gets one hit instead of an error.
    """
    if value is None:
        return SEARCH_DEFAULT_LIMIT
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return SEARCH_DEFAULT_LIMIT
    return max(1, min(parsed, SEARCH_MAX_LIMIT))


def snippet(body: str, query: str) -> str:
    """One line of context around the first hit, truncated by characters.

    Newlines collapse to single spaces first (a transcript body is paragraphs;
    a hit row is one line), then the window is cut around the match. The match
    position is looked up case-insensitively because FTS5's trigram tokenizer
    folds case — the stored text may say `Deploy` where the user typed `deploy`.
    """
    text = " ".join(str(body or "").split())
    if not text:
        return ""
    needle = str(query or "").strip()
    index = text.find(needle) if needle else -1
    if index < 0 and needle:
        index = text.lower().find(needle.lower())
    if index < 0:
        index = 0
    start = max(0, index - SNIPPET_BEFORE)
    end = min(len(text), index + max(len(needle), 1) + SNIPPET_AFTER)
    head = "…" if start > 0 else ""
    tail = "…" if end < len(text) else ""
    return f"{head}{text[start:end]}{tail}"


def _hit(row: dict[str, Any], query: str) -> dict[str, Any] | None:
    session = row.get("session")
    message = row.get("message_id")
    if not session or not message:
        # Defensive: an index row without its message cannot be opened by the
        # client, so dropping it beats rendering a dead link.
        return None
    return {
        "sessionId": str(session),
        "messageId": str(message),
        "snippet": snippet(str(row.get("body") or ""), query),
        "score": float(row.get("score") or 0.0),
    }


async def _scan(runtime: Any, query: str, limit: int) -> dict[str, Any]:
    """Contract-only fallback: newest sessions, newest messages, substring test.

    Only reached for a runtime that does not implement `search_messages` (the
    adapter path). Everything is bounded so a search never turns into an
    unbounded RPC fan-out, and the answer says `degraded`.
    """
    needle = query.casefold()
    hits: list[dict[str, Any]] = []
    looked = 0
    try:
        sessions = await runtime.list_sessions(limit=FALLBACK_SESSIONS)
    except Exception as exc:  # noqa: BLE001 - a search must not break the client
        log.info("search fallback could not list sessions: %s", exc)
        return {"items": [], "has_more": False, "degraded": True}
    for session in sessions:
        if len(hits) > limit or looked >= FALLBACK_MESSAGE_CAP:
            break
        session_id = getattr(session, "id", None)
        if not session_id:
            continue
        try:
            messages = await runtime.list_messages(session_id, limit=FALLBACK_MESSAGES)
        except Exception as exc:  # noqa: BLE001 - one bad history must not stop the scan
            log.info("search fallback could not read %s: %s", session_id, exc)
            continue
        for message in reversed(list(messages)):
            looked += 1
            if looked > FALLBACK_MESSAGE_CAP or len(hits) > limit:
                break
            for part in getattr(message, "parts", None) or []:
                text = getattr(part, "text", None)
                if getattr(part, "type", "text") != "text" or not text:
                    continue
                if needle in str(text).casefold():
                    hits.append(
                        {
                            "session": session_id,
                            "message_id": getattr(message, "id", None),
                            "body": str(text),
                            "score": 0.0,
                        }
                    )
                    break
    items = [hit for hit in hits if hit.get("message_id")]
    return {"items": items[:limit], "has_more": len(items) > limit, "degraded": True}


async def search_transcript(runtime: Any, query: str, limit: int) -> dict[str, Any]:
    """One search against whatever runtime this daemon is running.

    `search_messages` is an additive runtime extension; a runtime that lacks it
    (an adapter proxying another agent) is handled by the bounded scan. A store
    that cannot use FTS5 answers with a LIKE scan and tells the caller through
    `degraded`.
    """
    searcher = getattr(runtime, "search_messages", None)
    if callable(searcher):
        result = await searcher(query, limit)
        return {
            "items": list(result.get("items") or []),
            "has_more": bool(result.get("has_more")),
            "degraded": bool(result.get("degraded")),
        }
    return await _scan(runtime, query, limit)


@router.get("/search")
async def search(
    request: Request,
    q: str = "",
    limit: int | None = None,
) -> dict[str, Any]:
    """`{items: [{sessionId, messageId, snippet, score}], hasMore, degraded}`.

    An empty `q` is a `400 invalid_query` (there is nothing to search for, and
    returning every message would be a full-history dump behind a search URL).
    """
    needle = (q or "").strip()
    if not needle:
        raise bad_request("q must not be empty", code="invalid_query")
    capped = clamp_limit(limit)
    result = await search_transcript(request.app.state.runtime, needle, capped)
    items = [item for item in (_hit(row, needle) for row in result["items"]) if item]
    return {
        "items": items[:capped],
        "hasMore": bool(result["has_more"]),
        "degraded": bool(result["degraded"]),
    }


__all__ = [
    "SEARCH_DEFAULT_LIMIT",
    "SEARCH_MAX_LIMIT",
    "clamp_limit",
    "router",
    "search_transcript",
    "snippet",
]
