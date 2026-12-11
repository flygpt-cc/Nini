"""``nini search "<keyword>"`` — full-text search across session transcripts.

The daemon owns the transcript store (``nini.db`` under its ``NINI_HOME``) and
exposes ``GET /api/search?q=&limit=[&cursor=]`` → ``{items: [{sessionId,
messageId, snippet, score}], hasMore, degraded[, cursor, restarted,
restartReason, degradedReason]}``. The Python SDK (``nini_client``) predates
that route, so this command talks to it directly with the same bearer token
(the same way :mod:`nini_cli.relay_api` reaches the v1.2 relay routes).

Deliberately **no auto-start**: search is a read of history the machine may not
have any of yet, and starting a daemon as a side effect of a query is a surprise
(``nini status`` behaves the same way). An unreachable daemon is one actionable
line plus a non-zero exit code, never a traceback.

Exit codes:

* ``0`` — the request succeeded. An empty result is a successful answer;
* ``1`` — no daemon / wrong token / HTTP error (the daemon did not answer);
* ``2`` — usage error (an empty keyword — the route answers 400 for it too).

``--json`` prints the route's payload **verbatim** (every key the service sent,
including any ``cursor`` / ``restarted`` / ``degradedReason`` a newer daemon
adds); the optional fields are read defensively so a daemon that predates them
still renders. ``--cursor`` is only sent when supplied — a daemon from before
paging never sees an unknown parameter. Human mode trims each snippet to one
readable line.
"""

from __future__ import annotations

import asyncio
import json
from typing import Annotated, Any

import httpx
import typer
from rich.markup import escape

from nini_cli import relay_api, ui
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.i18n import t
from nini_cli.service_boot import start_hint

#: Mirrors ``nini_service.search_api``: the route clamps into ``1..50`` and
#: defaults to 20. The CLI applies the **same** clamp before sending, so the
#: number in the output (and in the ``--limit`` hint) is the number served.
SEARCH_DEFAULT_LIMIT = 20
SEARCH_MAX_LIMIT = 50
#: One snippet is one table row; anything longer is cut here (JSON keeps it all).
SNIPPET_WIDTH = 96


def clamp_limit(value: int | None) -> int:
    """``limit`` in ``1..SEARCH_MAX_LIMIT``; missing → the route's default.

    Same rule as the server (``nini_service.search_api.clamp_limit``): ``0`` and
    negatives become one hit, an oversized value becomes the maximum page.
    """
    if value is None:
        return SEARCH_DEFAULT_LIMIT
    return max(1, min(int(value), SEARCH_MAX_LIMIT))


def search(
    query: Annotated[str, typer.Argument(help="Text to search for inside transcripts.")],
    limit: Annotated[
        int | None,
        typer.Option(
            "--limit",
            "-n",
            help=(
                f"Max hits ({SEARCH_DEFAULT_LIMIT} by default, {SEARCH_MAX_LIMIT} max; "
                "clamped the same way the service clamps it)."
            ),
        ),
    ] = None,
    cursor: Annotated[
        str | None,
        typer.Option(
            "--cursor",
            help="Opaque cursor from a previous answer (the last page's `cursor`).",
        ),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the /api/search payload verbatim."),
    ] = False,
) -> None:
    """Search every session transcript on the daemon (server-side index)."""
    needle = (query or "").strip()
    if not needle:
        # The route answers `400 invalid_query`; catch it here so no request is
        # sent and the message is a usage error (exit 2), not a server failure.
        ui.error(t("cli.search.badQuery"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_search(cfg, needle, limit, cursor, as_json)))


async def _search(
    cfg: Config, needle: str, limit: int | None, cursor: str | None, as_json: bool
) -> int:
    capped = clamp_limit(limit)
    payload, status, error = await _request(cfg, needle, capped, cursor)
    if status is None:
        # Nothing answered: one connection line plus the "how do I start it" hint.
        ui.unreachable(cfg.service_url, error)
        ui.hint(start_hint())
        return 1
    if status != 200:
        if status == 401:
            ui.error(t("cli.search.unauthorized"))
            ui.hint(t("cli.hint.token"))
        else:
            ui.error(t("cli.search.failed", status=status, detail=error))
        return 1
    if payload is None:
        ui.error(t("cli.search.badBody"))
        return 1
    if as_json:
        # Verbatim: no key renaming, no dropping, no defaults invented.
        ui.line(json.dumps(payload, ensure_ascii=False))
        return 0
    _render(payload, needle)
    return 0


async def _request(
    cfg: Config, needle: str, limit: int, cursor: str | None = None
) -> tuple[dict[str, Any] | None, int | None, str | None]:
    """One ``GET /api/search`` → ``(payload, status, error)``.

    ``status`` is ``None`` when nothing answered at all (``error`` then carries
    the transport message); a non-200 answer keeps its status and error text.
    A 200 with a non-object body yields ``payload=None`` and no error (the
    caller reports the unparseable body).
    """
    params: dict[str, Any] = {"q": needle, "limit": limit}
    token = (cursor or "").strip()
    if token:
        # Only sent when asked for: an old daemon does not know the parameter at
        # all, and an empty cursor would be a malformed one for a new daemon.
        params["cursor"] = token
    try:
        async with relay_api.client(cfg) as http:
            response = await http.get("/api/search", params=params)
    except httpx.TimeoutException as exc:
        return None, None, str(exc)
    except httpx.HTTPError as exc:
        return None, None, str(exc)
    if response.status_code != 200:
        return None, response.status_code, relay_api.error_message(response)
    return relay_api.json_body(response), 200, None


def _render(payload: dict[str, Any], needle: str) -> None:
    """Human mode: one row per hit, then the service's own caveats."""
    items = payload.get("items")
    hits = [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []
    if not hits:
        ui.line(t("cli.search.empty", query=needle))
    else:
        rows = [
            [
                ui.short_id(hit.get("sessionId")),
                _score(hit.get("score")),
                escape(_ellipsis(hit.get("snippet"))),
            ]
            for hit in hits
        ]
        ui.table(["SESSION", "SCORE", "SNIPPET"], rows)

    degraded_why = payload.get("degradedReason")
    if isinstance(degraded_why, str) and degraded_why.strip():
        ui.note(t("cli.search.degradedWhy", reason=degraded_why.strip()))
    elif payload.get("degraded") is True:
        ui.note(t("cli.search.degraded"))
    if payload.get("restarted") is True:
        restart_why = payload.get("restartReason")
        if isinstance(restart_why, str) and restart_why.strip():
            ui.note(t("cli.search.restartedWhy", reason=restart_why.strip()))
        else:
            ui.note(t("cli.search.restarted"))
    if payload.get("hasMore") is True:
        cursor = payload.get("cursor")
        if isinstance(cursor, str) and cursor:
            ui.hint(t("cli.search.more", cursor=cursor))
        else:
            ui.hint(t("cli.search.moreNoCursor", max=SEARCH_MAX_LIMIT))


def _score(value: Any) -> str:
    try:
        return f"{float(value):.3f}"
    except (TypeError, ValueError):
        return "-"


def _ellipsis(value: Any) -> str:
    text = " ".join(str(value or "").split())
    return text if len(text) <= SNIPPET_WIDTH else text[: SNIPPET_WIDTH - 1] + "…"


__all__ = ["SEARCH_DEFAULT_LIMIT", "SEARCH_MAX_LIMIT", "clamp_limit", "search"]
