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

The index lives in `nini_core.store` next to the schema it indexes: a trigram
FTS5 table for queries of 3+ characters, plus (T683) a derived **CJK bigram**
table that answers a 2-character query in milliseconds instead of a LIKE scan.
This module owns the wire shape: the `limit` clamp, the character-safe snippet,
the opaque cursor envelope, and the camelCase keys the Web client reads. The
answering path is **not** part of that shape: `/api/info.mode` keeps its three
values (`fts5` / `like` / `null`), and the `bigram` path only ever appears
*inside* the cursor, where it stops one path's keyset from being resumed as
another's.
"""

from __future__ import annotations

import base64
import binascii
import inspect
import json
import logging
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Request
from nini_core import store as _core_store

from nini_service.errors import ApiError, bad_request

log = logging.getLogger("nini_service.search")

router = APIRouter(prefix="/api")

#: `limit` is optional; the Web console asks for 25. A page smaller than one hit
#: is useless, and a bigger one buys nothing the client can render.
SEARCH_DEFAULT_LIMIT = 20
SEARCH_MAX_LIMIT = 50

#: The two answering modes a client sees in `/api/info` (T670). `fts5` means the
#: page came from the daemon's own trigram index; `like` is the honest name for
#: "not index-backed" (a LIKE scan, the in-memory store's substring walk, or a
#: delegated/contract-scan runtime). There is no third value: a daemon without
#: any search reports `mode: null` and `available: false` instead.
#:
#: **`mode` is not an ordering vocabulary.** "Can I page newest-first?" is a
#: separate capability bit (`SEARCH_RECENT_CAPABILITY`), not a third mode and not
#: an `orders` array — one question, one spelling, so a client can never read
#: "available" from `/api/info` and then hit a 404 on a route that is not there.
SEARCH_MODE_FTS5 = "fts5"
SEARCH_MODE_LIKE = "like"

#: Reserved capability string for a **time-ordered** page (`GET /api/search/recent`,
#: T673). The vocabulary entry lives here from T670 on, but the bit is only
#: advertised when the endpoint actually exists — see
#: :func:`search_recent_supported`. Keeping the name in one place is what stops
#: the `/api/info` card and the `/api/search/recent` card from each inventing
#: half of the answer (T670 owns the shape + vocabulary; T673 owns the switch).
SEARCH_RECENT_CAPABILITY = "search.recent"

#: Belt and braces for the reservation above: **T673 flips this to `True` in the
#: same change that routes `GET /api/search/recent`.** Even a runtime that
#: happens to expose a `search_recent` method cannot make `/api/info` promise a
#: route that is not there — the bit needs both gates.
SEARCH_RECENT_ROUTE_READY = True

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

#: `GET /api/search/recent`'s `order`. It is reported rather than assumed so a
#: merge layer can refuse a page its server sorted another way (T673 §5.4:
#: `200` with another order is `unsupported`, not "the newest page").
SEARCH_RECENT_ORDER = "recent"

#: Why a newest-first page **cannot be complete** — the counterpart of
#: `degraded`, which only ever means "answered, but slowly" (T673 §5.2).
#:
#: The boundary is hard and one-directional: `degraded` holds exactly
#: `short_query` / `no_fts5` / `like_fallback`; anything that means "a slice of
#: the answer is missing" is `partial` + one of these. `unavailable` = the store
#: has no `parts` at all (**not** "no hits").
#:
#: There is no `contract_scan` here on purpose: a runtime that could only scan a
#: bounded window does not implement `search_recent` at all, so it answers `404`
#: and never advertises the bit — a half-page of another ordering must not be
#: merged into a time axis (T673 §4.6, last bullet).
PARTIAL_UNAVAILABLE = "unavailable"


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


def _recent_hit(row: dict[str, Any], query: str) -> dict[str, Any] | None:
    """A newest-first hit: `_hit` plus the `createdAt` the merge layer needs.

    Kept separate from :func:`_hit` on purpose: `/api/search`'s wire shape is
    frozen (T674's numbers are measured against it), so the time-ordered page
    adds the field here instead of widening the bm25 hit shape.
    """
    hit = _hit(row, query)
    if hit is None:
        return None
    hit["createdAt"] = str(row.get("created_at") or "")
    return hit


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
    keys = ("query", "mode", "epoch", "rank", "rowid")
    payload: dict[str, Any] = {key: data[key] for key in keys}
    # The trigram page's leading sort key (T682). Optional: a LIKE/bigram cursor
    # has no tier and must keep its old shape, and a pre-tier trigram cursor is
    # *supposed* to reach the store without one so it can restart with
    # `index_changed` instead of being resumed on `(rank, rowid)` alone.
    if "tier" in data:
        tier = data.get("tier")
        if isinstance(tier, bool) or not isinstance(tier, int):
            return None, RESTART_CURSOR_UNREADABLE
        payload["tier"] = int(tier)
    return payload, None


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


def _search_path(runtime: Any) -> tuple[str | None, bool]:
    """`(mode, paged)` for the path `GET /api/search` will actually take (T670).

    Probed from the same attributes :func:`search_transcript` reads, so the
    advertisement and the request cannot drift apart:

    * a store with `search_mode == "fts5"` — an index answers (trigram, plus the
      CJK bigram table for 2-character queries; `mode` still reports `fts5`,
      because it answers "is there an index", not "which one");
    * a store answering `"like"` / `"memory"` — no usable index, but search
      still works (LIKE scan / in-memory substring walk);
    * a store answering `"unavailable"` — no `parts` table: nothing to search;
    * no store at all (adapter / stub runtime) — the page comes from the
      runtime's own `search_messages`, or from the bounded contract scan when
      it has none. Neither is this daemon's index, so the mode is `like`.
    * `paged` is the T669 question: does that implementation accept a cursor?
    """
    store = getattr(runtime, "store", None)
    pager = getattr(store, "search_messages", None)
    if callable(pager):
        state = getattr(store, "search_mode", None)
        paged = _accepts_cursor(pager)
        if state == "unavailable":
            return None, paged
        return (SEARCH_MODE_FTS5 if state == SEARCH_MODE_FTS5 else SEARCH_MODE_LIKE), paged
    searcher = getattr(runtime, "search_messages", None)
    if callable(searcher):
        return SEARCH_MODE_LIKE, _accepts_cursor(searcher)
    if callable(getattr(runtime, "list_sessions", None)) and callable(
        getattr(runtime, "list_messages", None)
    ):
        # The bounded contract scan still answers (`degradedReason:
        # contract_scan`), so search exists — it just never touches an index.
        return SEARCH_MODE_LIKE, False
    return None, False


async def search_status(runtime: Any) -> dict[str, Any]:
    """`GET /api/info`'s `search` object, computed from the live runtime (T670).

    A client should not have to try a search and guess: `mode` says which path
    will answer, `minChars` is the shortest query that path can take **right
    now**, and `maxLimit` is the `limit` clamp the route applies. The two
    numbers are read from the code that enforces them
    (`nini_core.store.SqliteStore.search_min_chars` /
    `nini_core.store.SEARCH_MIN_CHARS`, this module's `SEARCH_MAX_LIMIT`) at
    call time — never re-typed here, so they cannot drift.

    `minChars` is 2 on a daemon whose CJK bigram index is built and caught up
    (T683), 3 otherwise; it is *not* a claim that every 2-character query is
    fast, only that 2-character CJK ones can be answered from an index. A
    `mode` of `like` never reports 2: there is no index behind it.
    """
    mode, _ = _search_path(runtime)
    return {
        "available": mode is not None,
        "mode": mode,
        "minChars": await _advertised_min_chars(runtime),
        "maxLimit": int(SEARCH_MAX_LIMIT),
    }


async def _advertised_min_chars(runtime: Any) -> int:
    """The **live** floor, asked of the store that enforces it (T683).

    Read from a method rather than the constant because the answer depends on
    state the constant cannot see: the bigram index exists *and* has nothing
    queued. A store without such a method (the in-memory one, an adapter) keeps
    the trigram floor.
    """
    store = getattr(runtime, "store", None)
    probe = getattr(store, "search_min_chars", None)
    if callable(probe):
        try:
            return int(await probe())
        except Exception as exc:  # noqa: BLE001 - /api/info must not fail on a probe
            log.info("search_min_chars probe failed (%s); advertising the trigram floor", exc)
    return int(_core_store.SEARCH_MIN_CHARS)


def search_recent_supported(runtime: Any) -> bool:
    """Is a newest-first search page served on this daemon? (T673)

    The vocabulary bit (`SEARCH_RECENT_CAPABILITY`) is emitted only when both
    gates are open: `SEARCH_RECENT_ROUTE_READY` (T673 flips it with the route)
    *and* a runtime that actually serves `search_recent`. "info says yes, the
    request 404s" is exactly the drift this reservation prevents.
    """
    if not SEARCH_RECENT_ROUTE_READY:
        return False
    return callable(getattr(runtime, "search_recent", None))


def search_capabilities(runtime: Any) -> list[str]:
    """The `search*` capability strings `GET /api/info` may advertise (T670).

    Nothing is advertised unconditionally: a daemon with no searchable corpus
    (`unavailable`) advertises none of them. `search.cursor` follows the T669
    paging support of the answering implementation; `search.degraded` means a
    page may legitimately come back `degraded: true` with a `degradedReason`
    (queries shorter than `minChars` on an indexed daemon, every page on a
    non-indexed one), so a client may render the "slow path" hint.
    `search.recent` is advertised only once the route and the runtime both
    serve it — see :func:`search_recent_supported`.
    """
    mode, paged = _search_path(runtime)
    if mode is None:
        return []
    bits = ["search"]
    if paged:
        bits.append("search.cursor")
    bits.append("search.degraded")
    if search_recent_supported(runtime):
        bits.append(SEARCH_RECENT_CAPABILITY)
    return bits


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
    `(title tier, bm25 rank, parts.rowid)` on the trigram path — the tier leads
    since T682 — or `parts.rowid` on the LIKE path) — never an offset. When the
    cursor cannot be honoured (another query, a rebuilt or grown index, a
    pre-tier cursor, a payload that does not decode) the answer is **page 1**
    with `restarted: true` and a `restartReason`, so a client can drop what it
    has rendered instead of stitching two incompatible orderings together.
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


def _normalise_recent(page: Any) -> dict[str, Any]:
    """A store's newest-first page in the one shape the route reads.

    Same defensive defaulting as :func:`_normalise`: a double (or an older
    store) reports "no page, nothing partial" instead of raising a `KeyError`
    out of the route.
    """
    if not isinstance(page, dict):
        return {
            "items": [],
            "has_more": False,
            "degraded": False,
            "degraded_reason": None,
            "partial": False,
            "partial_reason": None,
            "next": None,
            "epoch": None,
            "built_upto": None,
        }
    next_key = page.get("next")
    valid_next = (
        next_key
        if isinstance(next_key, dict) and next_key.get("t") and next_key.get("message_id")
        else None
    )
    return {
        "items": list(page.get("items") or []),
        "has_more": bool(page.get("has_more")),
        "degraded": bool(page.get("degraded")),
        "degraded_reason": page.get("degraded_reason"),
        "partial": bool(page.get("partial")),
        "partial_reason": page.get("partial_reason"),
        "next": valid_next,
        "epoch": page.get("epoch"),
        "built_upto": page.get("built_upto"),
    }


def _valid_timestamp(value: str) -> bool:
    """Is `value` an ISO-8601 instant we are willing to compare against?

    Only a shape check. The comparison itself is a plain string compare against
    `messages.created_at`, so the anchor is **not** re-formatted: `…10.412Z` and
    `…10.412+00:00` are the same instant but different strings, and silently
    rewriting one into the other would move the page boundary. A client echoes
    `next.t` verbatim; a hand-typed `beforeT` in another spelling is answered
    by "strictly older" in lexicographic order, which is why the aggregation
    layer always echoes.
    """
    text = (value or "").strip()
    if not text:
        return False
    candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        datetime.fromisoformat(candidate)
    except ValueError:
        return False
    return True


@router.get("/search/recent")
async def search_recent(
    request: Request,
    q: str = "",
    limit: int | None = None,
    beforeT: str = "",
    beforeMessageId: str = "",
) -> dict[str, Any]:
    """One **newest-first** page: `{order, items, hasMore, next, degraded, partial, epoch}`.

    The server half of a federated search (T673). Its sort key and its paging
    key are the *same* total order, `(messages.createdAt DESC, messageId ASC)`:
    `beforeT` / `beforeMessageId` resume strictly after the last row a page kept
    (`created_at < t OR (created_at = t AND message_id > m)`), so a merge layer
    can stitch pages from several machines without a second ordering to
    translate between. `createdAt` is the **message's** time, not the matching
    part's — a message sorts in one place however many of its parts matched.

    `beforeT` alone is allowed and means "strictly older" (it skips the rest of
    that millisecond); `beforeMessageId` without `beforeT` is a `400
    invalid_cursor`, because the only thing it could mean is "ignore the anchor
    and give me page 1 again", which is exactly the duplicate this endpoint
    exists to prevent.

    `degraded` is the slow-path flag (`short_query` / `no_fts5` /
    `like_fallback`); `partial` says the page cannot be complete (`unavailable`
    — the store has no `parts`, so this is *not* "no hits"). A runtime whose
    `search_recent` does not exist answers `404 unsupported` — the same fallback
    signal as a daemon too old to have this route at all.
    """
    needle = (q or "").strip()
    if not needle:
        raise bad_request("q must not be empty", code="invalid_query")
    capped = clamp_limit(limit)
    anchor_t = (beforeT or "").strip() or None
    anchor_message = (beforeMessageId or "").strip() or None
    if anchor_message is not None and anchor_t is None:
        raise bad_request("beforeMessageId requires beforeT", code="invalid_cursor")
    if anchor_t is not None and not _valid_timestamp(anchor_t):
        raise bad_request("beforeT must be an ISO-8601 timestamp", code="invalid_cursor")

    searcher = getattr(request.app.state.runtime, "search_recent", None)
    if not callable(searcher):
        # The route exists but this runtime cannot serve it. 404 is the signal a
        # client already reads as "this machine cannot take part" (§4.6); a
        # client that read `/api/info` saw no `search.recent` bit either, so the
        # two advertisements agree and nothing promised a route that is absent.
        raise ApiError(404, "unsupported", "this daemon does not serve GET /api/search/recent")

    page = _normalise_recent(
        await searcher(needle, capped, before_t=anchor_t, before_message_id=anchor_message)
    )
    items = [item for item in (_recent_hit(row, needle) for row in page["items"]) if item]
    items = items[:capped]
    body: dict[str, Any] = {
        "order": SEARCH_RECENT_ORDER,
        "items": items,
        "hasMore": bool(page["has_more"]),
        # `next` is derived from the rows the client actually received, so the
        # anchor and the rendered page can never disagree (a store that reports
        # `has_more` without a key would otherwise strand the caller).
        "next": (
            {"t": items[-1]["createdAt"], "messageId": items[-1]["messageId"]}
            if page["has_more"] and items
            else (
                {
                    "t": str(page["next"]["t"]),
                    "messageId": str(page["next"]["message_id"]),
                }
                if page["next"]
                else None
            )
        ),
        "degraded": bool(page["degraded"]),
        "partial": bool(page["partial"]),
    }
    if page.get("degraded_reason"):
        body["degradedReason"] = str(page["degraded_reason"])
    if page.get("partial_reason"):
        body["partialReason"] = str(page["partial_reason"])
    if page.get("epoch") is not None:
        body["epoch"] = str(page["epoch"])
    if page.get("built_upto") is not None:
        body["builtUpto"] = int(page["built_upto"])
    return body


__all__ = [
    "CURSOR_MAX_CHARS",
    "DEGRADED_CONTRACT_SCAN",
    "PARTIAL_UNAVAILABLE",
    "SEARCH_CURSOR_VERSION",
    "SEARCH_DEFAULT_LIMIT",
    "SEARCH_MAX_LIMIT",
    "SEARCH_MODE_FTS5",
    "SEARCH_MODE_LIKE",
    "SEARCH_RECENT_CAPABILITY",
    "SEARCH_RECENT_ORDER",
    "clamp_limit",
    "decode_cursor",
    "encode_cursor",
    "router",
    "search_capabilities",
    "search_recent_supported",
    "search_status",
    "search_transcript",
    "snippet",
]
