"""Guest capability policy (contract §43).

A relayed client ("guest") is *not* the machine owner. It reached us through a
pairing code, which is only an authentication fact — it must not imply the
right to drive a shell or rewrite settings. This module is the single source of
truth for **what a guest may do**:

* `CAPABILITIES` — every capability bit the policy can name (the 36-bit matrix:
  35 functional bits plus `guest.policy` for the policy API itself).
* `ROUTE_RULES` — the only truth for `(method, path) → capabilities`. A path
  that matches no rule is a **deny**; this is an allow-list, never a deny-list.
* `GuestPolicy` — reads/writes the `guest_policy` table (schema v15) and
  resolves three tiers: **code override > user template > default** (§43.9.2).
  A corrupt `guest-policy.json` (or an unknown bit) falls back to the built-in
  default instead of crashing the daemon, and the pre-T824 file is migrated
  once and renamed away, never rewritten.
* `GuestAudit` — the last 200 refusals/asks, in memory only. The payload never
  carries a request body; `code_id` is a digest (a credential), so audit is
  readable by the host only (`GET /api/policy/guest/denied`).
* `is_super_admin` / `resolve_actor` — the **only** implementation of "is this
  caller a super admin": the machine owner always is, and a paired visitor is
  one when the user that holds their code carries `role == "admin"` (or the
  T1303 host-level `role == "host"`, which `is_host_access` treats as host
  equivalent everywhere except the local-only policy/roster APIs).
* `ADMIN_ONLY_RULES` / `is_admin_only` — the second, *role*-based gate (T799
  §49): `/api/relay/pair*` and `rotate-key` are admitted by `is_super_admin`
  alone, not by a capability bit. T1301 extends the same gate to restart,
  identity and import (host or admin guest only). The map above stays the truth
  for everything else, including the capabilities those routes also carry.

Identity never comes from a peer address or a header: `server_handshake`
already learns which pairing digest matched, and `ws.serve_stream` turns that
into `actor = {"kind": "guest", "code_id": ..., "channel": ...}`.
"""

from __future__ import annotations

import base64
import contextlib
import json
import logging
import re
import sqlite3
import threading
import time
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nini_service import guest_db
from nini_service.models import ECHO_ENGINE, iso, now

log = logging.getLogger("nini_service.guest_policy")

FILE_NAME = "guest-policy.json"
AUDIT_CAPACITY = 200

#: T1218 — one-time upgrade migration: a code that already held
#: `agents.select` or `sessions.create` *explicitly* (code override or user
#: template) before T1141 turned `agents.tools` deny must not silently lose
#: those abilities on the first boot after upgrading.  The migration adds
#: `agents.tools: allow` to those codes once, marks itself in `guest_policy`
#: under a scope no tier resolver reads, and exposes what it granted via
#: `GuestPolicy.migrations` (audit ring + `GET /api/policy/guest`).
UPGRADE_MIGRATION_SCOPE = "migration"
UPGRADE_MIGRATION_REF = "T1218_agents_tools"
UPGRADE_MIGRATION_MARKER_CAPABILITY = "done"
UPGRADE_MIGRATION_SOURCE_BITS = ("agents.select", "sessions.create")

#: Roster-assignable guest roles (§43.9.6). `host` is what the machine owner is
#: by definition and is also a stored role since T1303 (`nini pair --host`
#: mints it; the roster role PATCH cannot assign it).
ROLE_HOST = "host"
ROLE_MEMBER = "member"
ROLE_ADMIN = "admin"
ROLES = (ROLE_MEMBER, ROLE_ADMIN)

ALLOW = "allow"
ASK = "ask"
DENY = "deny"
DECISIONS = (ALLOW, ASK, DENY)

# The capability matrix: 36 bits total = 35 functional bits + `guest.policy`
# (the policy API itself). The task card's "28" was a miscount; the enumerated
# list is authoritative (6 sessions / 5 agents / 4 projects / 3 files /
# 2 terminal / 14 other / 1 info / 1 policy = 36).
CAPABILITIES: tuple[str, ...] = (
    # sessions (6)
    "sessions.list",
    "sessions.read",
    "sessions.create",
    "sessions.prompt",
    "sessions.manage",
    "sessions.abort",
    # agents (5)
    "agents.list",
    "agents.use",
    "agents.select",
    "agents.tools",
    "agents.manage",
    # projects (4)
    "projects.list",
    "projects.select",
    "projects.add",
    "projects.remove",
    # files (3)
    "files.read",
    "files.write",
    "files.upload",
    # terminal (2)
    "pty.open",
    "shell.jobs",
    # everything else (14)
    "git.read",
    "git.write",
    "media.generate",
    "questions.answer",
    "permissions.approve",
    "settings.read",
    "settings.write",
    "providers.manage",
    "mcp.manage",
    "imports.run",
    "pairing.manage",
    "restart",
    "insights.read",
    "workspaces.manage",
    # startup/discovery (1): /api/info — the first call every client makes.
    "info.read",
    # the policy API itself (host-only; advertised in /api/info)
    "guest.policy",
)
CAPABILITY_SET = frozenset(CAPABILITIES)

#: The shipped default: a paired guest can hold a conversation and read what the
#: host pointed it at, nothing that changes the machine.
#:
#: **2026-12-13 user decision (T803): `sessions.create` is `deny` by default.**
#: T812 had it as allow ("pairing means can chat"); the owner reversed that — a
#: paired visitor sees the shared echo bucket and nothing else, and opening a new
#: conversation is a right the host grants per code (`sessions.create`), not one
#: pairing implies. Everything else T812 froze stays: `agents.use` allow (so a
#: granted create can bind built-in Nini), `projects.select` / `agents.select` /
#: `projects.add` / `pty.open` / `files.write` / `permissions.approve` all deny.
#:
#: **T1141: `agents.tools` is deny too, and it is not the same axis as
#: `agents.select`.** `sessions.prompt` is allow above, and a prompt on a session
#: whose engine can run `bash`/`write`/`edit` makes the *host* execute them: the
#: built-in core asks (host-only, so the guest cannot settle it), and a
#: configured agent need not ask at all. Binding a session to an agent
#: (`agents.select`) therefore used to mean "may run shell on this machine" in
#: everything but name. Driving one now needs both.
DEFAULT_ALLOW: frozenset[str] = frozenset(
    {
        "sessions.list",
        "sessions.read",
        "sessions.prompt",
        "agents.list",
        # T812: may bind a new session to built-in Nini. Selecting *another*
        # agent stays `agents.select` (deny); without `agents.use` a guest's
        # session falls back to echo instead of being refused.
        "agents.use",
        "projects.list",
        "files.read",
        "git.read",
        "questions.answer",
        # `/api/info` is the first call every client makes (capabilities,
        # version, health). It carries no session data and no secrets; without
        # it a guest connects to an empty shell.
        "info.read",
    }
)


