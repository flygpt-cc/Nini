"""Structured errors shared by the MCP layer, validators and the helper client.

Every error carries a stable machine ``code`` because the caller is a model: it
needs to distinguish "you passed a bad coordinate" (retry with a better value)
from "the user has not granted Screen Recording" (stop and ask the human).
"""

from __future__ import annotations

from typing import Any

ACCESSIBILITY_DEEPLINK = (
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
)
SCREEN_RECORDING_DEEPLINK = (
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
)


class CuError(Exception):
    """Base class; ``code`` is stable across releases."""

    code = "computer_use_error"

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        data: dict[str, Any] | None = None,
        deeplinks: list[str] | None = None,
        hint: str | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        if code:
            self.code = code
        self.data = dict(data or {})
        self.deeplinks = list(deeplinks or [])
        self.hint = hint

    def payload(self) -> dict[str, Any]:
        body: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.hint:
            body["hint"] = self.hint
        if self.deeplinks:
            body["deeplinks"] = self.deeplinks
        if self.data:
            body["data"] = self.data
        return body


class BadArguments(CuError):
    """The tool arguments are malformed; the model can retry."""

    code = "bad_arguments"


class PermissionDenied(CuError):
    """macOS TCC has not granted the permission this tool needs."""

    code = "permission_denied"


class DangerousTarget(CuError):
    """The action targets an app or shortcut on the deny list."""

    code = "dangerous_target"


class HelperUnavailable(CuError):
    """The Swift helper is missing and could not be compiled."""

    code = "helper_unavailable"


class HelperFailed(CuError):
    """The helper ran but reported a failure."""

    code = "helper_failed"


__all__ = [
    "ACCESSIBILITY_DEEPLINK",
    "SCREEN_RECORDING_DEEPLINK",
    "BadArguments",
    "CuError",
    "DangerousTarget",
    "HelperFailed",
    "HelperUnavailable",
    "PermissionDenied",
]
