"""Typed errors raised by the core engine.

The service maps these to HTTP status codes; they are deliberately small and
stable so `apps/nini-service` never has to import core internals. The
"not found" errors also derive from :class:`LookupError`, which is what the
service's route helpers already catch (`except (LookupError, KeyError)`), so a
missing session becomes a 404 instead of a 500.
"""

from __future__ import annotations


class NiniError(Exception):
    """Base class for every core error."""

    code = "nini_error"
    http_status = 500

    def __init__(self, message: str = "", *, code: str | None = None) -> None:
        super().__init__(message or self.__class__.__name__)
        if code is not None:
            self.code = code


class SessionNotFound(NiniError, LookupError):
    code = "session_not_found"
    http_status = 404


class MessageNotFound(NiniError, LookupError):
    code = "message_not_found"
    http_status = 404


class PermissionNotFound(NiniError, LookupError):
    code = "permission_not_found"
    http_status = 404


class SessionBusy(NiniError):
    """A turn is already running for this session."""

    code = "session_busy"
    http_status = 409


class PathEscape(NiniError):
    """A tool tried to touch a path outside the workspace root."""

    code = "path_escape"
    http_status = 400


class ToolFailure(NiniError):
    code = "tool_failure"
    http_status = 400


class ProviderFailure(NiniError):
    code = "provider_failure"
    http_status = 502


class AgentFailure(NiniError):
    code = "agent_failure"
    http_status = 500