def default_states() -> dict[str, str]:
    """The built-in full map: every capability resolves to allow/ask/deny."""
    return {cap: (ALLOW if cap in DEFAULT_ALLOW else DENY) for cap in CAPABILITIES}


# ------------------------------------------------------------- route -> caps
# Order matters: the first matching rule wins, so specific paths come first.
# `None` methods means "any method". Each rule yields one or more capabilities;
# all of them must be non-deny for the request to proceed.
RouteRule = tuple[frozenset[str] | None, re.Pattern[str], tuple[str, ...]]


def _rule(methods: str | None, pattern: str, *caps: str) -> RouteRule:
    allowed = None if methods is None else frozenset(methods.split("|"))
    return (allowed, re.compile(pattern), caps)


ROUTE_RULES: tuple[RouteRule, ...] = (
    # --- startup / discovery -------------------------------------------
    # `/api/info` is every client's first call (capabilities/version/health),
    # read-only and secret-free. `/health` is not under `/api/`, so rpc's
    # `/api/` prefix guard already refuses it — no rule needed.
    _rule("GET", r"/api/info", "info.read"),
    # --- sessions -------------------------------------------------------
    # T812: create only needs `sessions.create`. `projects.select` /
    # `agents.select` are conditional — they are added by
    # `required_capabilities` **only when the body explicitly names that
    # field**. A create without them inherits the host workspace/default agent,
    # which is not the guest "selecting" anything.
    _rule("POST", r"/api/sessions", "sessions.create"),
    _rule("GET", r"/api/sessions", "sessions.list"),
    _rule("GET", r"/api/sessions/[^/]+", "sessions.read"),
    _rule("PATCH|DELETE", r"/api/sessions/[^/]+", "sessions.manage"),
    _rule("POST", r"/api/sessions/[^/]+/(?:messages|prompt)", "sessions.prompt"),
    _rule("POST", r"/api/sessions/[^/]+/abort", "sessions.abort"),
    _rule(None, r"/api/sessions/[^/]+/queue(?:/.*)?", "sessions.prompt"),
    # Session-class reads. ROUTE-LEVEL ONLY: this map answers "may the guest
    # call it", not "which sessions may it see". Since T803 the row-level half
    # lives in exactly one place — `nini_service.scope.SessionScope` — and every
    # one of these routes goes through `_session_or_404`, which answers **404**
    # (never 403: that would leak "this id exists") for a session outside the
    # guest's scope. Do not grow a second visibility rule here.
    _rule(
        "GET",
        r"/api/sessions/[^/]+/(?:messages|snapshot|children|console-log)",
        "sessions.read",
    ),
    _rule("GET", r"/api/sessions/[^/]+/loop/audit", "sessions.read"),
    # Transcript search + favourites are session-class *reads*. This map only
    # decides "may the guest use the endpoint at all"; the row-level half (an
    # out-of-scope hit, a favourite saved from another project) is
    # `SessionScope`'s job, applied inside those two modules — never a second
    # filter here.
    _rule(None, r"/api/search(?:/.*)?", "sessions.read"),
    _rule(None, r"/api/favorites(?:/.*)?", "sessions.read"),
    # --- agents ---------------------------------------------------------
    _rule("GET", r"/api/agents", "agents.list"),
    _rule("GET", r"/api/agents/[^/]+", "agents.list"),
    _rule("POST|PATCH|DELETE", r"/api/agents.*", "agents.manage"),
    # --- projects / workspaces -----------------------------------------
    _rule("GET", r"/api/projects", "projects.list"),
    _rule("GET", r"/api/workspaces", "projects.list"),
    _rule("POST", r"/api/workspaces", "projects.add"),
    _rule("DELETE", r"/api/workspaces", "projects.remove"),
    # --- files ----------------------------------------------------------
    # `diff` is a git-flavoured read of a file, so it shares `git.read` (no
    # dedicated capability) rather than becoming a files.write.
    _rule("GET", r"/api/files/diff", "git.read"),
    _rule("GET|HEAD", r"/api/files/(?:tree|content|raw|search|link-preview)", "files.read"),
    # T811 §41.8: minting a media token for `files.raw` is a *read* grant, not a
    # write — it must be listed before the catch-all POST rule below. Its scope
    # still comes from `_files_of()`, so a guest mints inside its own file set.
    _rule("POST", r"/api/files/raw/token", "files.read"),
    _rule("PUT|POST", r"/api/files/.*", "files.write"),
    _rule("POST", r"/api/uploads", "files.upload"),
    # JSON base64 preview of an uploaded image (`GET /api/uploads/{id}/preview`):
    # a relay guest paints an id-only attachment from a message in its scope.
    # A *read*, same bit as every other file read; the raw GET stays unlisted.
    _rule("GET", r"/api/uploads/[^/]+/preview", "files.read"),
    # --- terminal -------------------------------------------------------
    _rule(None, r"/api/shell/jobs.*", "shell.jobs"),
    # --- git ------------------------------------------------------------
    # Real GET routes are probe/status/diff/worktrees; there is no GET branch
    # (branch is a POST that writes, left unmapped -> deny). Verified against the
    # router. Worktree create/remove is a write as well and stays unmapped for
    # guests (like fetch/branch), never a wider `git.read`.
    _rule("GET", r"/api/git/(?:probe|status|diff|worktrees).*", "git.read"),
    _rule("POST", r"/api/git/(?:stage|unstage|discard)", "git.write"),
    # --- generated media ------------------------------------------------
    _rule(None, r"/api/media/.*", "media.generate"),
    # --- questions ------------------------------------------------------
    _rule("GET", r"/api/questions(?:/.*)?", "questions.answer"),
    _rule("POST", r"/api/questions.*", "questions.answer"),
    # --- permission approvals (a guest must not approve itself) ---------
    _rule("POST", r"/api/permissions/[^/]+", "permissions.approve"),
    # T804 rule ③: a guest may read the queue, but the route returns only the
    # rows **it** triggered (the filter lives in the route, not here). The bit
    # is `sessions.read` so the default visitor can see its own pending ask
    # without being handed `permissions.approve` — which stays deny by default
    # and could never widen a host-only row anyway.
    _rule("GET", r"/api/permissions(?:/.*)?", "sessions.read"),
    # --- settings / config ---------------------------------------------
    _rule("GET", r"/api/models.*", "settings.read"),
    _rule("GET", r"/api/mcp/config", "settings.read"),
    _rule("PUT|POST|PATCH", r"/api/mcp/config", "settings.write"),
    # --- providers ------------------------------------------------------
    _rule(None, r"/api/providers.*", "providers.manage"),
    # --- MCP servers ----------------------------------------------------
    _rule(None, r"/api/mcp/.*", "mcp.manage"),
    # Card alias (`*/api/servers/*`); the live router names them `/api/mcp/*`.
    # --- imports --------------------------------------------------------
    _rule(None, r"/api/import/.*", "imports.run"),
    # --- pairing / relay ------------------------------------------------
    _rule(None, r"/api/relay/.*", "pairing.manage"),
    # --- restart --------------------------------------------------------
    _rule(None, r"/api/service.*", "restart"),
    # --- insights -------------------------------------------------------
    _rule(None, r"/api/insights/.*", "insights.read"),
    # --- usage stats (T823) ---------------------------------------------
    _rule(None, r"/api/usage/stats", "insights.read"),
)


