"""Host-only guest roster API (contract §43.9.5, T824).

A pairing code authenticates a *device*; this API manages the *people* those
codes belong to. Everything here is **host only**: a guest that could rename
itself, grant itself a bigger quota or promote itself to `admin` would escalate
in one request, so a guest is refused with `403` even before the route runs.
Two independent locks enforce that — the RPC allow-list (`/api/guest/**` matches
no rule in `guest_policy.ROUTE_RULES`, and an unmatched path is a deny) and the
explicit check in :func:`_require_host`.

The paths (all `host`):

    GET    /api/guest/users                        roster
    POST   /api/guest/users                        create a person
    GET    /api/guest/users/{id}                   one person
    PATCH  /api/guest/users/{id}                   profile / quotas / enabled
    DELETE /api/guest/users/{id}                   409 while a code still works
    PUT    /api/guest/users/{id}/template          the middle policy tier
    PATCH  /api/guest/users/{id}/role              409 when demoting the last admin
    POST   /api/guest/users/{id}/codes             attach a code
    DELETE /api/guest/users/{id}/codes/{entry_id}  revoke (row stays)
    GET    /api/guest/codes                        every code, flat

**No answer names a code by its digest** (T871, contract §43.9.5 / §44.3). A
code is `sha256(canonical_code)` in the database and in the KDF, and a 10-char
Crockford code is only ~2^50 candidates, so the digest *is* the credential after
a ~15-hour brute force. It used to be `codes[].code_id` here "because the host
owns the rows" — but a browser devtools panel, an extension, a screenshot or a
log line carries it off the machine, and §44.3 says no response body carries a
digest at all. So a row says `{id, label, created_at, expires_at, revoked_at}`
(:meth:`PairingEntry.public_json`) and the revoke path addresses the row by the
same stable `id` the message author uses (§44.2). The digest stays inside the
daemon: the stored column, `digests()`, and the policy key.
"""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from nini_service import guest_policy as gp
from nini_service import usage as usage_mod
from nini_service.errors import ApiError, not_found
from nini_service.pairing_store import (
    CodeConflict,
    GuestStoreError,
    LastAdmin,
    NameConflict,
    PairingStore,
    UnknownUser,
    UserHasActiveCodes,
)

router = APIRouter(prefix="/api/guest")


# ------------------------------------------------------------------- plumbing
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
            "only the host may read or change the guest roster",
            extra={"capability": "guest.policy", "reason": "host_only"},
        )


def _store(request: Request) -> PairingStore:
    store = getattr(getattr(request.app.state, "relay", None), "pairing", None)
    if store is None:  # pragma: no cover - the relay client always builds one
        raise ApiError(503, "guest_store_unavailable", "the guest roster is not available")
    return store


def _policy(request: Request) -> gp.GuestPolicy:
    return request.app.state.guest_policy


def _translate(exc: Exception) -> ApiError:
    """One place where a store refusal becomes the documented status code."""
    if isinstance(exc, NameConflict):
        return ApiError(409, "name_taken", f"another guest is already named {exc.args[0]!r}")
    if isinstance(exc, CodeConflict):
        return ApiError(409, "code_taken", "that pairing code already belongs to another guest")
    if isinstance(exc, UserHasActiveCodes):
        return ApiError(
            409,
            "codes_active",
            "this guest still holds a working pairing code; revoke it first",
            extra={"reason": "revoke_codes_first"},
        )
    if isinstance(exc, LastAdmin):
        return ApiError(
            409,
            "last_admin",
            "refusing to demote the only super admin",
            extra={"reason": "last_admin"},
        )
    if isinstance(exc, UnknownUser):
        return not_found(f"unknown guest {exc.args[0]}")
    if isinstance(exc, GuestStoreError):
        return ApiError(422, "invalid_guest", str(exc))
    raise exc


# --------------------------------------------------------------------- models
#: `extra="forbid"` on the *request* models: these are our own API, not a wire
#: object that must stay forward compatible. A silently ignored `role` in a
#: profile PATCH would look exactly like a successful promotion, so an unknown
#: key is a 422 instead.
_FORBID = ConfigDict(extra="forbid")


class GuestUserIn(BaseModel):
    model_config = _FORBID

    name: str | None = Field(default=None, max_length=64)
    note: str | None = Field(default=None, max_length=2000)
    avatar: str | None = Field(default=None, max_length=512)
    email: str | None = Field(default=None, max_length=254)
    tags: list[str] | None = None
    enabled: bool | None = None
    token_quota_in: int | None = Field(default=None, ge=0)
    token_quota_out: int | None = Field(default=None, ge=0)


class CodeIn(BaseModel):
    model_config = _FORBID

    code: str = Field(min_length=1, max_length=128)
    label: str | None = Field(default=None, max_length=64)


class RoleIn(BaseModel):
    model_config = _FORBID

    role: str = Field(min_length=1, max_length=16)


# ---------------------------------------------------------------------- users
@router.get("/users")
def list_users(request: Request) -> dict[str, Any]:
    _require_host(request)
    users = _store(request).users()
    return {"items": [user.as_json() for user in users], "total": len(users)}


@router.post("/users")
def create_user(request: Request, body: GuestUserIn | None = None) -> dict[str, Any]:
    _require_host(request)
    payload = body.model_dump(exclude_unset=True) if body is not None else {}
    if payload.get("enabled") is None:
        payload.pop("enabled", None)  # a null on create means "enabled"
    try:
        user = _store(request).create_user(**payload)
    except GuestStoreError as exc:
        raise _translate(exc) from None
    return {"user": user.as_json()}


