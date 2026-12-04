"""Typed client errors."""

from __future__ import annotations

import json
from typing import Any


class NiniClientError(Exception):
    """Base class for every client-side failure."""


class NiniHTTPError(NiniClientError):
    def __init__(self, status_code: int, detail: str = "", *, url: str = "") -> None:
        self.status_code = status_code
        self.detail = detail
        self.url = url
        self.code: str | None = None
        self.body: dict[str, Any] | None = None
        try:
            body = json.loads(detail)
        except (TypeError, ValueError):
            body = None
        if isinstance(body, dict):
            self.body = body
            error = body.get("error")
            if isinstance(error, dict):
                self.code = error.get("code")
            self.code = self.code or body.get("code")
        super().__init__(f"HTTP {status_code} for {url or 'request'}: {detail or 'no detail'}")

    #: R4.2: `root_not_allowed` carries a one-line fix (`nini workspace add …`)
    #: and the rejected path; both are optional because an older daemon only
    #: sends `code`/`message`.
    @property
    def hint(self) -> str | None:
        value = (self.body or {}).get("hint")
        return value if isinstance(value, str) and value else None

    @property
    def path(self) -> str | None:
        value = (self.body or {}).get("path")
        return value if isinstance(value, str) and value else None

    @property
    def details(self) -> dict[str, Any]:
        value = (self.body or {}).get("details")
        return value if isinstance(value, dict) else {}


class NiniConnectionError(NiniClientError):
    """The service could not be reached."""


__all__ = ["NiniClientError", "NiniConnectionError", "NiniHTTPError"]