# --------------------------------------------------- role-gated (T799, §49)
#: Routes whose admission rule is **only** `is_super_admin(actor)` — not a
#: capability bit. T799: pairing administration is the machine owner's, and a
#: paired visitor gets it only when the user holding their code is an `admin`.
#: It is a *second* gate, not a replacement for the map above: `ROUTE_RULES`
#: still matches `/api/relay/.*` to `pairing.manage`, so a guest that reaches
#: `rpc.py` is stopped here first (role), and a REST caller is stopped by the
#: route's own check.
#:
#: Deliberately **not** implemented as "`/api/policy/**` is host only": that
#: rule is about a *path prefix* and would answer `host_only`, which a client
#: cannot tell apart from "you lack one bit". An admin is refused neither.
AdminRule = tuple[frozenset[str], re.Pattern[str]]


def _admin_rule(methods: str, pattern: str) -> AdminRule:
    return (frozenset(methods.split("|")), re.compile(pattern))


ADMIN_ONLY_RULES: tuple[AdminRule, ...] = (
    _admin_rule("POST", r"/api/relay/pair"),
    _admin_rule("GET", r"/api/relay/pairings"),
    # T867: `PATCH` and `DELETE` address one row by `pairing_id`; both are
    # administration. Renaming is in this table for the same reason revoking
    # is: `label` names *who* a code is, so letting a member rewrite it is
    # identity tampering, not a harmless edit.
    _admin_rule("PATCH", r"/api/relay/pairings/[^/]+"),
    _admin_rule("DELETE", r"/api/relay/pairings/[^/]+"),
    _admin_rule("POST", r"/api/relay/pairings/revoke-all"),
    _admin_rule("POST", r"/api/relay/rotate-key"),
    # T1247 appendix-1: channel presence/close is pairing administration too.
    _admin_rule("GET", r"/api/relay/channels"),
    _admin_rule("POST", r"/api/relay/channels/[^/]+/close"),
    # T1301: restarting the daemon, importing opencode history and editing the
    # workspace identity are super-admin settings. Role alone decides (host or
    # admin guest); a member is refused even when a capability bit is granted.
    _admin_rule("GET|POST|PUT|PATCH|DELETE", r"/api/service(?:/.*)?"),
    _admin_rule("GET|POST|PUT|PATCH|DELETE", r"/api/import(?:/.*)?"),
    _admin_rule("GET|POST|PUT|PATCH|DELETE", r"/api/identity(?:/.*)?"),
)


def is_admin_only(method: str, path: str) -> bool:
    """True when `(method, path)` admits on role alone (`is_super_admin`)."""
    verb = method.upper()
    return any(verb in methods and pattern.fullmatch(path) for methods, pattern in ADMIN_ONLY_RULES)


#: T897: relay routes explicitly allowed to stay a `pairing.manage` capability read.
ADMIN_EXEMPT_RELAY_ROUTES: frozenset[tuple[str, str]] = frozenset({("GET", "/api/relay/status")})


def check_route_rule_coverage(routes: Any) -> None:
    """T1211: fail at startup when any `ROUTE_RULES` allow rule matches no route.

    A dead allow rule is invisible today and becomes a hole the day a route
    lands on that path — the card's "评审已经覆盖过" illusion. Every rule in
    the allow-list must therefore match at least one route that is actually
    mounted (method included); an unmatched rule is a hard boot error. Routes
    without a rule are *not* inspected here: "no rule = deny" is the allow-list
    design, and host-only APIs are guarded elsewhere.
    """
    import re

    def _flatten(items: Any) -> list[Any]:
        out: list[Any] = []
        for route in items or ():
            # FastAPI >=0.165 wraps `include_router` results in `_IncludedRouter`;
            # its real routes live on `original_router.routes`.
            inner = getattr(route, "original_router", None)
            if inner is not None and hasattr(inner, "routes"):
                out.extend(_flatten(inner.routes))
            else:
                out.append(route)
        return out

    live: list[tuple[str, str]] = []
    for route in _flatten(routes):
        path = str(getattr(route, "path", "") or "")
        if not path.startswith("/api"):
            continue
        sample = re.sub(r"\{[^/}]+\}", "x", path)
        for verb in sorted(str(m).upper() for m in (getattr(route, "methods", None) or ())):
            if verb in {"HEAD", "OPTIONS"}:
                continue
            live.append((verb, sample))
    dead: list[str] = []
    for methods, pattern, caps in ROUTE_RULES:
        matched = any(
            (methods is None or verb in methods) and pattern.fullmatch(sample)
            for verb, sample in live
        )
        if not matched:
            verbs = "|".join(sorted(methods)) if methods else "ANY"
            dead.append(f"{verbs} {pattern.pattern} -> {','.join(caps)}")
    if dead:
        raise RuntimeError(f"T1211: guest allow rule(s) match no live route: {'; '.join(dead)}")


