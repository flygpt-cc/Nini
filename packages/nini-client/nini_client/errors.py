"""Typed client errors."""

from __future__ import annotations

import json


class NiniClientError(Exception):
    """Base class for every client-side failure."""


class NiniHTTPError(NiniClientError):
    def __init__(self, status_code: int, detail: str = "", *, url: str = "") -> None:
        self.status_code = status_code
        self.detail = detail
        self.url = url
        self.code: str | None = None
        try:
            body = json.loads(detail)
        except (TypeError, ValueError):
            body = None
        if isinstance(body, dict):
            error = body.get("error")
            if isinstance(error, dict):
                self.code = error.get("code")
            self.code = self.code or body.get("code")
        super().__init__(f"HTTP {status_code} for {url or 'request'}: {detail or 'no detail'}")


class NiniConnectionError(NiniClientError):
    """The service could not be reached."""


__all__ = ["NiniClientError", "NiniConnectionError", "NiniHTTPError"]
