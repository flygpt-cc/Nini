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

**Short queries are answered per session, not per message (T684).** A query
shorter than the trigram floor only ever takes the LIKE scan (T683's bigram table
covers two CJK characters; nothing else can be indexed). That scan orders rows
by *write order*, so a page of K hits is routinely three or four conversations
and a single chatty session can own the whole page. For that one shape the page
is therefore collapsed by session — one row per conversation, its **newest**
matching message — and `limit` counts **sessions**, not messages (see
:func:`_session_page`). Nothing about the indexed paths changes: a 3+ character
query, and a 2-character CJK query answered by the bigram table, keep returning
one item per message exactly as before.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import inspect
import json
import logging
import sqlite3
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Request
from nini_core import store as _core_store

from nini_service.errors import ApiError, bad_request
from nini_service.scope import scope_of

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
#: The store's two, repeated here because the short-query page decides them
#: itself (its cursor is not handed to `search_messages`, see :func:`_session_page`).
RESTART_QUERY_CHANGED = "query_changed"
RESTART_INDEX_CHANGED = "index_changed"

#: Identity of the short-query **aggregation rule** (T684): one item per session,
#: the newest matching message, `limit` counted in sessions. It rides in the
#: cursor next to the epoch because a cursor is a position in *one* projection:
#: the day this rule changes (another representative row, another sort, a
#: hash-set policy change) every cursor issued under the old rule must restart
#: instead of being resumed with the new one. Bumping this string is the whole
#: migration — see :data:`CURSOR_MODE_SESSIONS` for the second lock.
SHORT_QUERY_SESSION_RULE = "sessions:v1"

#: The cursor's `mode` value on an aggregated short-query page. **Never**
#: reported by `/api/info` (that keeps `fts5` / `like` / `null`): it is the
#: answering *projection*'s name, and it exists so a cursor issued here is never
#: resumed as a per-message page — not by this daemon and not by an older one,
#: whose `mode != mode` branch turns it into `restarted` / `index_changed`
#: (the same mechanism T683 used for `bigram`).
CURSOR_MODE_SESSIONS = "like-sessions"

#: How many already-shown session **hashes** a cursor carries. The keyset
#: already makes a repeat impossible on its own; this set is the second lock the
#: card asks for (and the one that would still hold if the keyset ever moved to
#: another row). Bounded because a cursor is a URL parameter: 512 × 16 hex chars
#: is the largest size this route is willing to hand out.
MAX_SEEN_SESSIONS = 512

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