@router.get("/users/{user_id}")
async def get_user(request: Request, user_id: str) -> dict[str, Any]:
    _require_host(request)
    # T1128: the store is blocking sqlite; keep the event loop free while it
    # reads (the other guest_api handlers are plain `def` and run in the
    # threadpool for the same reason).
    user = await asyncio.to_thread(_store(request).user, user_id)
    if user is None:
        raise not_found(f"unknown guest {user_id}")
    # T825: quota visibility for the host UI — used/limit per direction from the
    # one aggregation (`usage.user_token_usage`), plus what is excluded and why.
    runtime = getattr(request.app.state, "runtime", None)
    settings = getattr(request.app.state, "settings", None)
    usage = await usage_mod.user_token_usage(runtime, settings, user)
    return {
        "user": user.as_json(),
        "quota": usage_mod.quota_view(user, usage),
        "quota_excluded": usage_mod.quota_excluded(usage),
    }


@router.patch("/users/{user_id}")
def patch_user(request: Request, user_id: str, body: GuestUserIn | None = None) -> dict[str, Any]:
    """Patch what was **sent**: an explicit `null` clears a field (a quota = ∞)."""
    _require_host(request)
    fields = body.model_dump(exclude_unset=True) if body is not None else {}
    try:
        user = _store(request).update_user(user_id, **fields)
    except GuestStoreError as exc:
        raise _translate(exc) from None
    return {"user": user.as_json()}


@router.delete("/users/{user_id}")
def delete_user(request: Request, user_id: str) -> dict[str, Any]:
    _require_host(request)
    try:
        user = _store(request).delete_user(user_id)
    except GuestStoreError as exc:
        raise _translate(exc) from None
    # This person's template and their codes' overrides describe somebody who no
    # longer exists: forgetting them is what "delete" means (the codes' *rows*
    # went with the user; only the policy rows would otherwise linger unreadable).
    policy = _policy(request)
    policy.drop_user(user.id)
    for entry in user.codes:
        policy.drop_code(entry.code_sha256)
    return {"deleted": user.id}


@router.patch("/users/{user_id}/role")
def set_role(request: Request, user_id: str, body: RoleIn) -> dict[str, Any]:
    _require_host(request)
    try:
        user = _store(request).set_role(user_id, body.role)
    except GuestStoreError as exc:
        raise _translate(exc) from None
    return {"user": user.as_json()}


# ------------------------------------------------------------------- template
@router.get("/users/{user_id}/template")
def get_template(request: Request, user_id: str) -> dict[str, Any]:
    _require_host(request)
    if _store(request).user(user_id) is None:
        raise not_found(f"unknown guest {user_id}")
    policy = _policy(request)
    return {
        "user_id": user_id,
        "override": policy.user_template(user_id),
        "effective": policy.user_effective(user_id),
        "capabilities": list(gp.CAPABILITIES),
    }


@router.put("/users/{user_id}/template")
def put_template(request: Request, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """Replace one user's template.

    No reconnect is needed for the change to apply: the guest gate asks the
    policy on **every request**, and the template is the tier between the code
    override and the default, so every code of this user picks it up on the
    next call.
    """
    _require_host(request)
    if _store(request).user(user_id) is None:
        raise not_found(f"unknown guest {user_id}")
    policy = _policy(request)
    try:
        override = policy.set_user(user_id, gp.validate_states(body))
    except gp.PolicyError as exc:
        raise ApiError(422, "invalid_policy", str(exc)) from None
    return {
        "user_id": user_id,
        "override": override,
        "effective": policy.user_effective(user_id),
    }


# ---------------------------------------------------------------------- codes
@router.get("/codes")
def list_codes(request: Request) -> dict[str, Any]:
    """Every code of every user, flattened. Each row is named by its stable `id`."""
    _require_host(request)
    store = _store(request)
    names = {user.id: user.name for user in store.users()}
    items = []
    for entry in store.codes():
        item = entry.public_json()
        item["user_id"] = entry.user_id
        item["user_name"] = names.get(entry.user_id)
        item["active"] = entry.revoked_at is None
        items.append(item)
    return {"items": items, "total": len(items)}


@router.post("/users/{user_id}/codes")
def add_code(request: Request, user_id: str, body: CodeIn) -> dict[str, Any]:
    """Attach a pairing code to this person (two devices, one human)."""
    _require_host(request)
    try:
        entry = _store(request).add_code(user_id, body.code, label=body.label)
    except GuestStoreError as exc:
        raise _translate(exc) from None
    return {"code": _code_payload(entry), "user_id": user_id}


@router.delete("/users/{user_id}/codes/{entry_id}")
def revoke_code(request: Request, user_id: str, entry_id: str) -> dict[str, Any]:
    """Revoke a code: `revoked_at` is stamped and **the row stays**.

    `entry_id` is the code's stable id (§44.2), the one the roster row already
    carries — never its digest (T871).
    """
    _require_host(request)
    try:
        entry = _store(request).revoke_code(user_id, entry_id)
    except KeyError:
        raise not_found(f"unknown code for guest {user_id}") from None
    except GuestStoreError as exc:
        raise _translate(exc) from None
    return {"code": _code_payload(entry), "user_id": user_id, "revoked": True}


def _code_payload(entry: Any) -> dict[str, Any]:
    payload = entry.public_json()
    payload["active"] = entry.revoked_at is None
    return payload


__all__ = ["router"]
