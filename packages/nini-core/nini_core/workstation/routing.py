"""In-task role routing rules (core.routing.roles).

Reference: architecture doc §5.2. Routing is opt-in: when ``[runtime.roles]`` is
not configured every phase falls back to the current session model. A model is
only chosen at a **phase boundary** — never per step — and only for white-listed
reasons: phase switch, consecutive verification failures reaching
``escalate_after``, consecutive no-progress, budget-near, provider fallback.

:func:`choose_role_model` is a pure function of its inputs so the decision is
reproducible and auditable (every call should become a ``RoleDecision`` row).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .models import RecordBase, normalize_phase

#: configurable role model keys.
ROLE_NAMES: tuple[str, ...] = ("plan", "execute", "verify", "escalate")

PHASE_TO_ROLE: dict[str, str] = {
    "plan": "plan",
    "execute": "execute",
    "verify": "verify",
    "deliver": "deliver",
}


def _clean_model(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


@dataclass
class RoleConfig(RecordBase):
    """Role -> model ref mapping (empty values mean "not configured")."""

    plan: str | None = None
    execute: str | None = None
    verify: str | None = None
    escalate: str | None = None

    def __post_init__(self) -> None:
        for name in ROLE_NAMES:
            setattr(self, name, _clean_model(getattr(self, name)))

    @classmethod
    def from_dict(cls, raw: RoleConfig | dict[str, Any] | None) -> RoleConfig:
        if raw is None:
            return cls()
        if isinstance(raw, RoleConfig):
            return raw
        if not isinstance(raw, dict):
            raise TypeError(f"roles must be a RoleConfig or dict, got {type(raw).__name__}")
        return cls(
            plan=raw.get("plan"),
            execute=raw.get("execute"),
            verify=raw.get("verify"),
            escalate=raw.get("escalate"),
        )

    def model_for(self, role: str) -> str | None:
        if role not in ROLE_NAMES:
            return None
        return _clean_model(getattr(self, role))

    def is_empty(self) -> bool:
        return all(self.model_for(name) is None for name in ROLE_NAMES)


def choose_role_model(
    roles: RoleConfig | dict[str, Any] | None,
    phase: str,
    default_model: str | None,
    *,
    attempt: int = 1,
    consecutive_failures: int = 0,
    escalate_after: int = 2,
    max_attempts: int = 3,
    no_progress: bool = False,
    budget_near: bool = False,
    fallback: str | None = None,
) -> tuple[str | None, str, str]:
    """Pick the model for the next phase boundary.

    Returns ``(model_ref, role, reason)`` where ``role`` is the role that
    determined the model (``plan|execute|verify|escalate|deliver|default|fallback``).

    Rules (in order):

    1. ``budget_near`` disables escalation (the role model / default stays).
    2. ``execute`` phase escalates to ``roles.escalate`` when configured and
       ``attempt < max_attempts`` and either ``consecutive_failures >=
       escalate_after`` or ``no_progress`` (reason ``consecutive_failures`` /
       ``no_progress``); escalation never grants an extra attempt.
    3. Otherwise the configured model for the phase role is used
       (``plan`` / ``execute`` / ``verify``).
    4. When no role is configured (or the role model is empty), fall back to
       ``default_model`` and then ``fallback``.

    The function never looks at step count, so it cannot switch mid-run.
    """
    config = RoleConfig.from_dict(roles)
    phase_norm = normalize_phase(phase)
    default = _clean_model(default_model)
    backup = _clean_model(fallback)
    attempt_no = int(attempt)
    streak = int(consecutive_failures)
    limit = int(max_attempts)

    if phase_norm == "deliver":
        if default:
            return default, "deliver", "phase:deliver"
        if backup:
            return backup, "fallback", "phase:deliver:fallback"
        return None, "deliver", "phase:deliver:no_model"

    role = PHASE_TO_ROLE[phase_norm]

    if role == "execute" and not budget_near and config.escalate and attempt_no < limit:
        if streak >= int(escalate_after):
            return config.escalate, "escalate", "consecutive_failures"
        if no_progress:
            return config.escalate, "escalate", "no_progress"

    suffix = ""
    if budget_near:
        suffix += ":budget_near"
    if no_progress:
        suffix += ":no_progress"

    configured = config.model_for(role)
    if configured:
        return configured, role, f"phase:{role}{suffix}"
    if default:
        return default, "default", f"default_model{suffix}"
    if backup:
        return backup, "fallback", f"fallback{suffix}"
    return None, "default", f"no_model{suffix}"


__all__ = [
    "PHASE_TO_ROLE",
    "ROLE_NAMES",
    "RoleConfig",
    "choose_role_model",
]
