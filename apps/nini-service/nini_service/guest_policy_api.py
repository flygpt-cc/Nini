"""Host-only policy API for guest capabilities (contract §43.6 / §44.3).

`GET/PUT /api/policy/guest` and `GET/PUT /api/policy/guest/{entry_id}` let the
machine owner widen or narrow what a pairing code may do. They are **host
only**: a guest that could rewrite its own policy would escalate in one
request, so a guest is refused here even if some capability were mistakenly set
to `allow`. The RPC gate already treats `/api/policy/**` as host-only; the
explicit check below is the second lock.

**T918:** a code is addressed on the wire by its stable `PairingEntry.id`
(`entry_id`, uuid) — never by its digest. The digest stays inside the daemon as
the `guest_policy` code-tier ref and the KDF key; every response, path
parameter, audit target and migration record translates it through the pairing
store, and an unresolved digest is omitted rather than leaked.
"""

from __future__ import annotations

import copy
import sqlite3
import time
from typing import Any, NoReturn

from fastapi import APIRouter, Query, Request

from nini_service import guest_policy as gp
from nini_service.approvals import MODES, ApprovalPolicy
from nini_service.errors import ApiError, not_found, store_busy
from nini_service.pairing_store import PairingStore

router = APIRouter(prefix="/api/policy")


def _rethrow_busy(exc: sqlite3.OperationalError, started: float) -> NoReturn:
    """T1128: locked/busy on the service-owned connection is §52 `503 store_busy`.

    The route is a plain `def` (FastAPI runs it on the threadpool), so the
    SQLite busy wait never blocks the event loop the core bigram indexer needs
    to finish its batch. If a neighbour still holds the file longer than the
    busy window, answer the documented 503 + retry hint instead of a bare 500.
    """
    message = str(exc).lower()
    if "locked" not in message and "busy" not in message:
        raise exc
    raise store_busy(waited_ms=int((time.monotonic() - started) * 1000))


def _actor(request: Request) -> dict[str, Any]:
    actor = getattr(request.state, "actor", None)
    if isinstance(actor, dict):
        return actor
    return {"kind": "host", "code_id": None, "channel": None}


def _require_host(request: Request) -> None:
    if gp.is_guest(_actor(request)):
        raise ApiError(
            403,
            "guest_forbidden",
            "only the host may read or change the guest policy",
            extra={"capability": "guest.policy", "reason": "host_only"},
        )


def _policy(request: Request) -> gp.GuestPolicy:
    return request.app.state.guest_policy


def _store(request: Request) -> PairingStore | None:
    pairing = getattr(getattr(request.app.state, "relay", None), "pairing", None)
    return pairing if isinstance(pairing, PairingStore) else pairing


def _entry_id_for_digest(request: Request, digest: str | None) -> str | None:
    if not digest:
        return None
    store = _store(request)
    if store is None:
        return None
    entry = store.entry_for(digest)
    return entry.id if entry is not None and entry.id else None


def _digest_for_entry_id(request: Request, entry_id: str) -> str:
    store = _store(request)
    entry = store.by_id(entry_id) if store is not None else None
    if entry is None:
        raise not_found(f"unknown pairing {entry_id}")
    return entry.code_sha256


def _public_codes(request: Request, policy: gp.GuestPolicy) -> dict[str, dict[str, str]]:
    """`guest_policy` code overrides keyed by `entry_id` (never by digest)."""
    out: dict[str, dict[str, str]] = {}
    for digest, override in policy.codes().items():
        entry_id = _entry_id_for_digest(request, digest)
        if entry_id is not None:
            out[entry_id] = override
    return out


def _snapshot(request: Request) -> dict[str, Any]:
    """Current policy tiers (deep copy) for the audit's `before`/`after`."""
    policy = _policy(request)
    approvals = getattr(request.app.state, "approvals", None)
    return copy.deepcopy(
        {
            "default": policy.default(),
            "codes": _public_codes(request, policy),
            "approval": approvals.policy.as_json() if approvals is not None else None,
        }
    )


