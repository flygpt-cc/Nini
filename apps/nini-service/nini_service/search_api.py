"""`GET /api/search` — 全文搜索本机会话正文（「联网搜索全部」的服务端）。

Why the daemon and not the browser: the Web console keeps only the conversations
it has loaded in an on-demand local index, so "search everything" has to ask the
machine that holds the whole history. That machine is this daemon, and its store
is the runtime's own database — the same one `/api/sessions` and the ws stream
read (`nini.db` under `$NINI_HOME`).

Scope is therefore structural, not enforced by a filter the caller could bend:
the route takes `q`, `limit` and an opaque `cursor` and **nothing else**. There
is no `path`, `root`, `session` or `db` parameter, so a request cannot be aimed
at another home, another OS account's `~/.nini`, or another machine's database;
and because the route lives on the daemon (not in the relay's fan-out), a paired
client only ever searches the daemon it is paired with. `cursor` is a keyset
token of that same search — it names a position in *this* daemon's index, not a
place to read from — and an unusable one is answered with `restarted: true`
rather than being followed anywhere. Authentication is the daemon-wide bearer
gate (`TokenAuthMiddleware`): the path starts with `/api`, so the middleware
answers 401 before this module runs.

The index (FTS5, trigram) lives in `nini_core.store` next to the schema it
indexes; this module owns the wire shape: the `limit` clamp, the character-safe
snippet, the opaque cursor envelope, and the camelCase keys the Web client reads.
"""

from __future__ import annotations

import base64
import binascii
import inspect
import json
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

#: Version tag inside the opaque cursor envelope. A payload from another format
#: (`v` missing or different) is *not* a cursor of this one: it is reported as
#: `restarted` with `restartReason: "cursor_unreadable"` rather than replayed.
SEARCH_CURSOR_VERSION = 2

#: Why a page did not come from the index, told to the client so it can explain
#: itself instead of just "slow" (T669). The store owns the three `like` reasons;
#: the daemon adds the two it alone can observe.
DEGRADED_CONTRACT_SCAN = "contract_scan"

#: Why a supplied cursor could not be used (the answer is page 1 again). Mirrors
#: the vocabulary of `packages/nini-client-data/src/domain/ports.ts` (§12.2).
RESTART_CURSOR_UNREADABLE = "cursor_unreadable"
RESTART_CURSOR_UNSUPPORTED = "cursor_unsupported"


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


# ------------------------------------------------------------------- the cursor
#: A cursor longer than this is not one of ours (a base64 page key is ~120
#: bytes); refusing it keeps a hostile/huge query parameter from being decoded.
CURSOR_MAX_CHARS = 4096


