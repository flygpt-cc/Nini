"""One-shot repair for ``agents.json`` bindings that route to the wrong agent.

ADR-0006 keeps *which agent owns a session* in one small JSON map. Nothing about
an id says who it belongs to, so the map is the only routing fact — and a wrong
entry is not a cosmetic bug: it sends a prompt to an agent whose store holds a
*different* transcript under the same id (or no row at all), so the turn lands in
someone else's history.

Two generations of the daemon could write a wrong entry:

* the pre-guard router adopted **any** unbound id into the core profile, so a
  session that core did not hold got bound to ``nini`` anyway (it now drops such
  a binding, but the file keeps whatever older versions wrote);
* the OpenCode importer copies an opencode session into the core store under
  ``oc_<opencode id>`` with ``source='opencode'``. That mirror row is *not* a
  core session, yet it is bound like one, and a prompt to it appends core turns
  to a copy of someone else's conversation.

This module repairs the file using the only real source of truth: **each external
agent's own list** (``sessions.remote``, i.e. ``GET /api/agents/<id>/sessions``).
An id nobody claims keeps no binding, so it answers 404 instead of silently
falling back to core.

Safety rules:

* **dry run by default** — the plan is printed, nothing is written;
* an id claimed by **two** agents is left alone and reported (guessing would be
  exactly the bug this tool exists to fix);
* ``--apply`` writes a timestamped backup next to the file, then replaces it
  atomically (tmp + ``os.replace``), so a crash never leaves half a map.

Usage::

    python -m nini_service.bindings_repair                 # plan only
    python -m nini_service.bindings_repair --apply         # write + back up
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
from collections.abc import Collection, Mapping, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

CORE_TRANSPORT = "core"
"""The profile the old fallback bound sessions to; the guard now refuses this."""

PAGE_LIMIT = 200
"""``GET /api/agents/<id>/sessions`` caps a page at 200; walk ``next_before``."""

MAX_CLAIM_PAGES = 100
"""Stop after 100 pages (20 000 rows) — a runaway list must not hang the tool."""


@dataclass(frozen=True, slots=True)
class BindingAction:
    """One planned change to the map (``kind`` is ``rebind`` or ``drop``/``keep``)."""

    session_id: str
    kind: str
    agent: str | None
    reason: str

    def row(self) -> str:
        target = f" → {self.agent}" if self.agent else ""
        return f"  {self.kind:<6} {self.session_id}{target}  ({self.reason})"


# ---------------------------------------------------------------------------
# Facts: the binding map, the core store, the agents' own lists
# ---------------------------------------------------------------------------


def load_bindings(path: str | Path) -> dict[str, str]:
    """Read ``agent s.json``; a missing file is an empty map (nothing to repair)."""
    target = Path(path).expanduser()
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError as exc:
        raise SystemExit(f"{target} is not valid JSON: {exc}") from exc
    if not isinstance(raw, Mapping):
        raise SystemExit(f"{target} must be a JSON object of session → agent")
    return {str(key): str(value) for key, value in raw.items() if isinstance(value, str)}


def read_provenance(db_path: str | Path | None) -> dict[str, tuple[str | None, str | None]]:
    """``session id → (source, source_id)`` for every row in the core store.

    Read-only (``mode=ro``) and tolerant: no database means "core owns nothing",
    which turns every core-bound entry into a candidate — the safe direction,
    because the agents' claim lists still decide what to do with it.
    """
    if db_path is None:
        return {}
    target = Path(db_path).expanduser()
    if not target.exists():
        return {}
    try:
        with sqlite3.connect(f"file:{target}?mode=ro", uri=True, timeout=5.0) as conn:
            rows = conn.execute("SELECT id, source, source_id FROM sessions").fetchall()
    except sqlite3.Error as exc:
        raise SystemExit(f"cannot read the core store {target}: {exc}") from exc
    return {str(row[0]): (row[1], row[2]) for row in rows}


def core_owns(provenance: Mapping[str, tuple[str | None, str | None]], session_id: str) -> bool:
    """Whether the core store *originated* this id.

    Mirrors ``CoreAgentRuntime.owns_session``: a row with ``source``/``source_id``
    is an imported copy of another agent's session, so core does not own it even
    though the row lives in core's store.
    """
    row = provenance.get(session_id)
    if row is None:
        return False
    source, source_id = row
    return not (source or source_id)


def plan_actions(
    bindings: Mapping[str, str],
    *,
    core_id: str,
    provenance: Mapping[str, tuple[str | None, str | None]],
    claims: Mapping[str, Collection[str]],
) -> list[BindingAction]:
    """Decide, per core-bound entry, whether to rebind, drop or leave it.

    Only entries currently bound to *core_id* are considered. An id core really
    owns (a session from before the multi-agent switch) is left untouched: that
    is the behaviour the router still promises.
    """
    actions: list[BindingAction] = []
    for session_id in sorted(bindings):
        if bindings[session_id] != core_id:
            continue
        if core_owns(provenance, session_id):
            continue
        owners = sorted(agent for agent, ids in claims.items() if session_id in ids)
        if len(owners) == 1:
            actions.append(BindingAction(session_id, "rebind", owners[0], "claims this id"))
        elif len(owners) > 1:
            actions.append(
                BindingAction(
                    session_id,
                    "keep",
                    None,
                    f"claimed by {' and '.join(owners)}: refusing to guess",
                )
            )
        else:
            actions.append(
                BindingAction(session_id, "drop", None, _drop_reason(provenance, session_id))
            )
    return actions


def _drop_reason(provenance: Mapping[str, tuple[str | None, str | None]], session_id: str) -> str:
    row = provenance.get(session_id)
    if row is None:
        return "not in the core store and no agent claims it"
    source, source_id = row
    if source and source_id:
        return f"no agent claims it; core only mirrors {source} session {source_id}"
    return "not in the core store and no agent claims it"


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------


def apply_actions(path: str | Path, actions: Sequence[BindingAction]) -> list[BindingAction]:
    """Apply the reversible part of *actions* (``rebind``/``drop``), atomically.

    Returns the actions that actually changed something. The file is backed up
    first (``<name>.bak-<epoch>``): a repair tool must never be the reason a
    user's routing map is gone.
    """
    target = Path(path).expanduser()
    bindings = load_bindings(target)
    changed = [action for action in actions if action.kind in ("rebind", "drop")]
    if not changed:
        return []
    for action in changed:
        if action.kind == "rebind" and action.agent is not None:
            bindings[action.session_id] = action.agent
        else:
            bindings.pop(action.session_id, None)
    if target.exists():
        target.with_name(f"{target.name}.bak-{int(time.time())}").write_text(
            target.read_text(encoding="utf-8"), encoding="utf-8"
        )
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_text(json.dumps(bindings, indent=2, sort_keys=True), encoding="utf-8")
    os.replace(tmp, target)  # atomic: a crash never leaves half a map
    return changed


# ---------------------------------------------------------------------------
# The agents' own lists (the claim oracle)
# ---------------------------------------------------------------------------


def claimed_ids(client: Any, agent_id: str, *, limit: int = PAGE_LIMIT) -> set[str]:
    """Every session *agent_id* lists as its own, paging until ``has_more`` is false.

    ``sessions.remote`` is filtered by the agent to ids Nini does **not** own yet,
    which is exactly the question here: "would this agent still recognise this
    id". A 404/501 answers the same question with "no".

    ``include_subagents=true`` is required, not optional: a bound id may be a
    *child* (subagent) session — one the user imported on purpose — and the
    default browse list hides those. Asking without it would read "the agent no
    longer knows this id" and drop a perfectly good binding. An agent that
    predates the switch ignores it, which is the old behaviour.
    """
    ids: set[str] = set()
    before: str | None = None
    for _ in range(MAX_CLAIM_PAGES):
        params: dict[str, Any] = {"limit": limit, "scope": "all", "include_subagents": "true"}
        if before:
            params["before"] = before
        response = client.get(f"/api/agents/{agent_id}/sessions", params=params)
        if response.status_code in (404, 501):
            return ids
        response.raise_for_status()
        payload = response.json()
        for item in payload.get("items") or ():
            session_id = item.get("id") if isinstance(item, Mapping) else None
            if isinstance(session_id, str):
                ids.add(session_id)
        before = payload.get("next_before")
        if not payload.get("has_more") or not before:
            break
    return ids


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _default_home() -> Path:
    override = os.environ.get("NINI_HOME")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".nini" / "workspaces" / "default"


def _token(home: Path) -> str | None:
    for candidate in (home / "token", Path.home() / ".nini" / "token"):
        try:
            text = candidate.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if text:
            return text
    return None


def _profiles(home: Path) -> tuple[str, list[str]]:
    """``(core id, external ids)`` from the daemon's own ``config.toml``."""
    from nini_adapter.config import AdapterConfigError, resolve_agents

    try:
        specs = resolve_agents(home=home)
    except AdapterConfigError as exc:
        raise SystemExit(f"cannot read {home / 'config.toml'}: {exc}") from exc
    core = [spec.id for spec in specs if spec.transport == CORE_TRANSPORT]
    if not core:
        raise SystemExit(
            f"no transport = {CORE_TRANSPORT!r} profile in {home / 'config.toml'}: "
            "nothing to repair"
        )
    return core[0], [spec.id for spec in specs if spec.transport != CORE_TRANSPORT]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="nini-bindings-repair",
        description=(
            "Repair agents.json entries that point at the core profile but are not "
            "core's own sessions. Dry run unless --apply is given."
        ),
    )
    parser.add_argument(
        "--home",
        type=Path,
        default=None,
        help="daemon home holding config.toml / agents.json / nini.db "
        "(default: $NINI_HOME or ~/.nini/workspaces/default)",
    )
    parser.add_argument("--agents-json", type=Path, default=None, help="override the bindings file")
    parser.add_argument("--db", type=Path, default=None, help="override the core store (nini.db)")
    parser.add_argument("--url", default="http://127.0.0.1:4096", help="running daemon base URL")
    parser.add_argument("--token", default=None, help="daemon token (default: read from disk)")
    parser.add_argument(
        "--apply", action="store_true", help="write the changes (a backup is taken first)"
    )
    parser.add_argument("--json", action="store_true", help="print the plan as JSON")
    args = parser.parse_args(list(argv) if argv is not None else None)

    home = (args.home or _default_home()).expanduser()
    bindings_path = args.agents_json or home / "agents.json"
    db_path = args.db or home / "nini.db"

    core_id, external_ids = _profiles(home)
    bindings = load_bindings(bindings_path)
    provenance = read_provenance(db_path)
    if not external_ids:
        claims: dict[str, set[str]] = {}
    else:
        import httpx
        from nini_protocol import trust_env_for_url

        token = args.token or _token(home)
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        try:
            with httpx.Client(
                base_url=args.url,
                headers=headers,
                timeout=60.0,
                trust_env=trust_env_for_url(args.url),
            ) as client:
                claims = {agent_id: claimed_ids(client, agent_id) for agent_id in external_ids}
        except httpx.HTTPError as exc:
            print(
                f"cannot ask the running daemon at {args.url} ({exc}).\n"
                "Start the daemon first: the agents' own session lists are the only "
                "source of truth for who owns an id.",
                file=sys.stderr,
            )
            return 2

    actions = plan_actions(bindings, core_id=core_id, provenance=provenance, claims=claims)
    core_bound = sum(1 for agent in bindings.values() if agent == core_id)
    genuine = sum(
        1 for sid, agent in bindings.items() if agent == core_id and core_owns(provenance, sid)
    )
    if args.json:
        print(
            json.dumps(
                {
                    "bindings": str(bindings_path),
                    "core": core_id,
                    "external": external_ids,
                    "total": len(bindings),
                    "core_bound": core_bound,
                    "genuine_core": genuine,
                    "claims": {agent: sorted(ids) for agent, ids in claims.items()},
                    "actions": [asdict(action) for action in actions],
                },
                indent=2,
                ensure_ascii=False,
            )
        )
    else:
        print(f"bindings : {bindings_path}  ({len(bindings)} entries)")
        print(f"core     : {core_id}  (store {db_path}, {len(provenance)} rows)")
        print(
            "agents   : "
            + ", ".join(f"{agent} ({len(ids)} claimed)" for agent, ids in claims.items())
        )
        print(f"core-bound: {core_bound}  of which genuine core sessions: {genuine}")
        print()
        if actions:
            print("plan:")
            for action in actions:
                print(action.row())
        else:
            print("plan: nothing to change — every core-bound entry is core's own.")
        print()

    if not args.apply:
        print(
            "dry run: nothing written. Re-run with --apply to write the changes.",
            file=sys.stderr if args.json else sys.stdout,
        )
        return 0
    changed = apply_actions(bindings_path, actions)
    print(
        f"applied {len(changed)} change(s) to {bindings_path} (backup alongside).",
        file=sys.stderr if args.json else sys.stdout,
    )
    return 0


if __name__ == "__main__":  # pragma: no cover - thin wrapper
    sys.exit(main())