#: Path families whose routes admit on role alone. T897 started with relay;
#: T1301 added the super-admin settings families so a new route there cannot
#: silently fall back to the capability map.
ADMIN_ONLY_PREFIXES: tuple[str, ...] = (
    "/api/relay",
    "/api/service",
    "/api/import",
    "/api/identity",
)


def check_admin_rule_coverage(routes: Any) -> None:
    """T897/T1301: fail at startup when an admin-only route escapes the table.

    The old shape kept two lists in sync by hand: the routes that call the
    admin check and the `ADMIN_ONLY_RULES` regex table. A new route added
    without the latter was let through by the RPC gate on its capability bit
    and only refused later by the route — right answer, wrong layer, and a
    second table nobody could prove was in sync. Both layers now read this one
    table; this startup validator makes a mismatch a hard error.
    """
    import re

    for route in routes:
        path = str(getattr(route, "path", "") or "")
        if not path.startswith(ADMIN_ONLY_PREFIXES):
            continue
        for verb in sorted(str(m).upper() for m in (getattr(route, "methods", None) or ())):
            if verb in {"HEAD", "OPTIONS"}:
                continue
            sample = re.sub(r"\{[^/}]+\}", "x", path)
            if (verb, path) in ADMIN_EXEMPT_RELAY_ROUTES:
                continue
            if not is_admin_only(verb, sample):
                raise RuntimeError(
                    f"T897: admin route {verb} {path} is not covered by ADMIN_ONLY_RULES"
                )


#: Body fields of `POST /api/sessions` that **explicitly** pick something the
#: guest would otherwise inherit from the host, and the capability each one
#: needs. Missing key or `null` = implicit (host default) → no select cap; any
#: non-null value = the guest is choosing → the bit applies. `agent: "nini"` is
#: the built-in engine alias, so it needs `agents.use` (allow), not
#: `agents.select` (deny) — §43.4.1 carries the truth table this implements.
CREATE_SELECT_FIELDS: tuple[tuple[str, str], ...] = (
    ("cwd", "projects.select"),
    ("project", "projects.select"),
    ("agent", "agents.select"),
)
BUILTIN_AGENT_ALIAS = "nini"

#: The engines whose sessions execute no tool at all. `echo` is the virtual
#: fallback (nothing ever reaches a provider); every other engine — the built-in
#: `nini` core and any configured agent — runs `bash` / `write` / `edit` as the
#: host user, so driving one is a different right from "may send a message".
TOOLLESS_ENGINES: frozenset[str] = frozenset({ECHO_ENGINE})


def engine_of(row: Any) -> str | None:
    """The `engine` of a session row (a `Session` model or a stored mapping).

    `None` means "this row did not say" — an older daemon, or a source that
    cannot answer. Callers treat that as **tool-capable**, because the absent
    case is the built-in core engine that has always executed tools.
    """
    if isinstance(row, Mapping):
        value = row.get("engine")
    else:
        value = getattr(row, "engine", None)
    return value if isinstance(value, str) and value else None


def session_tool_capabilities(engine: str | None) -> tuple[str, ...]:
    """The capabilities a **prompt** on a session of this engine needs (T1141).

    Judged by the engine, never by the route or the body that created the
    session: an `agent=None` create binds `nini` on a daemon that can serve it,
    the registry default on a pure-adapter one, and `echo` for a guest without
    `agents.use` — so a check on the create path would cover only the
    topologies someone happened to think of.

    Fail-closed on an unknown engine: `None` is the built-in core (which has
    always had tools) as far as this function is concerned.
    """
    if engine is not None and str(engine) in TOOLLESS_ENGINES:
        return ()
    return ("agents.tools",)


def required_capabilities(
    method: str, path: str, body: Mapping[str, Any] | None = None
) -> tuple[str, ...] | None:
    """Capabilities needed for `(method, path)`, or `None` for "deny by default".

    `body` is only consulted for `POST /api/sessions`, where explicitly naming
    `cwd`/`project` adds `projects.select` and an explicit agent adds
    `agents.select` (or `agents.use` for the `nini` alias). Every other route
    ignores it, so the route table stays the one source of truth for the base
    requirement.
    """
    verb = method.upper()
    for methods, pattern, caps in ROUTE_RULES:
        if methods is not None and verb not in methods:
            continue
        if pattern.fullmatch(path):
            if isinstance(body, Mapping):
                extra: list[str] = []
                if verb == "POST" and path == "/api/sessions":
                    for field, capability in CREATE_SELECT_FIELDS:
                        if body.get(field) is None:
                            continue
                        if field == "agent" and body.get(field) == BUILTIN_AGENT_ALIAS:
                            capability = "agents.use"
                        if capability not in extra:
                            extra.append(capability)
                elif verb == "PATCH" and re.fullmatch(r"/api/sessions/[^/]+", path):
                    # T812: moving a session under a project (or to another
                    # cwd) is a project choice, so `projects.select` gates it
                    # even for a guest that may otherwise manage the session.
                    if body.get("project") is not None or body.get("cwd") is not None:
                        extra.append("projects.select")
                if extra:
                    return (*caps, *extra)
            return caps
    return None


# ------------------------------------------------------------------ identity
def code_id_of(digest: bytes | None) -> str | None:
    """`base64url(sha256(code))` — the policy key for one pairing code.

    Only the digest is used: the code itself is never stored, and the digest is
    never sent back to a client (it is credential material).
    """
    if not digest:
        return None
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def is_guest(actor: dict[str, Any] | None) -> bool:
    """`actor` defaults to the host: an old caller is never treated as a guest."""
    return bool(actor) and actor.get("kind") == "guest"


