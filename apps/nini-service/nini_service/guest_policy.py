"""Guest capability policy (contract §43).

A relayed client ("guest") is *not* the machine owner. It reached us through a
pairing code, which is only an authentication fact — it must not imply the
right to drive a shell or rewrite settings. This module is the single source of
truth for **what a guest may do**:

* `CAPABILITIES` — every capability bit the policy can name (the 28-bit matrix
  from the task card, plus `guest.policy` for the policy API itself).
* `ROUTE_RULES` — the only truth for `(method, path) → capabilities`. A path
  that matches no rule is a **deny**; this is an allow-list, never a deny-list.
* `GuestPolicy` — reads/writes `$NINI_HOME/guest-policy.json` (mode 0600,
  atomic replace), keyed by pairing-code digest (`code_id`) so one code can be
  narrowed without touching the others. A corrupt file or an unknown bit falls
  back to the built-in default instead of crashing the daemon.
* `GuestAudit` — the last 200 refusals/asks, in memory only. The payload never
  carries a request body; `code_id` is a digest (a credential), so audit is
  readable by the host only (`GET /api/policy/guest/denied`).

Identity never comes from a peer address or a header: `server_handshake`
already learns which pairing digest matched, and `ws.serve_stream` turns that
into `actor = {"kind": "guest", "code_id": ..., "channel": ...}`.
"""

from __future__ import annotations

import base64
import contextlib
import json
import logging
import os
import re
import secrets
import threading
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nini_service.models import iso, now

log = logging.getLogger("nini_service.guest_policy")

FILE_NAME = "guest-policy.json"
AUDIT_CAPACITY = 200

ALLOW = "allow"
ASK = "ask"
DENY = "deny"
DECISIONS = (ALLOW, ASK, DENY)