def _audit_change(
    request: Request,
    action: str,
    *,
    target: dict[str, Any],
    before: Any,
    after: Any,
) -> None:
    """T1247 appendix-2: record who changed which policy, before/after, when.

    Lands in the existing host-only `guest_audit` ring as
    `guest.policy.updated` (read by `GET /api/policy/guest/audit`). Carries only
    capability maps / mode / timestamps / `entry_id` — no request body or digest.
    """
    audit = getattr(request.app.state, "guest_audit", None)
    if audit is None:
        return
    actor = _actor(request)
    who = "guest" if gp.is_guest(actor) else "host"
    audit.record(
        "guest.policy.updated",
        actor,
        None,
        method=request.method,
        path=str(request.url.path),
        extra={
            "who": who,
            "action": action,
            "target": target,
            "before": before,
            "after": after,
        },
    )


def _applies(request: Request) -> tuple[bool, str | None]:
    """T965: do per-code overrides take effect under the current e2e setting?

    `e2e=off` has no §17 digest, so `actor.code_id` is always `null` and only
    the default tier is ever consulted (§43.1). Per-code rows can still be
    saved (the host may configure before turning sealing on), but the API must
    say so explicitly instead of returning an indistinguishable 200.
    """
    settings = getattr(request.app.state, "settings", None)
    if bool(getattr(settings, "e2e_required", True)):
        return True, None
    return False, "e2e_off"


def _public_migrations(request: Request, policy: gp.GuestPolicy) -> list[dict[str, Any]]:
    """T918: migration records name `entry_id`; the stored digest never goes out."""
    out: list[dict[str, Any]] = []
    for item in getattr(policy, "migrations", []):
        digest = str(item.get("code_id") or "")
        public = {key: value for key, value in item.items() if key != "code_id"}
        public["entry_id"] = _entry_id_for_digest(request, digest)
        out.append(public)
    return out


def _public_audit_item(request: Request, item: dict[str, Any]) -> dict[str, Any]:
    """Translate an internal audit row's digest to `entry_id` on the wire (T918)."""
    public = dict(item)
    digest = public.pop("code_id", None)
    if "entry_id" not in public:
        public["entry_id"] = _entry_id_for_digest(request, digest)
    return public


def _payload(request: Request) -> dict[str, Any]:
    policy = _policy(request)
    approvals = getattr(request.app.state, "approvals", None)
    applies, reason = _applies(request)
    public_codes: dict[str, dict[str, str]] = {}
    effective: dict[str, dict[str, str]] = {}
    for digest, override in policy.codes().items():
        entry_id = _entry_id_for_digest(request, digest)
        if entry_id is None:
            continue
        public_codes[entry_id] = override
        effective[entry_id] = policy.effective(digest)
    return {
        "default": policy.default(),
        "codes": public_codes,
        "effective": effective,
        # T965: visible on the main payload too — the host can tell at a glance
        # that per-code overrides are stored but not in force right now.
        "policy_applies": {"code_overrides": applies, "reason": reason},
        "capabilities": list(gp.CAPABILITIES),
        # T1218: what the one-time upgrade migration auto-granted this boot so
        # the host UI can show "升级自动授予，可关闭" instead of a silent change.
        "migrations": _public_migrations(request, policy),
        # T804: `policy.approval` — who answers an `ask` bit. Readable here so a
        # host UI can show "guest asks go to you" vs "guest asks are refused".
        "approval": approvals.policy.as_json() if approvals is not None else None,
    }


def _apply_approval(request: Request, body: Any) -> None:
    """Update `policy.approval` (in memory; see `approvals` module docstring)."""
    approvals = getattr(request.app.state, "approvals", None)
    if approvals is None:
        raise gp.PolicyError("approval policy is unavailable")
    if not isinstance(body, dict):
        raise gp.PolicyError("approval must be an object of {mode, timeout_s}")
    current = approvals.policy
    updates = {key: body[key] for key in ("mode", "timeout_s") if key in body}
    unknown = set(body) - {"mode", "timeout_s"}
    if unknown:
        raise gp.PolicyError(f"unknown approval setting(s) {sorted(unknown)}")
    merged = ApprovalPolicy(
        mode=updates.get("mode", current.mode),
        timeout_s=updates.get("timeout_s", current.timeout_s),
    )
    if "mode" in updates and merged.mode != str(updates["mode"]).strip().lower():
        raise gp.PolicyError(f"approval.mode must be one of {list(MODES)}")
    approvals.policy = merged


@router.get("/guest")
def get_guest_policy(request: Request) -> dict[str, Any]:
    _require_host(request)
    return _payload(request)