def is_host_access(actor: dict[str, Any] | None) -> bool:
    """T1303: may this actor act with **host-level** abilities?

    True for the machine owner (anything that is not a guest) and for a guest
    whose user row carries `role == "host"` (minted only by `nini pair --host`
    from a real host). A host-level guest is host-equivalent for every runtime
    ability, session/event scope, approval and quota rule; the two host-only
    management APIs (`/api/policy/**`, `/api/guest/**`) keep their own
    `is_guest` refusal and never widen.
    """
    if not is_guest(actor):
        return True
    return str((actor or {}).get("role") or "") == ROLE_HOST


# ---------------------------------------------------------------------- roles
def is_super_admin(actor: dict[str, Any] | None) -> bool:
    """The **only** implementation of "may this caller act as a super admin".

    The machine owner (anything that is not a guest — a real `/ws` peer, a
    REST call, `actor = None`) is always a super admin: they hold the token and
    the files. A paired visitor is one when the user that holds their pairing
    code carries `role == "admin"` **or** `role == "host"` (T1303: a host-level
    guest is host-equivalent), which `resolve_actor` put on the actor dict from
    `guest_users.role`.

    A raw actor without a resolved role is a **member**: fail closed, never
    "unknown therefore trusted".
    """
    if is_host_access(actor):
        return True
    return str((actor or {}).get("role") or "") == ROLE_ADMIN


def resolve_actor(state: Any, actor: dict[str, Any] | None) -> dict[str, Any]:
    """Return `actor` with its `role` filled in from the guest table.

    Called per RPC call (and once per socket) rather than once per connection:
    a host who demotes a visitor must see the change on the next request, not
    after a reconnect.
    """
    resolved = dict(actor or {"kind": "host", "code_id": None, "channel": None})
    if not is_guest(resolved):
        resolved["kind"] = "host"
        resolved["role"] = ROLE_HOST
        return resolved
    code_id = resolved.get("code_id")
    pairing = getattr(getattr(state, "relay", None), "pairing", None)
    role = ROLE_MEMBER
    if pairing is not None and code_id:
        with contextlib.suppress(Exception):
            role = str(pairing.role_for_code(code_id) or ROLE_MEMBER)
    # T1303: `host` is a stored role too (minted only by `nini pair --host`).
    # Preserve it; every other stored value collapses to member (fail closed).
    resolved["role"] = role if role in (ROLE_ADMIN, ROLE_HOST) else ROLE_MEMBER
    return resolved


def actor_role(actor: dict[str, Any] | None) -> str:
    """`host` / `admin` / `member` for **this** caller (`GET /api/info`).

    Never resolves anybody else's role: the answer is derived from the actor
    this request already carries.

    T1303: a host-**level** guest (`role == "host"`) answers `"admin"`, not
    `"host"`. Clients use `actor_role == "host"` to mean "the local machine
    owner", which is the only caller that may open the local-only
    `/api/policy` and `/api/guest` management APIs; a paired host-level guest
    must not be shown that UI. `"admin"` is already accepted by the clients'
    `isSuperAdminRole`, while runtime abilities come from `effective`.
    """
    role = (actor or {}).get("role")
    if is_guest(actor) and role == ROLE_HOST:
        return ROLE_ADMIN
    if isinstance(role, str) and role in (*ROLES, ROLE_HOST):
        return role
    return ROLE_MEMBER if is_guest(actor) else ROLE_HOST


def actor_from_socket(socket: Any) -> dict[str, Any]:
    """Build the actor at the `serve_stream` boundary.

    The marker is set by the transport itself (`RelayChannel`, `SecureChannel`),
    never inferred from `scope["client"]`: a synthetic or spoofed peer address
    cannot promote a guest.
    """
    if getattr(socket, "is_guest", False):
        return {
            "kind": "guest",
            "code_id": code_id_of(getattr(socket, "pairing_digest", None)),
            "channel": getattr(socket, "ch", None),
        }
    return {"kind": "host", "code_id": None, "channel": None}