# The capability matrix: 35 bits total = 34 functional bits + `guest.policy`
# (the policy API itself). The task card's "28" was a miscount; the enumerated
# list is authoritative (6 sessions / 4 agents / 4 projects / 3 files /
# 2 terminal / 14 other / 1 info / 1 policy = 35).
CAPABILITIES: tuple[str, ...] = (
    # sessions (6)
    "sessions.list",
    "sessions.read",
    "sessions.create",
    "sessions.prompt",
    "sessions.manage",
    "sessions.abort",
    # agents (4)
    "agents.list",
    "agents.use",
    "agents.select",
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
    _rule("POST", r"/api/agents/[^/]+/sessions", "sessions.create"),
    _rule("GET", r"/api/agents", "agents.list"),
    _rule("GET", r"/api/agents/[^/]+", "agents.list"),
    _rule("POST|PATCH|DELETE", r"/api/agents.*", "agents.manage"),
    # --- projects / workspaces -----------------------------------------
    _rule("GET", r"/api/projects", "projects.list"),
    _rule("GET", r"/api/workspaces", "projects.list"),
    _rule("POST", r"/api/projects", "projects.add"),
    _rule("POST", r"/api/workspaces", "projects.add"),
    _rule("DELETE", r"/api/projects/[^/]+", "projects.remove"),
    _rule("DELETE", r"/api/workspaces", "projects.remove"),
    # --- files ----------------------------------------------------------
    # `diff` is a git-flavoured read of a file, so it shares `git.read` (no
    # dedicated capability) rather than becoming a files.write.
    _rule("GET", r"/api/files/diff", "git.read"),
    _rule("GET|HEAD", r"/api/files/(?:tree|content|raw|search)", "files.read"),
    _rule("PUT|POST", r"/api/files/.*", "files.write"),
    _rule("POST", r"/api/uploads", "files.upload"),
    # --- terminal -------------------------------------------------------
    _rule(None, r"/api/shell/jobs.*", "shell.jobs"),
    # --- git ------------------------------------------------------------
    # Real GET routes are probe/status/diff; there is no GET branch (branch is
    # a POST that writes, left unmapped -> deny). Verified against the router.
    _rule("GET", r"/api/git/(?:probe|status|diff).*", "git.read"),
    _rule("POST", r"/api/git/(?:stage|unstage|discard)", "git.write"),
    # --- generated media ------------------------------------------------
    _rule(None, r"/api/media/.*", "media.generate"),
    # --- questions ------------------------------------------------------
    _rule("GET", r"/api/questions(?:/.*)?", "questions.answer"),
    _rule("POST", r"/api/questions.*", "questions.answer"),
    # --- permission approvals (a guest must not approve itself) ---------
    _rule("POST", r"/api/permissions/[^/]+", "permissions.approve"),
    # --- settings / config ---------------------------------------------
    _rule("GET", r"/api/models.*", "settings.read"),
    _rule("GET", r"/api/mcp/config", "settings.read"),
    _rule("PUT|POST|PATCH", r"/api/mcp/config", "settings.write"),
    # --- providers ------------------------------------------------------
    _rule(None, r"/api/providers.*", "providers.manage"),
    # --- MCP servers ----------------------------------------------------
    _rule(None, r"/api/mcp/.*", "mcp.manage"),
    # Card alias (`*/api/servers/*`); the live router names them `/api/mcp/*`.
    _rule(None, r"/api/servers.*", "mcp.manage"),
    # --- imports --------------------------------------------------------
    _rule(None, r"/api/import/.*", "imports.run"),
    # --- pairing / relay ------------------------------------------------
    _rule(None, r"/api/relay/.*", "pairing.manage"),
    # --- restart --------------------------------------------------------
    _rule(None, r"/api/restart.*", "restart"),
    _rule(None, r"/api/service.*", "restart"),
    # --- insights -------------------------------------------------------
    _rule(None, r"/api/insights/.*", "insights.read"),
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
    """`$NINI_HOME/guest-policy.json` (0600) plus the built-in default."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self._lock = threading.Lock()
        self._default: dict[str, str] = default_states()
        self._codes: dict[str, dict[str, str]] = {}

    # -- load/save -----------------------------------------------------
    def load(self) -> GuestPolicy:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            self._default = default_states()
            self._codes = {}
            self.write()
            return self
        except (OSError, ValueError):
            log.warning("guest-policy at %s is unreadable; using the built-in default", self.path)
            self._default = default_states()
            self._codes = {}
            return self
        self._default, self._codes = _parse_document(raw)
        return self

    def write(self) -> None:
        with self._lock:
            self._write_locked()

    def _write_locked(self) -> None:
        """Atomic replace at 0600 (`tmp` + `os.replace`); caller holds `_lock`."""
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        payload = json.dumps(self.as_document(), indent=2) + "\n"
        temporary = self.path.with_name(f".{self.path.name}.{secrets.token_hex(8)}.tmp")
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.replace(temporary, self.path)
        with contextlib.suppress(OSError):
            os.chmod(self.path, 0o600)

    def as_document(self) -> dict[str, Any]:
        return {"default": dict(self._default), "codes": _copy_codes(self._codes)}

    # -- query ---------------------------------------------------------
    def state(self, capability: str, code_id: str | None = None) -> str:
        """Tri-state for one bit under one code; falls back to the default map."""
        if capability not in CAPABILITY_SET:
            return DENY
        if code_id and code_id in self._codes:
            override = self._codes[code_id]
            if capability in override:
                return override[capability]
        return self._default.get(capability, DENY)

    def effective(self, code_id: str | None = None) -> dict[str, str]:
        return {cap: self.state(cap, code_id) for cap in CAPABILITIES}

    def default(self) -> dict[str, str]:
        return dict(self._default)

    def codes(self) -> dict[str, dict[str, str]]:
        return _copy_codes(self._codes)

    # -- mutate --------------------------------------------------------
    def set_default(self, updates: dict[str, str]) -> dict[str, str]:
        validated = validate_states(updates)
        with self._lock:
            self._default.update(validated)
            self._write_locked()
            return self.default()

    def set_code(self, code_id: str, updates: dict[str, str]) -> dict[str, str]:
        """Store only the bits that differ from the default (keeps the file small)."""
        code_id = _require_code_id(code_id)
        validated = validate_states(updates)
        with self._lock:
            override = {cap: val for cap, val in validated.items() if self._default[cap] != val}
            if override:
                self._codes[code_id] = override
            else:
                self._codes.pop(code_id, None)
            self._write_locked()
            return dict(override)

    def apply(
        self,
        *,
        default: dict[str, str] | None = None,
        codes: dict[str, dict[str, str]] | None = None,
    ) -> None:
        """Validate the whole request, then commit + write once (no partial file)."""
        validated_default = validate_states(default) if default is not None else None
        validated_codes: dict[str, dict[str, str]] = {}
        for code_id, overrides in (codes or {}).items():
            validated_codes[_require_code_id(code_id)] = validate_states(overrides)
        with self._lock:
            if validated_default:
                self._default.update(validated_default)
            for code_id, overrides in validated_codes.items():
                override = {cap: val for cap, val in overrides.items() if self._default[cap] != val}
                if override:
                    self._codes[code_id] = override
                else:
                    self._codes.pop(code_id, None)
            self._write_locked()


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


def _copy_codes(codes: dict[str, dict[str, str]]) -> dict[str, dict[str, str]]:
    return {code_id: dict(overrides) for code_id, overrides in codes.items()}


def policy_path(home: str | Path) -> Path:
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
    "ROUTE_RULES",
    "actor_from_socket",
    "code_id_of",
    "default_states",
    "is_guest",
    "policy_path",
    "record_denial",
    "required_capabilities",
    "validate_states",
]
