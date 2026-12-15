"""Host-only policy API for guest capabilities (contract §43).

`GET/PUT /api/policy/guest` and `GET/PUT /api/policy/guest/{code_id}` let the
machine owner widen or narrow what a pairing code may do. They are **host
only**: a guest that could rewrite its own policy would escalate in one
request, so a guest is refused here even if some capability were mistakenly set
to `allow`. The RPC gate already treats `/api/policy/**` as host-only; the
explicit check below is the second lock.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query, Request

from nini_service import guest_policy as gp
from nini_service.approvals import MODES, ApprovalPolicy
from nini_service.errors import ApiError

router = APIRouter(prefix="/api/policy")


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


def _payload(request: Request) -> dict[str, Any]:
    policy = _policy(request)
    codes = policy.codes()
    approvals = getattr(request.app.state, "approvals", None)
    applies, reason = _applies(request)
    return {
        "default": policy.default(),
        "codes": codes,
        "effective": {code_id: policy.effective(code_id) for code_id in codes},
        # T965: visible on the main payload too — the host can tell at a glance
        # that per-code overrides are stored but not in force right now.
        "policy_applies": {"code_overrides": applies, "reason": reason},
        "capabilities": list(gp.CAPABILITIES),
        # T1218: what the one-time upgrade migration auto-granted this boot so
        # the host UI can show "升级自动授予，可关闭" instead of a silent change.
        "migrations": list(getattr(policy, "migrations", [])),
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
async def get_guest_policy(request: Request) -> dict[str, Any]:
    _require_host(request)
    return _payload(request)


@router.put("/guest")
async def put_guest_policy(
    request: Request,
    body: dict[str, Any],
) -> dict[str, Any]:
    """Update the default map (and optionally several per-code overrides)."""
    _require_host(request)
    policy = _policy(request)
    try:
        if "approval" in body:
            _apply_approval(request, body.get("approval"))
        if "default" in body or "codes" in body:
            codes = body.get("codes")
            if codes is not None and not isinstance(codes, dict):
                raise gp.PolicyError("codes must be an object of {code_id: overrides}")
            policy.apply(default=body.get("default"), codes=codes or {})
        elif "approval" not in body:
            policy.apply(default=body)
    except gp.PolicyError as exc:
        raise ApiError(422, "invalid_policy", str(exc)) from None
    return _payload(request)


@router.get("/guest/denied")
async def get_guest_denied(
    request: Request,
    limit: int = Query(default=50, ge=0, le=gp.AUDIT_CAPACITY),
) -> dict[str, Any]:
    _require_host(request)
    audit = getattr(request.app.state, "guest_audit", None)
    items = audit.recent(limit) if audit is not None else []
    return {"items": items, "total": len(audit) if audit is not None else 0}


@router.get("/guest/{code_id}")
async def get_code_policy(request: Request, code_id: str) -> dict[str, Any]:
    _require_host(request)
    policy = _policy(request)
    override = policy.codes().get(code_id, {})
    applies, reason = _applies(request)
    return {
        "code_id": code_id,
        "override": override,
        "effective": policy.effective(code_id),
        # T965: read-only visibility — `applies:false` + reason `e2e_off` when
        # the current configuration can never reach the code tier.
        "applies": applies,
        "reason": reason,
    }


@router.put("/guest/{code_id}")
async def put_code_policy(
    request: Request,
    code_id: str,
    body: dict[str, Any],
) -> dict[str, Any]:
    _require_host(request)
    policy = _policy(request)
    try:
        override = policy.set_code(code_id, gp.validate_states(body))
    except gp.PolicyError as exc:
        raise ApiError(422, "invalid_policy", str(exc)) from None
    applies, reason = _applies(request)
    return {
        "code_id": code_id,
        "override": override,
        "effective": policy.effective(code_id),
        "applies": applies,
        "reason": reason,
    }