# -------------------------------------------------------------------- audit
@dataclass(slots=True)
class GuestAudit:
    """In-memory ring of denials/asks; never persisted, never carries a body."""

    capacity: int = AUDIT_CAPACITY
    _records: deque[dict[str, Any]] = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        self._records = deque(maxlen=self.capacity)

    def record(
        self,
        event: str,
        actor: dict[str, Any] | None,
        capability: str | None,
        *,
        method: str | None = None,
        path: str | None = None,
        decision: str | None = None,
        by: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        actor = actor or {}
        entry = {
            "type": event,
            "code_id": actor.get("code_id"),
            "channel": actor.get("channel"),
            "capability": capability,
            "method": method,
            "path": path,
            "at": iso(now()),
        }
        # T804 rule ④: a host-only approval/denial also names who decided and
        # which client/pipe they used. Left out unless provided, so the
        # pre-T804 `guest.denied` / `guest.ask` shape is unchanged.
        if decision is not None:
            entry["decision"] = decision
        if by is not None:
            entry["by"] = by
        if extra:
            # T1247 appendix-2: policy-change rows carry who/before/after/target
            # (and never a request body / credential).
            entry.update(extra)
        self._records.append(entry)
        return entry

    def recent(self, limit: int | None = None) -> list[dict[str, Any]]:
        items = list(self._records)
        if limit is not None and limit >= 0:
            return items[-limit:] if limit else []
        return items

    def __len__(self) -> int:
        return len(self._records)


def record_denial(
    state: Any,
    actor: dict[str, Any] | None,
    capability: str | None,
    decision: str,
    *,
    method: str | None = None,
    path: str | None = None,
) -> None:
    """Append `guest.denied` (deny) or `guest.ask` (ask) when a policy object exists."""
    audit = getattr(state, "guest_audit", None)
    if audit is None:
        return
    event = "guest.ask" if decision == ASK else "guest.denied"
    audit.record(event, actor, capability, method=method, path=path)


# ------------------------------------------------------------------- policy
class GuestPolicy:
    """The `guest_policy` table (v15) plus the built-in default.

    Three tiers, resolved in this order (§43.9.2)::

        code override  >  user template  >  default  >  built-in default

    Only bits that *differ* from the built-in default are stored, exactly like
    the pre-T824 JSON stored `codes[<id>]` as a diff, so a later change of the
    shipped default is inherited instead of frozen.

    The default map is kept in memory (it is read on every gated request and
    written by the host only); the code/user tiers are read from the database on
    demand, which is what makes "change the user template" apply to an already
    connected code **without a reconnect** — and what keeps a second writer
    inside a transaction honest.
    """

    def __init__(
        self,
        path: str | Path,
        *,
        users: Any | None = None,
        persist: bool = True,
        clock: Callable[[], float] = time.time,
    ) -> None:
        #: The sqlite database (`settings.db_path`), not a JSON file any more.
        self.path = Path(path)
        #: Where the pre-T824 file would be; only `load()` reads it.
        self.legacy_path = self.path.parent / FILE_NAME
        #: Anything with `user_for_code(code_id) -> str | None` (the middle tier).
        self.users = users
        self.persist = bool(persist)
        self.clock = clock
        self._lock = threading.RLock()
        self._conn = guest_db.connect(self.path, persist=self.persist)
        self._default: dict[str, str] = default_states()
        #: Evidence for the caller/log: what the one migration pass imported.
        self.migrated = {"default": 0, "codes": 0}
        #: T1218: what this boot's one-time upgrade migration granted (empty
        #: once the marker is present, or when no code needed a grant).
        self.migrations: list[dict[str, Any]] = []

    # -- lifecycle -----------------------------------------------------
    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def __enter__(self) -> GuestPolicy:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def load(self) -> GuestPolicy:
        """Migrate `guest-policy.json` once, then read the default tier.

        A corrupt or unreadable file is logged and **left exactly as it was**;
        the built-in default applies and the daemon keeps serving.
        """
        with self._lock:
            if self.persist:
                self._migrate_legacy_file()
            self._reload_default()
            if self.persist:
                self._migrate_tool_grants()
        return self

    def write(self) -> None:
        """No-op, kept for the pre-T824 API: every mutation commits itself.

        The old implementation rewrote the whole document by hand; now each
        setter validates first and then commits one transaction, so there is
        never a half-written policy to flush.
        """

    # -- query ---------------------------------------------------------
    def state(self, capability: str, code_id: str | None = None) -> str:
        """Tri-state for one bit under one code: code > user > default."""
        if capability not in CAPABILITY_SET:
            return DENY
        if code_id:
            override = self._override("code", code_id, capability)
            if override is not None:
                return override
            user_id = self.users.user_for_code(code_id) if self.users is not None else None
            if user_id:
                template = self._override("user", user_id, capability)
                if template is not None:
                    return template
        return self._default.get(capability, DENY)

    def effective(self, code_id: str | None = None) -> dict[str, str]:
        """All 36 bits for one code, in three queries instead of 36."""
        return self.effective_and_source(code_id)[0]

    def effective_and_source(self, code_id: str | None = None) -> tuple[dict[str, str], str]:
        """`(bits, tier)` for one code — the single implementation of the 3 tiers.

        `tier` is the **highest tier that actually contributed a bit**:
        `code` when the code carries at least one stored override, else `user`
        when the template of the user holding it does, else `default`. Stored
        rows are diffs, so "has a row" already means "changed something", and a
        tier that matches what it inherits is never stored (`_put_overrides`).

        `host` is deliberately **not** a tier: the machine owner is not gated at
        all, so `/api/info` answers it before asking (contract §48).
        """
        code = self._overrides("code", code_id) if code_id else {}
        user: dict[str, str] = {}
        if code_id and self.users is not None:
            user_id = self.users.user_for_code(code_id)
            if user_id:
                user = self._overrides("user", user_id)
        merged = {
            cap: code.get(cap, user.get(cap, self._default.get(cap, DENY))) for cap in CAPABILITIES
        }
        if code:
            return merged, "code"
        return merged, "user" if user else "default"

    def snapshot(self, code_id: str | None = None) -> dict[str, Any]:
        """The public `effective` object of `/api/info` for one code (§48, T834).

        Exactly two keys — the **allow-only** bit list and the tier that decided
        — and the only implementation of that projection, so `/api/info` and any
        future reader cannot drift apart.

        `ask` is excluded on purpose: the gate refuses anything that is not
        `allow` (an `ask` bit answers 403 `reason="ask"`), so a client must not
        render an affordance whose bit is merely `ask` — it would 403 on click.
        """
        effective, source = self.effective_and_source(code_id)
        return {
            "capabilities": [cap for cap in CAPABILITIES if effective.get(cap) == ALLOW],
            "source": source,
        }

    def default(self) -> dict[str, str]:
        return dict(self._default)

    def codes(self) -> dict[str, dict[str, str]]:
        return self._all_overrides("code")

    def user_template(self, user_id: str) -> dict[str, str]:
        """The stored bits of one user's template (diffs against the default)."""
        return self._overrides("user", user_id)

    def user_effective(self, user_id: str) -> dict[str, str]:
        """What a code of this user gets when it has no override of its own."""
        template = self._overrides("user", user_id)
        return {cap: template.get(cap, self._default.get(cap, DENY)) for cap in CAPABILITIES}

    def as_document(self) -> dict[str, Any]:
        return {"default": dict(self._default), "codes": self.codes()}

    def _base_for_code(self, code_id: str) -> dict[str, str]:
        """What a code would get **without** its own override (user template > default).

        The code tier is stored as a delta against this, not against the shipped
        default: otherwise "this one code gets the default" would be impossible
        to express once a user template widened it, and the three tiers would
        collapse into two.
        """
        user_id = self.users.user_for_code(code_id) if self.users is not None else None
        if user_id:
            return self.user_effective(user_id)
        return dict(self._default)

    # -- mutate --------------------------------------------------------
    def set_default(self, updates: dict[str, str]) -> dict[str, str]:
        validated = validate_states(updates)
        with self._lock, guest_db.txn(self._conn):
            merged = {**self._default, **validated}
            self._put_default(merged)
            self._default = merged
        return self.default()

    def set_code(self, code_id: str, updates: dict[str, str]) -> dict[str, str]:
        """Replace one code's override set, storing only diffs from what it inherits."""
        code_id = _require_code_id(code_id)
        validated = validate_states(updates)
        base = self._base_for_code(code_id)
        override = {cap: val for cap, val in validated.items() if base.get(cap, DENY) != val}
        with self._lock, guest_db.txn(self._conn):
            self._put_overrides("code", code_id, override)
        return dict(override)

    def set_user(self, user_id: str, updates: dict[str, str]) -> dict[str, str]:
        """Replace one user's template (the tier between a code and the default)."""
        user_id = _require_code_id(user_id)
        validated = validate_states(updates)
        override = {cap: val for cap, val in validated.items() if self._default[cap] != val}
        with self._lock, guest_db.txn(self._conn):
            self._put_overrides("user", user_id, override)
        return dict(override)

    def apply(
        self,
        *,
        default: dict[str, str] | None = None,
        codes: dict[str, dict[str, str]] | None = None,
    ) -> None:
        """Validate the whole request, then commit once (no partial policy)."""
        validated_default = validate_states(default) if default is not None else None
        validated_codes: dict[str, dict[str, str]] = {}
        for code_id, overrides in (codes or {}).items():
            validated_codes[_require_code_id(code_id)] = validate_states(overrides)
        with self._lock, guest_db.txn(self._conn):
            merged = {**self._default, **(validated_default or {})}
            if validated_default is not None:
                self._put_default(merged)
            for code_id, overrides in validated_codes.items():
                base = dict(merged)
                user_id = self.users.user_for_code(code_id) if self.users is not None else None
                if user_id:
                    base = {**merged, **self._overrides("user", user_id)}
                override = {
                    cap: val for cap, val in overrides.items() if base.get(cap, DENY) != val
                }
                self._put_overrides("code", code_id, override)
            self._default = merged

    def drop_user(self, user_id: str) -> None:
        """Forget one user's template (called when the user row is deleted)."""
        with self._lock, guest_db.txn(self._conn):
            self._conn.execute("DELETE FROM guest_policy WHERE scope='user' AND ref=?", (user_id,))

    def drop_code(self, code_id: str) -> None:
        """Forget one code's override (not called on revoke: history stays)."""
        with self._lock, guest_db.txn(self._conn):
            self._conn.execute("DELETE FROM guest_policy WHERE scope='code' AND ref=?", (code_id,))

    # -- sqlite plumbing -----------------------------------------------
    def _reload_default(self) -> None:
        stored = self._overrides("default", "")
        default = default_states()
        default.update(stored)
        self._default = default

    def _override(self, scope: str, ref: str, capability: str) -> str | None:
        # Every read on `self._conn` is serialized with `self._lock`: the
        # route handlers now run on the threadpool (T1128), and a read must
        # not observe the DELETE→INSERT window of another thread's txn.
        with self._lock:
            cursor = self._conn.execute(
                "SELECT state FROM guest_policy WHERE scope=? AND ref=? AND capability=?",
                (scope, ref, capability),
            )
            row = cursor.fetchone()
        if row is None or row[0] not in DECISIONS:
            return None
        return str(row[0])

    def _overrides(self, scope: str, ref: str | None) -> dict[str, str]:
        if ref is None:
            return {}
        with self._lock:
            cursor = self._conn.execute(
                "SELECT capability, state FROM guest_policy WHERE scope=? AND ref=?",
                (scope, ref),
            )
            rows = cursor.fetchall()
        return {
            str(row[0]): str(row[1])
            for row in rows
            if row[0] in CAPABILITY_SET and row[1] in DECISIONS
        }

    def _all_overrides(self, scope: str) -> dict[str, dict[str, str]]:
        with self._lock:
            cursor = self._conn.execute(
                "SELECT ref, capability, state FROM guest_policy WHERE scope=?", (scope,)
            )
            rows = cursor.fetchall()
        out: dict[str, dict[str, str]] = {}
        for ref, capability, state in rows:
            if capability not in CAPABILITY_SET or state not in DECISIONS:
                continue
            out.setdefault(str(ref), {})[str(capability)] = str(state)
        return out

    def _put_default(self, merged: dict[str, str]) -> None:
        builtin = default_states()
        diff = {cap: val for cap, val in merged.items() if builtin.get(cap) != val}
        self._put_overrides("default", "", diff)
        self.migrated["default"] = len(diff)

    def _put_overrides(self, scope: str, ref: str, overrides: dict[str, str]) -> None:
        """Replace every row of `(scope, ref)` with `overrides` (caller in a txn)."""
        self._conn.execute("DELETE FROM guest_policy WHERE scope=? AND ref=?", (scope, ref))
        if not overrides:
            return
        self._conn.executemany(
            "INSERT INTO guest_policy(scope, ref, capability, state) VALUES(?,?,?,?)",
            [(scope, ref, capability, state) for capability, state in overrides.items()],
        )

    # -- T1218 upgrade migration ---------------------------------------
    def _migration_done(self, ref: str) -> bool:
        """True when the one-time migration `ref` already ran on this database."""
        row = self._conn.execute(
            "SELECT 1 FROM guest_policy WHERE scope=? AND ref=? AND capability=? AND state='done'",
            (UPGRADE_MIGRATION_SCOPE, ref, UPGRADE_MIGRATION_MARKER_CAPABILITY),
        ).fetchone()
        return row is not None

    def _known_codes(self) -> list[str]:
        """Every code id this database knows: override refs + guest_users rows."""
        codes: set[str] = {
            str(row[0])
            for row in self._conn.execute(
                "SELECT DISTINCT ref FROM guest_policy WHERE scope='code'"
            )
            if row[0]
        }
        try:
            rows = self._conn.execute("SELECT codes FROM guest_users").fetchall()
        except sqlite3.Error:
            rows = []
        for (raw,) in rows:
            parsed: Any = raw
            if isinstance(raw, str):
                try:
                    parsed = json.loads(raw)
                except ValueError:
                    continue
            if not isinstance(parsed, list):
                continue
            for item in parsed:
                if isinstance(item, dict):
                    code_id = item.get("code_id")
                    if isinstance(code_id, str) and code_id:
                        codes.add(code_id)
        return sorted(codes)

    def _migrate_tool_grants(self) -> None:
        """One-shot: codes explicitly granted select/create also get agents.tools.

        Only bits stored as an explicit code override or user template count —
        a built-in default (all three bits are deny in `default_states()`) is
        never treated as a grant.  The grant is an ordinary code override, so
        the host can revoke it later; the marker row makes the pass one-shot, so
        the next boot will not re-add what the host removed.
        """
        if self._migration_done(UPGRADE_MIGRATION_REF):
            return
        grants: list[dict[str, Any]] = []
        with self._lock, guest_db.txn(self._conn):
            if self._migration_done(UPGRADE_MIGRATION_REF):
                return
            for code_id in self._known_codes():
                code_over = self._overrides("code", code_id)
                user_id = self.users.user_for_code(code_id) if self.users is not None else None
                user_over = self._overrides("user", user_id) if user_id else {}
                effective, _source = self.effective_and_source(code_id)
                if effective.get("agents.tools") == ALLOW:
                    continue
                sources = [
                    cap
                    for cap in UPGRADE_MIGRATION_SOURCE_BITS
                    if effective.get(cap) == ALLOW
                    and (code_over.get(cap) == ALLOW or user_over.get(cap) == ALLOW)
                ]
                if not sources:
                    continue
                override = {**code_over, "agents.tools": ALLOW}
                base = self._base_for_code(code_id)
                stored = {cap: val for cap, val in override.items() if base.get(cap, DENY) != val}
                self._put_overrides("code", code_id, stored)
                grants.append(
                    {
                        "code_id": code_id,
                        "capability": "agents.tools",
                        "state": ALLOW,
                        "reason": "T1218",
                        "sources": sources,
                    }
                )
            self._conn.execute(
                "INSERT OR REPLACE INTO guest_policy(scope, ref, capability, state)"
                " VALUES(?,?,?,?)",
                (
                    UPGRADE_MIGRATION_SCOPE,
                    UPGRADE_MIGRATION_REF,
                    UPGRADE_MIGRATION_MARKER_CAPABILITY,
                    "done",
                ),
            )
        self.migrations = grants
        if grants:
            log.warning(
                "T1218 upgrade migration granted agents.tools to %d code(s) that already held "
                "agents.select/sessions.create; visible in GET /api/policy/guest migrations",
                len(grants),
            )

    # -- legacy migration ----------------------------------------------
    def _migrate_legacy_file(self) -> None:
        """`guest-policy.json` → rows, then rename the file (never rewrite it).

        All-or-nothing: the rows and the rename happen only after the whole
        document parsed and one transaction committed.
        """
        path = self.legacy_path
        if not path.exists():
            return
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            log.warning("%s is unreadable; using the built-in default", path)
            return
        if not isinstance(raw, dict):
            log.warning("%s is not a JSON object; using the built-in default", path)
            return
        default, codes = _parse_document(raw)
        try:
            with self._lock, guest_db.txn(self._conn):
                builtin = default_states()
                self._put_overrides(
                    "default", "", {cap: val for cap, val in default.items() if builtin[cap] != val}
                )
                for code_id, overrides in codes.items():
                    self._put_overrides(
                        "code",
                        code_id,
                        {cap: val for cap, val in overrides.items() if default[cap] != val},
                    )
            self.migrated = {
                "default": len([cap for cap, val in default.items() if builtin[cap] != val]),
                "codes": len(codes),
            }
        except sqlite3.Error:
            log.warning("could not migrate %s; it is left untouched", path, exc_info=True)
            return
        if codes or self.migrated["default"]:
            log.info(
                "migrated guest policy from %s (%d default bit(s), %d code override(s))",
                path,
                self.migrated["default"],
                self.migrated["codes"],
            )
        guest_db.rename_aside(path)


class PolicyError(ValueError):
    """An unknown capability bit or an invalid tri-state value."""


def validate_states(mapping: Any) -> dict[str, str]:
    if not isinstance(mapping, dict):
        raise PolicyError("policy must be an object of {capability: allow|ask|deny}")
    validated: dict[str, str] = {}
    for capability, value in mapping.items():
        if capability not in CAPABILITY_SET:
            raise PolicyError(f"unknown capability {capability!r}")
        if not isinstance(value, str) or value not in DECISIONS:
            raise PolicyError(
                f"invalid value {value!r} for {capability!r}; use one of {list(DECISIONS)}"
            )
        validated[capability] = value
    return validated


def _require_code_id(code_id: Any) -> str:
    if not isinstance(code_id, str) or not code_id.strip():
        raise PolicyError("code_id must be a non-empty string")
    if len(code_id) > 128:
        raise PolicyError("code_id is too long")
    return code_id.strip()


def _parse_document(raw: Any) -> tuple[dict[str, str], dict[str, dict[str, str]]]:
    """Merge a stored document over the built-in default, ignoring bad entries."""
    default = default_states()
    codes: dict[str, dict[str, str]] = {}
    if not isinstance(raw, dict):
        return default, codes
    stored_default = raw.get("default")
    if isinstance(stored_default, dict):
        for capability, value in stored_default.items():
            if capability in CAPABILITY_SET and value in DECISIONS:
                default[capability] = value
    stored_codes = raw.get("codes")
    if isinstance(stored_codes, dict):
        for code_id, overrides in stored_codes.items():
            if not isinstance(code_id, str) or not isinstance(overrides, dict):
                continue
            clean = {
                capability: value
                for capability, value in overrides.items()
                if capability in CAPABILITY_SET and value in DECISIONS
            }
            if clean:
                codes[code_id] = clean
    return default, codes


def policy_path(home: str | Path) -> Path:
    """The legacy `guest-policy.json` path (migration input only)."""
    return Path(home).expanduser() / FILE_NAME


__all__ = [
    "ALLOW",
    "ASK",
    "AUDIT_CAPACITY",
    "CAPABILITIES",
    "CAPABILITY_SET",
    "CREATE_SELECT_FIELDS",
    "DECISIONS",
    "DEFAULT_ALLOW",
    "DENY",
    "GuestAudit",
    "GuestPolicy",
    "PolicyError",
    "ROLES",
    "ROLE_ADMIN",
    "ROLE_HOST",
    "ROLE_MEMBER",
    "ROUTE_RULES",
    "TOOLLESS_ENGINES",
    "actor_from_socket",
    "actor_role",
    "code_id_of",
    "default_states",
    "engine_of",
    "is_guest",
    "is_host_access",
    "is_super_admin",
    "policy_path",
    "record_denial",
    "required_capabilities",
    "resolve_actor",
    "session_tool_capabilities",
    "validate_states",
]
