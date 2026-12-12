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


def _payload(request: Request) -> dict[str, Any]:
    policy = _policy(request)
    codes = policy.codes()
    return {
        "default": policy.default(),
        "codes": codes,
        "effective": {code_id: policy.effective(code_id) for code_id in codes},
        "capabilities": list(gp.CAPABILITIES),
    }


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
        if "default" in body or "codes" in body:
            codes = body.get("codes")
            if codes is not None and not isinstance(codes, dict):
                raise gp.PolicyError("codes must be an object of {code_id: overrides}")
            policy.apply(default=body.get("default"), codes=codes or {})
        else:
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
    return {"code_id": code_id, "override": override, "effective": policy.effective(code_id)}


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
    return {"code_id": code_id, "override": override, "effective": policy.effective(code_id)}