async def visible_hits(request: Any, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Drop every hit whose session is outside the actor's scope (T803).

    Search is a session-class read: a guest that may call `GET /api/search` must
    not receive a snippet of somebody else's transcript. The row-level rule is
    **not** re-implemented here — it is `nini_service.scope.SessionScope`, the
    same function the session list, the snapshot and the event stream use.

    `hasMore`/`cursor` keep describing the underlying page: they carry no
    identifier, and the cursor still resumes/terminates correctly. The cost of a
    filtered page being short is a sparser page, never a leak.
    """
    scope = scope_of(request)
    if not scope.is_guest:
        return items
    kept: list[dict[str, Any]] = []
    for item in items:
        session_id = str(item.get("sessionId") or "")
        if session_id and await scope.may_see(session_id):
            kept.append(item)
    return kept


# ------------------------------------------------------------------- the cursor
#: A cursor longer than this is not one of ours; refusing it keeps a
#: hostile/huge query parameter from being decoded. A per-message page key is
#: ~120 bytes. The bound is this generous because an aggregated short-query
#: cursor also carries up to :data:`MAX_SEEN_SESSIONS` session hashes (~9 kB
#: before base64) — see :func:`_session_page`. It is an **input** cap, so
#: widening it cannot break a client: an older daemon simply answers
#: `cursor_unreadable` and re-serves page 1.
CURSOR_MAX_CHARS = 32768


def encode_cursor(page: Any) -> str | None:
    """The opaque `cursor` for the next page (`None` when the page is the last).

    Opaque by construction: base64url of JSON, versioned (`v`), and built only
    from the keyset the store handed back. The client never parses it — and
    must not, which is what lets the payload grow (a new epoch key, a scoring
    change, the short-query page's session hashes) without a wire break.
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
    # The short-query page's extra keys (T684). Validated as a unit: a payload
    # that carries `agg` without a well-formed hash list is not a cursor of this
    # projection, and a half-understood "already shown" set is exactly how a page
    # would silently repeat or drop a conversation.
    if "agg" in data:
        rule = data.get("agg")
        seen = data.get("seen")
        dropped = data.get("seenDrop", 0)
        if not isinstance(rule, str) or not rule:
            return None, RESTART_CURSOR_UNREADABLE
        if not isinstance(seen, list) or len(seen) > MAX_SEEN_SESSIONS:
            return None, RESTART_CURSOR_UNREADABLE
        if not all(isinstance(item, str) and len(item) == 16 for item in seen):
            return None, RESTART_CURSOR_UNREADABLE
        if isinstance(dropped, bool) or not isinstance(dropped, int) or dropped < 0:
            return None, RESTART_CURSOR_UNREADABLE
        payload["agg"] = rule
        payload["seen"] = list(seen)
        payload["seenDrop"] = int(dropped)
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
        # Only the short-query page (T684) has a bounded "already shown" set, so
        # only it can have dropped entries; every other page reports 0.
        "dropped": int(page.get("dropped") or 0),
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


# ------------------------------------------------- the short-query page (T684)
#: The per-session page. `{like}` is the store's own LIKE statement (computed
#: from `search_like_sql()`, never retyped here), so the corpus definition —
#: `text`, or `text` + `reasoning` when that switch is on — still has exactly
#: one home. The statement below adds the one thing that statement cannot say:
#: **one row per session**, its newest matching message.
#:
#: Why a new window instead of a bigger `LIMIT`: `search_like_sql()` dedupes per
#: *message* and then applies its cap, so pulling 50 rows and collapsing them in
#: Python would hand back `min(50, hits)` messages first and the page would still
#: be "three conversations" — and a page anchored *after* those 50 rows would
#: skip every conversation whose newest hit fell in the window. Both windows run
#: over the same materialised match set (the message-level one is forced by the
#: store's statement either way), so the second one costs a sort, not a scan.
#:
#: Parameters: `?1..?4` the store's (pattern, unused rank, unused anchor, `-1`
#: = "no cap, the outer statement caps"); `?5` the session keyset anchor
#: (`parts.rowid` of the last row a page *kept*); `?6` the cap (`limit + 1`, the
#: extra row is the whole `has_more` answer). The already-shown set is **not** a
#: parameter — it is applied in Python, see :func:`_session_page`.
_SESSION_PAGE_TEMPLATE = """
WITH message_rows AS (
{like}
),
per_session AS (
    SELECT session, message_id, body, rank, rowid,
           ROW_NUMBER() OVER (PARTITION BY session ORDER BY rowid DESC) AS rn
      FROM message_rows
)
SELECT session, message_id, body, rank, rowid
  FROM per_session
 WHERE rn = 1
   AND (?5 IS NULL OR rowid < ?5)
 ORDER BY rowid DESC
 LIMIT ?6
"""


def _session_hash(session_id: str) -> str:
    """64-bit, process-independent fingerprint of a session id (T684).

    `hash()` is salted per process (`PYTHONHASHSEED`), so the same cursor would
    mean different sessions on the next boot — exactly the silently-wrong paging
    this set exists to prevent. blake2b-64 is stable and the set is bounded, so
    512 entries sit far below the birthday bound (~2^55 for a collision at this
    size); the card's "64-bit hash" is this, not `hash()`.
    """
    return hashlib.blake2b(str(session_id).encode("utf-8"), digest_size=8).hexdigest()


def _cjk_pair(query: str) -> bool:
    """Would the store's bigram index answer this query? (one definition, T683)

    Asked of the store module instead of re-typing the alphabet: T683's hard rule
    is that the index generator and the query router share one CJK predicate, and
    a second copy of the ranges here would drift silently. A nini-core without it
    (older release) answers "no", which keeps this daemon on the plain page.
    """
    predicate = getattr(_core_store, "_is_cjk_pair", None)
    return bool(predicate(query)) if callable(predicate) else False


async def _short_like_query(store: Any, needle: str) -> bool:
    """Is this request answered by the LIKE scan `search_messages` would run?

    The aggregation is scoped to exactly that page (T684 card: `len(q) <
    SEARCH_MIN_CHARS`, the `like` path). Three gates, all read from the store:

    * shorter than the trigram floor — 3 characters and up is the index's job;
    * the store reports a searchable corpus (`fts5` or `like`), not `unavailable`
      (no `parts` at all) and not a memory/adapter double (no `.db`, handled by
      the caller);
    * on an `fts5` store whose **live** floor is 2 (T683's bigram index is built
      and drained), a two-CJK-character query is answered by that table, so it is
      *not* this page. Anything else below the floor (one character, ASCII or
      mixed two characters) stays on the scan.
    """
    if not needle or len(needle) >= int(_core_store.SEARCH_MIN_CHARS):
        return False
    mode = getattr(store, "search_mode", None)
    if mode not in ("fts5", "like"):
        return False
    if mode == "like":
        return True
    probe = getattr(store, "search_min_chars", None)
    if callable(probe):
        try:
            floor = int(await probe())
        except Exception as exc:  # noqa: BLE001 - a probe must not break a search
            log.info("search_min_chars probe failed (%s); treating as a LIKE page", exc)
            return True
        if floor <= len(needle):
            # An index answers this length; only a non-CJK pair still scans.
            return not _cjk_pair(needle)
    return True


async def _like_epoch(store: Any, db: Any) -> str:
    """The LIKE page's epoch: `<corpus flavor>:<built_upto>:<MAX(parts.rowid)>`.

    The same three numbers the store's own LIKE page pins (§25.5 explains why
    both rowid marks are needed), read here because this page does not go
    through `search_messages`. Both reads are single index seeks. A database
    without `search_index_meta` (pre-v1) reports 0, exactly like the store.
    """
    flavor = str(getattr(store, "search_flavor", "") or "")
    built = 0
    top = 0
    try:
        cursor = await db.execute(
            "SELECT built_upto FROM search_index_meta WHERE source=?",
            (getattr(_core_store, "SEARCH_SOURCE", "parts"),),
        )
        row = await cursor.fetchone()
        built = int(row[0]) if row else 0
    except sqlite3.OperationalError:
        built = 0
    try:
        cursor = await db.execute("SELECT COALESCE(MAX(rowid), 0) FROM parts")
        row = await cursor.fetchone()
        top = int(row[0]) if row else 0
    except sqlite3.OperationalError:
        top = 0
    return f"{flavor}:{built}:{top}"


def _session_page_sql(like_sql: str) -> str:
    """The page statement: the store's LIKE rows, then one row per session."""
    return _SESSION_PAGE_TEMPLATE.format(like=like_sql)


async def _run_session_page(
    db: Any,
    store: Any,
    needle: str,
    cap: int,
    anchor: int | None,
) -> list[Any] | None:
    """Run the aggregated page; `None` when this database cannot answer it.

    `None` is a **fallback**, not an error: a store whose `parts` table or LIKE
    statement is broken is answered by `search_messages` exactly as before (the
    page then says `degraded` and does not aggregate). A 500 out of a search is
    never an option.

    The "already shown" set is **not** in this statement on purpose: the cursor
    carries 64-bit hashes (a cursor is a URL parameter, and 512 session ids would
    not fit), and SQLite cannot hash with blake2b. It is applied in
    :func:`_session_page` to the rows this returns — see the note there for why
    that is a guard and not the mechanism.
    """
    try:
        like_sql = _core_store.search_like_sql(bool(getattr(store, "index_reasoning", False)))
        sql = _session_page_sql(like_sql)
        params: tuple[Any, ...] = (
            _core_store._search_like_pattern(needle),
            None,  # ?2 the trigram page's rank anchor (unused by the LIKE statement)
            None,  # ?3 the LIKE statement's own anchor — applied *after* dedup below
            -1,  # ?4 "no cap": the outer statement owns the page size
            anchor,  # ?5 the session keyset (parts.rowid of the last row kept)
            cap,  # ?6 limit + 1: the extra row is the whole `has_more` answer
        )
        cursor = await db.execute(sql, params)
        return list(await cursor.fetchall())
    except (sqlite3.OperationalError, AttributeError) as exc:
        # A broken `parts`/LIKE statement, or a nini-core old enough to lack the
        # statement/pattern helpers this page is built from: answer from
        # `search_messages` exactly as before (no aggregation) rather than 500.
        log.warning("short-query aggregation unavailable (%s); plain page", exc)
        return None


async def _session_page(
    runtime: Any, needle: str, limit: int, cursor: dict[str, Any] | None
) -> dict[str, Any] | None:
    """One aggregated **short-query** page, or `None` when this page is not one.

    `None` is the normal answer for every query that is not a short LIKE query
    (3+ characters, 2 CJK characters on a bigram-ready store, the in-memory
    double, an adapter) — those keep their per-message page, byte for byte.

    The page: up to `limit` **sessions**, ordered by their newest matching
    message (`parts.rowid DESC`), one item each. The cursor is the store's LIKE
    keyset (`parts.rowid` of the last row kept) **plus** the projection's name
    (`mode`), its rule tag (`agg`) and the hashes of the sessions already shown.
    All three are checked, in that order, against this request — a cursor that
    fails any of them is answered as page 1 with `restarted`, never resumed:

    * `agg` missing (a pre-T684 cursor for the same query) or different (the rule
      changed) → `index_changed`;
    * `query` different → `query_changed`;
    * `mode` / `epoch` different (another answering path, a rebuilt or grown
      corpus, or a hash-set policy change) → `index_changed`.

    `seen` is the second lock, and it is applied **here** (not in the statement):
    a cursor is a URL parameter, so it carries 64-bit hashes, while SQLite cannot
    hash with blake2b. The keyset alone already makes a repeat impossible; this
    set is what catches the one case it cannot — a hand-built or replayed anchor
    that re-walks rows the caller has already been shown. A row the set
    recognises is dropped, so that page can come back one item shorter (and
    `hasMore` stays truthful); it never comes back with a conversation twice. It
    is bounded (FIFO, :data:`MAX_SEEN_SESSIONS`) and reports its own overflow
    (`cursorDropped`).
    """
    store = getattr(runtime, "store", None)
    try:
        # `getattr` alone is not enough: an unopened `SqliteStore` raises from
        # its `db` property, and a search must not 500 over that (insights_api
        # guards the same read the same way).
        db = getattr(store, "db", None)
    except Exception:  # noqa: BLE001 - an unopened store is "not this page"
        db = None
    if db is None or not await _short_like_query(store, needle):
        return None
    epoch = await _like_epoch(store, db)
    seen: list[str] = []
    dropped = 0
    anchor: int | None = None
    restarted = False
    restart_reason: str | None = None
    if cursor is not None:
        rule = cursor.get("agg")
        if rule is None:
            # A `like` cursor for this same query, issued before this rule
            # existed: its anchor is a *message* rowid, so resuming it here would
            # silently skip every conversation whose newest hit sits above it.
            restarted, restart_reason = True, RESTART_INDEX_CHANGED
        elif rule != SHORT_QUERY_SESSION_RULE:
            restarted, restart_reason = True, RESTART_INDEX_CHANGED
        elif cursor.get("query") != needle:
            restarted, restart_reason = True, RESTART_QUERY_CHANGED
        elif cursor.get("mode") != CURSOR_MODE_SESSIONS or cursor.get("epoch") != epoch:
            restarted, restart_reason = True, RESTART_INDEX_CHANGED
        else:
            seen = list(cursor.get("seen") or [])
            dropped = int(cursor.get("seenDrop") or 0)
            anchor = int(cursor.get("rowid") or 0)
    capped = max(1, int(limit))
    rows = await _run_session_page(db, store, needle, capped + 1, anchor)
    if rows is None:
        return None
    # `capped + 1` rows means "there is at least one more"; that stays true even
    # if the hash set (below) drops some of them.
    window = rows
    window_full = len(window) > capped
    if seen:
        shown = set(seen)
        rows = [row for row in window if _session_hash(str(row["session"])) not in shown]
    kept = rows[:capped]
    has_more = window_full or len(rows) > capped
    items = [
        {
            "session": str(row["session"]),
            "message_id": str(row["message_id"]),
            "body": str(row["body"] or ""),
            # The LIKE scan has no ranking; `score` keeps its 0.0 wire meaning.
            "score": 0.0,
        }
        for row in kept
    ]
    next_cursor: dict[str, Any] | None = None
    # The anchor is the last row that was **consumed**, not necessarily the last
    # one kept: if the hash set dropped the whole window (a replayed cursor), the
    # next page must still start below it, or `hasMore: true` would come with no
    # cursor — a dead end for the client's `hasMore && cursor` loop.
    anchor_row = kept[-1] if kept else (window[-1] if has_more and window else None)
    if has_more and anchor_row is not None:
        for row in kept:
            seen.append(_session_hash(str(row["session"])))
        while len(seen) > MAX_SEEN_SESSIONS:
            seen.pop(0)
            dropped += 1
        next_cursor = {
            "query": needle,
            "mode": CURSOR_MODE_SESSIONS,
            "epoch": epoch,
            "rank": 0.0,
            "rowid": int(anchor_row["rowid"]),
            "agg": SHORT_QUERY_SESSION_RULE,
            "seen": seen,
            "seenDrop": dropped,
        }
    page: dict[str, Any] = {
        "items": items,
        "has_more": has_more,
        "degraded": True,
        "degraded_reason": (
            "short_query" if getattr(store, "search_mode", None) == "fts5" else "no_fts5"
        ),
        "restarted": restarted,
        "restart_reason": restart_reason,
        "cursor": next_cursor,
        "dropped": dropped,
    }
    return page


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

    A **short query on the LIKE scan** is answered from :func:`_session_page`
    first (T684): one item per conversation instead of one per message. That
    function returns `None` for every other page, so those keep the behaviour
    below unchanged.
    """
    store = getattr(runtime, "store", None)
    pager = getattr(store, "search_messages", None)
    aggregated = await _session_page(runtime, query, limit, cursor)
    if aggregated is not None:
        return aggregated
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

    **A short query (`len(q) < minChars`) counts `limit` in conversations, not
    messages** (T684). One conversation appears at most once per page and across
    pages; its item is its newest matching message. The wire shape is the same
    one, so a client that does nothing sees fewer items — never a stranger one.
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
    items = await visible_hits(request, items)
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
    # T684: how many already-shown session hashes fell out of the bounded cursor
    # while this page was being built. Absent unless something was dropped, so an
    # ordinary page (and every pre-T684 client) sees the same shape as before.
    if body["cursor"] and int(result.get("dropped") or 0) > 0:
        body["cursorDropped"] = int(result["dropped"])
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
    items = await visible_hits(request, items)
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
    "CURSOR_MODE_SESSIONS",
    "DEGRADED_CONTRACT_SCAN",
    "MAX_SEEN_SESSIONS",
    "PARTIAL_UNAVAILABLE",
    "RESTART_INDEX_CHANGED",
    "RESTART_QUERY_CHANGED",
    "SEARCH_CURSOR_VERSION",
    "SEARCH_DEFAULT_LIMIT",
    "SEARCH_MAX_LIMIT",
    "SEARCH_MODE_FTS5",
    "SEARCH_MODE_LIKE",
    "SEARCH_RECENT_CAPABILITY",
    "SEARCH_RECENT_ORDER",
    "SHORT_QUERY_SESSION_RULE",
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