@router.put("/guest")
def put_guest_policy(
    request: Request,
    body: dict[str, Any],
) -> dict[str, Any]:
    """Update the default map (and optionally several per-code overrides).

    T1128: sync `def` on purpose — FastAPI runs it in the threadpool, so the
    `BEGIN IMMEDIATE` busy wait cannot stall the event loop (the core bigram
    indexer writes on the same file and needs the loop to commit its batch;
    blocking it turned a 5 ms lock into a 5.3 s mutual stall → 500).
    """
    _require_host(request)
    started = time.monotonic()
    policy = _policy(request)
    try:
        before = _snapshot(request)
        try:
            if "approval" in body:
                _apply_approval(request, body.get("approval"))
            if "default" in body or "codes" in body:
                codes = body.get("codes")
                if codes is not None and not isinstance(codes, dict):
                    raise gp.PolicyError("codes must be an object of {entry_id: overrides}")
                translated: dict[str, dict[str, str]] = {}
                for entry_id, overrides in (codes or {}).items():
                    store = _store(request)
                    entry = store.by_id(entry_id) if store is not None else None
                    if entry is None:
                        raise gp.PolicyError(f"unknown entry_id {entry_id!r}")
                    translated[entry.code_sha256] = overrides
                policy.apply(default=body.get("default"), codes=translated)
            elif "approval" not in body:
                policy.apply(default=body)
        except gp.PolicyError as exc:
            raise ApiError(422, "invalid_policy", str(exc)) from None
        _audit_change(
            request,
            "update_guest_policy",
            target={"kind": "default"},
            before=before,
            after=_snapshot(request),
        )
        return _payload(request)
    except sqlite3.OperationalError as exc:
        _rethrow_busy(exc, started)


@router.get("/guest/denied")
def get_guest_denied(
    request: Request,
    limit: int = Query(default=50, ge=0, le=gp.AUDIT_CAPACITY),
) -> dict[str, Any]:
    _require_host(request)
    audit = getattr(request.app.state, "guest_audit", None)
    raw = audit.recent(limit) if audit is not None else []
    items = [_public_audit_item(request, item) for item in raw]
    return {"items": items, "total": len(audit) if audit is not None else 0}


@router.get("/guest/audit")
def get_policy_audit(
    request: Request,
    limit: int = Query(default=50, ge=0, le=gp.AUDIT_CAPACITY),
) -> dict[str, Any]:
    """T1247 appendix-2: policy-change audit (who / target / before / after / at).

    Host-only. Filtered from the existing in-memory audit ring to
    `guest.policy.*` rows (changes + migration grants), newest last.
    """
    _require_host(request)
    audit = getattr(request.app.state, "guest_audit", None)
    all_items = (
        [item for item in audit.recent() if str(item.get("type") or "").startswith("guest.policy.")]
        if audit is not None
        else []
    )
    items = [_public_audit_item(request, item) for item in (all_items[-limit:] if limit else [])]
    return {"items": items, "total": len(all_items)}


@router.get("/guest/{entry_id}")
def get_code_policy(request: Request, entry_id: str) -> dict[str, Any]:
    _require_host(request)
    policy = _policy(request)
    digest = _digest_for_entry_id(request, entry_id)
    override = policy.codes().get(digest, {})
    applies, reason = _applies(request)
    return {
        "entry_id": entry_id,
        "override": override,
        "effective": policy.effective(digest),
        # T965: read-only visibility — `applies:false` + reason `e2e_off` when
        # the current configuration can never reach the code tier.
        "applies": applies,
        "reason": reason,
    }


@router.put("/guest/{entry_id}")
def put_code_policy(
    request: Request,
    entry_id: str,
    body: dict[str, Any],
) -> dict[str, Any]:
    _require_host(request)
    started = time.monotonic()
    policy = _policy(request)
    try:
        digest = _digest_for_entry_id(request, entry_id)
        before = copy.deepcopy(policy.codes().get(digest, {}))
        try:
            override = policy.set_code(digest, gp.validate_states(body))
        except gp.PolicyError as exc:
            raise ApiError(422, "invalid_policy", str(exc)) from None
        _audit_change(
            request,
            "update_code_policy",
            target={"kind": "code", "entry_id": entry_id},
            before=before,
            after=copy.deepcopy(override),
        )
        applies, reason = _applies(request)
        return {
            "entry_id": entry_id,
            "override": override,
            "effective": policy.effective(digest),
            "applies": applies,
            "reason": reason,
        }
    except sqlite3.OperationalError as exc:
        _rethrow_busy(exc, started)