def encode_cursor(page: Any) -> str | None:
    """The opaque `cursor` for the next page (`None` when the page is the last).

    Opaque by construction: base64url of JSON, versioned (`v`), and built only
    from the keyset the store handed back. The client never parses it — and
    must not, which is what lets the payload grow (a new epoch key, a scoring
    change) without a wire break.
    """
    if not isinstance(page, dict):
        return None
    payload = {"v": SEARCH_CURSOR_VERSION, **page}
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor(raw: str | None) -> tuple[dict[str, Any] | None, str | None]:
    """`(payload, problem)` from a request's `cursor`.

    Three outcomes, deliberately distinct:

    * `(None, None)` — empty/absent. A **normal first page**; nothing restarted.
    * `(payload, None)` — decoded; whether it still *fits* this query and index
      is the store's call (`query` / `mode` / `epoch`).
    * `(None, "cursor_unreadable")` — truncated, hand-edited, from another
      version, or of the wrong shape. The caller must say `restarted`, not
      replay page 1 silently: a client that already rendered rows has to know
      to discard them.
    """
    text = (raw or "").strip()
    if not text:
        return None, None
    if len(text) > CURSOR_MAX_CHARS:
        return None, RESTART_CURSOR_UNREADABLE
    try:
        padded = text + "=" * (-len(text) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
    except (ValueError, binascii.Error, UnicodeError):
        return None, RESTART_CURSOR_UNREADABLE
    if not isinstance(data, dict) or data.get("v") != SEARCH_CURSOR_VERSION:
        return None, RESTART_CURSOR_UNREADABLE
    if not all(isinstance(data.get(key), str) for key in ("query", "mode", "epoch")):
        return None, RESTART_CURSOR_UNREADABLE
    rank = data.get("rank")
    rowid = data.get("rowid")
    if isinstance(rank, bool) or not isinstance(rank, (int, float)):
        return None, RESTART_CURSOR_UNREADABLE
    if isinstance(rowid, bool) or not isinstance(rowid, int):
        return None, RESTART_CURSOR_UNREADABLE
    return {key: data[key] for key in ("query", "mode", "epoch", "rank", "rowid")}, None


def _accepts_cursor(fn: Any) -> bool:
    """Does this `search_messages` have the T669 `cursor` keyword?

    Asked of the signature instead of calling with the keyword and catching
    `TypeError`: a `TypeError` raised *inside* a store would be swallowed as
    "no paging support", which is exactly the kind of silent downgrade this
    round exists to remove.
    """
    try:
        return "cursor" in inspect.signature(fn).parameters
    except (TypeError, ValueError):  # builtins / C callables without a signature
        return False


def _normalise(page: Any) -> dict[str, Any]:
    """A store's page in the one shape the route reads.

    Every field is defaulted, so a store that predates this round (or a double
    in a test) reports "no cursor, nothing restarted" instead of raising a
    `KeyError` out of the route.
    """
    if not isinstance(page, dict):
        return {
            "items": [],
            "has_more": False,
            "degraded": True,
            "degraded_reason": DEGRADED_CONTRACT_SCAN,
            "cursor": None,
            "restarted": False,
            "restart_reason": None,
        }
    return {
        "items": list(page.get("items") or []),
        "has_more": bool(page.get("has_more")),
        "degraded": bool(page.get("degraded")),
        "degraded_reason": page.get("degraded_reason"),
        "cursor": page.get("cursor") if isinstance(page.get("cursor"), dict) else None,
        "restarted": bool(page.get("restarted")),
        "restart_reason": page.get("restart_reason"),
    }


async def _scan(runtime: Any, query: str, limit: int) -> dict[str, Any]:
    """Contract-only fallback: newest sessions, newest messages, substring test.

    Only reached for a runtime that does not implement `search_messages` (the
    adapter path). Everything is bounded so a search never turns into an
    unbounded RPC fan-out, and the answer says `degraded` **and why**
    (`contract_scan`): the caller is told it is looking at a scan, not the
    index, so a `hasMore` with no follow-up cursor reads as "this daemon cannot
    page an adapter's history" rather than as a bug.
    """
    needle = query.casefold()
    hits: list[dict[str, Any]] = []
    looked = 0
    try:
        sessions = await runtime.list_sessions(limit=FALLBACK_SESSIONS)
    except Exception as exc:  # noqa: BLE001 - a search must not break the client
        log.info("search fallback could not list sessions: %s", exc)
        return {
            "items": [],
            "has_more": False,
            "degraded": True,
            "degraded_reason": DEGRADED_CONTRACT_SCAN,
        }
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
    return {
        "items": items[:limit],
        "has_more": len(items) > limit,
        "degraded": True,
        "degraded_reason": DEGRADED_CONTRACT_SCAN,
    }


async def search_transcript(
    runtime: Any,
    query: str,
    limit: int,
    cursor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """One **page** of search against whatever runtime this daemon is running.

    Three runtimes, one answer shape:

    * a store that implements the paged `search_messages(query, limit, *,
      cursor=…)` (this package's sqlite and memory stores) — used directly, so
      the keyset, the epoch check and `restarted` all come from the code that
      owns the SQL. Reached through `runtime.store`, the same guarded way
      `insights_api` reads a runtime's database;
    * a runtime with the older two-argument `search_messages` — answered, but
      it cannot be continued: `cursor` is absent, and a supplied cursor is
      reported as `restarted` / `cursor_unsupported` instead of being ignored;
    * a runtime that only speaks the contract's nine methods — the bounded
      scan, `degraded: true`, `degradedReason: "contract_scan"`.
    """
    store = getattr(runtime, "store", None)
    pager = getattr(store, "search_messages", None)
    if callable(pager) and _accepts_cursor(pager):
        return _normalise(await pager(query, limit, cursor=cursor))

    searcher = getattr(runtime, "search_messages", None)
    if callable(searcher):
        page = _normalise(await searcher(query, limit))
    else:
        page = _normalise(await _scan(runtime, query, limit))
    if cursor is not None:
        page["restarted"] = True
        page["restart_reason"] = RESTART_CURSOR_UNSUPPORTED
    return page


@router.get("/search")
async def search(
    request: Request,
    q: str = "",
    limit: int | None = None,
    cursor: str = "",
) -> dict[str, Any]:
    """`{items, hasMore, degraded, degradedReason, cursor, restarted, restartReason}`.

    An empty `q` is a `400 invalid_query` (there is nothing to search for, and
    returning every message would be a full-history dump behind a search URL).

    Paging is `cursor`-only: hand back the `cursor` of the previous answer and
    the next page resumes strictly after the last hit it returned (keyset on
    `(bm25 rank, parts.rowid)`, or `parts.rowid` on the LIKE path) — never an
    offset. When the cursor cannot be honoured (another query, a rebuilt or
    grown index, a payload that does not decode) the answer is **page 1** with
    `restarted: true` and a `restartReason`, so a client can drop what it has
    rendered instead of stitching two incompatible orderings together.
    """
    needle = (q or "").strip()
    if not needle:
        raise bad_request("q must not be empty", code="invalid_query")
    capped = clamp_limit(limit)
    page_key, cursor_problem = decode_cursor(cursor)
    result = await search_transcript(request.app.state.runtime, needle, capped, cursor=page_key)
    if cursor_problem and not result.get("restarted"):
        result["restarted"] = True
        result["restart_reason"] = cursor_problem
    items = [item for item in (_hit(row, needle) for row in result["items"]) if item]
    body: dict[str, Any] = {
        "items": items[:capped],
        "hasMore": bool(result["has_more"]),
        "degraded": bool(result["degraded"]),
    }
    if result.get("degraded_reason"):
        body["degradedReason"] = str(result["degraded_reason"])
    body["cursor"] = encode_cursor(result.get("cursor")) if result["has_more"] else None
    if result.get("restarted"):
        body["restarted"] = True
        body["restartReason"] = result.get("restart_reason")
    return body


__all__ = [
    "CURSOR_MAX_CHARS",
    "DEGRADED_CONTRACT_SCAN",
    "SEARCH_CURSOR_VERSION",
    "SEARCH_DEFAULT_LIMIT",
    "SEARCH_MAX_LIMIT",
    "clamp_limit",
    "decode_cursor",
    "encode_cursor",
    "router",
    "search_transcript",
    "snippet",
]
