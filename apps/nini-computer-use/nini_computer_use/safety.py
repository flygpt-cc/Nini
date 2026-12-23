"""Deny-lists for actions that are never worth automating.

Two categories, both deliberately narrow and explainable:

* **Protected apps** — Security panels and the keychain UI. An agent that can
  type into ``System Settings`` can grant itself Accessibility; one that can
  type into ``Keychain Access`` can exfiltrate saved passwords. The check uses
  the app name/bundle id reported by the helper, so it is a heuristic: a renamed
  copy of the same UI would slip through. Which app it asks about depends on the
  tool: keyboard tools act on the *frontmost* app, coordinate tools (``click`` /
  ``double_click`` / ``drag`` / ``scroll``) act on the *window under the point*
  (a System Settings window sitting behind Terminal is still clickable). It stops
  the realistic accident (an agent wandering into a settings window), not a
  targeted attacker who already runs code as the user.
* **Denied shortcuts** — combos whose only effect is to disturb the human
  (locking the screen). Pure "keyboard shortcuts that do work" are not denied:
  approval + the audit log are the control there.

``NINI_CU_ALLOW_PROTECTED_APPS=1`` is an explicit, documented opt-out for
operators who really mean to drive those windows.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from .errors import DangerousTarget

ALLOW_ENV = "NINI_CU_ALLOW_PROTECTED_APPS"

PROTECTED_APP_NAMES = frozenset(
    {
        "keychain access",
        "system settings",
        "system preferences",
        "securityagent",
        "security agent",
    }
)

PROTECTED_BUNDLE_IDS = frozenset(
    {
        "com.apple.keychainaccess",
        "com.apple.systempreferences",
        "com.apple.securityagent",
        "com.apple.system-settings",
    }
)

# Tools that must not land on a protected app. Keyboard tools check the
# frontmost app; coordinate tools check the window under the point they hit.
FRONT_GUARDED_TOOLS = frozenset(
    {"type_text", "key", "click", "double_click", "drag", "scroll", "ax_action", "window_action"}
)

# ...except these shortcuts, which are how an agent *leaves* a protected window.
# Refusing them would trap the agent inside the very window we do not want it to
# touch (it could no longer cmd+tab away).
KEY_ESCAPE_COMBOS = frozenset(
    {
        "cmd+tab",
        "cmd+space",
        "cmd+w",
        "cmd+q",
        "cmd+h",
        "esc",
        "escape",
        "ctrl+up",
        "ctrl+f4",
    }
)

DENIED_COMBOS = frozenset({"cmd+ctrl+q", "ctrl+cmd+q"})


def normalize_app(name: Any) -> str:
    """``"System Settings.app"`` → ``"system settings"``."""
    if not isinstance(name, str):
        return ""
    cleaned = name.strip().lower()
    if cleaned.endswith(".app"):
        cleaned = cleaned[: -len(".app")]
    return cleaned


def is_protected(app: Any = None, bundle_id: Any = None) -> bool:
    name = normalize_app(app)
    if name in PROTECTED_APP_NAMES:
        return True
    bundle = str(bundle_id or "").strip().lower()
    return bundle in PROTECTED_BUNDLE_IDS


def allow_protected(environ: Mapping[str, str] | None = None) -> bool:
    raw = str((environ or {}).get(ALLOW_ENV, "")).strip().lower()
    return raw in {"1", "true", "yes", "on"}


def guard_frontmost(
    tool: str,
    frontmost: Mapping[str, Any] | None,
    *,
    allow: bool = False,
) -> None:
    """Refuse front-window actions when the front window belongs to a protected app."""
    if allow or tool not in FRONT_GUARDED_TOOLS or not frontmost:
        return
    app = frontmost.get("app")
    bundle = frontmost.get("bundle_id")
    if not is_protected(app, bundle):
        return
    raise DangerousTarget(
        f"refusing '{tool}': '{app or bundle}' is a protected app "
        "(Security settings / Keychain UI)",
        data={"tool": tool, "app": app, "bundle_id": bundle},
        hint=(
            "target a different window (click somewhere else / move the pointer "
            "off that window) and retry; "
            f"set {ALLOW_ENV}=1 only if you really intend to drive that window"
        ),
    )


def guard_key(
    frontmost: Mapping[str, Any] | None,
    combo: str,
    *,
    allow: bool = False,
) -> None:
    """Guard ``key`` like the other front-window tools, minus escape hatches."""
    if allow:
        return
    if combo.strip().lower() in KEY_ESCAPE_COMBOS:
        return
    guard_frontmost("key", frontmost, allow=allow)


def guard_combo(modifiers: tuple[str, ...] | list[str], key: str, *, allow: bool = False) -> None:
    if allow:
        return
    combo = "+".join([*modifiers, key]).lower()
    if combo in DENIED_COMBOS:
        raise DangerousTarget(
            f"refusing '{combo}': that shortcut locks the screen",
            data={"combo": combo},
            hint="ask the human to lock the machine, or use a different shortcut",
        )


__all__ = [
    "ALLOW_ENV",
    "DENIED_COMBOS",
    "FRONT_GUARDED_TOOLS",
    "KEY_ESCAPE_COMBOS",
    "PROTECTED_APP_NAMES",
    "PROTECTED_BUNDLE_IDS",
    "allow_protected",
    "guard_combo",
    "guard_frontmost",
    "guard_key",
    "is_protected",
    "normalize_app",
]
