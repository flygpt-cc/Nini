"""macOS permission (TCC) probes for Accessibility and Screen Recording.

Design notes
------------
* ``tools/list`` must keep working without permissions — discovering the tool
  surface is free. Only ``tools/call`` fails, and it fails with a structured
  ``permission_denied`` that carries the System Settings deeplink so a human can
  grant it in one click. The server never grants or requests anything itself.
* The probe is cached for a couple of seconds: a single agent turn often issues
  several calls, and a process spawn per call for a boolean is wasteful. Callers
  can force a refresh after the user says "I granted it".
* macOS attributes TCC to the *responsible* process (the terminal or the MCP
  host app), so a probe inside our child can read ``false`` while the action
  would still work. ``NINI_CU_SKIP_PERMISSION_PRECHECK=1`` turns the probe into
  an advisory hint and lets the OS decide; it is documented as an escape hatch,
  not the default.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

from .errors import ACCESSIBILITY_DEEPLINK, SCREEN_RECORDING_DEEPLINK, CuError, PermissionDenied
from .helper import HelperClient

CACHE_TTL = 2.0
BYPASS_ENV = "NINI_CU_SKIP_PERMISSION_PRECHECK"


@dataclass(frozen=True, slots=True)
class Permissions:
    accessibility: bool = False
    screen_recording: bool = False
    available: bool = True
    error: str | None = None
    checked_at: float = field(default=0.0)
    cause: Exception | None = field(default=None, repr=False, compare=False)
    host: dict[str, Any] | None = None
    chain: list[dict[str, Any]] = field(default_factory=list)

    @property
    def granted(self) -> bool:
        return self.accessibility and self.screen_recording

    def missing(self) -> list[str]:
        names: list[str] = []
        if not self.accessibility:
            names.append("accessibility")
        if not self.screen_recording:
            names.append("screen_recording")
        return names

    def deeplinks(self) -> list[str]:
        links: list[str] = []
        if not self.accessibility:
            links.append(ACCESSIBILITY_DEEPLINK)
        if not self.screen_recording:
            links.append(SCREEN_RECORDING_DEEPLINK)
        return links

    def host_name(self) -> str:
        """Best human name for the process TCC will actually blame."""
        host = self.host or {}
        return str(host.get("name") or host.get("bundle_id") or "").strip()

    def host_label(self) -> str:
        """``Terminal (com.apple.Terminal)`` — or ``''`` when nothing is known."""
        host = self.host or {}
        name = str(host.get("name") or "").strip()
        bundle = str(host.get("bundle_id") or "").strip()
        if not name and not bundle:
            return ""
        if name and bundle and name != bundle:
            return f"{name} ({bundle})"
        return name or bundle

    def has_gui_host(self) -> bool:
        """A bundle id means the host is a real app with a System Settings entry."""
        host = self.host or {}
        return bool(str(host.get("bundle_id") or "").strip())

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "accessibility": self.accessibility,
            "screen_recording": self.screen_recording,
            "granted": self.granted,
            "missing": self.missing(),
        }
        if self.host:
            payload["host"] = self.host
        if self.chain:
            payload["chain"] = self.chain
        if self.deeplinks():
            payload["deeplinks"] = self.deeplinks()
        if not self.available:
            payload["available"] = False
        if self.error:
            payload["error"] = self.error
        return payload


class PermissionProbe:
    """Cached, defensive wrapper around ``nini-cu permissions``."""

    def __init__(
        self,
        helper: HelperClient,
        *,
        ttl: float = CACHE_TTL,
        clock: Any = time.monotonic,
    ) -> None:
        self.helper = helper
        self.ttl = float(ttl)
        self._clock = clock
        self._cached: Permissions | None = None

    @property
    def bypassed(self) -> bool:
        raw = str(self.helper.live_env().get(BYPASS_ENV, "")).strip().lower()
        return raw in {"1", "true", "yes", "on"}

    def snapshot(self, *, refresh: bool = False) -> Permissions:
        now = self._clock()
        cached = self._cached
        if not refresh and cached is not None and now - cached.checked_at <= self.ttl:
            return cached
        try:
            payload = self.helper.call("permissions")
        except Exception as exc:  # noqa: BLE001 - a probe must never break tools/list
            snapshot = Permissions(
                accessibility=False,
                screen_recording=False,
                available=False,
                error=f"{type(exc).__name__}: {exc}",
                checked_at=now,
                cause=exc,
            )
            self._cached = snapshot
            return snapshot
        host = payload.get("host")
        chain = payload.get("chain")
        snapshot = Permissions(
            accessibility=bool(payload.get("accessibility")),
            screen_recording=bool(payload.get("screen_recording")),
            available=True,
            checked_at=now,
            host=dict(host) if isinstance(host, dict) else None,
            chain=[
                dict(item)
                for item in chain
                if isinstance(item, dict)
            ]
            if isinstance(chain, list)
            else [],
        )
        self._cached = snapshot
        return snapshot

    def require(
        self,
        *,
        accessibility: bool = False,
        screen_recording: bool = False,
        tool: str = "",
    ) -> Permissions:
        snapshot = self.snapshot()
        if self.bypassed:
            return snapshot
        if snapshot.available and not self._missing(snapshot, accessibility, screen_recording):
            return snapshot
        if not snapshot.available:
            # The probe itself failed (helper missing / crashed). Re-raise the
            # typed cause so the caller sees `helper_unavailable` rather than a
            # misleading `permission_denied`.
            cause = snapshot.cause
            if isinstance(cause, CuError):
                raise cause
            raise PermissionDenied(
                f"cannot verify macOS permissions for '{tool or 'tool'}': {snapshot.error}",
                data={"probe_error": snapshot.error},
                deeplinks=[ACCESSIBILITY_DEEPLINK, SCREEN_RECORDING_DEEPLINK],
                hint="check `nini-computer-use --info` and that swiftc is available",
            )
        # Report only what *this* tool needs: telling a click that Screen
        # Recording is also off is noise the model cannot act on.
        missing = self._missing_for(snapshot, accessibility, screen_recording)
        links: list[str] = []
        if "accessibility" in missing:
            links.append(ACCESSIBILITY_DEEPLINK)
        if "screen_recording" in missing:
            links.append(SCREEN_RECORDING_DEEPLINK)
        if snapshot.has_gui_host():
            host_label = snapshot.host_label()
            hint = (
                f"open the deeplink(s), enable them for {host_label} "
                "(the app hosting this MCP server), then restart that app"
            )
        else:
            hint = (
                "open the deeplink(s), but the current host has no GUI identity "
                "(daemon/launchd or bare CLI); start the service from an authorized "
                "Terminal or Nini app instead"
            )
        raise PermissionDenied(
            f"'{tool or 'tool'}' needs macOS permission(s): {', '.join(missing)}",
            data={**snapshot.to_payload(), "missing": missing},
            deeplinks=links,
            hint=hint,
        )

    @staticmethod
    def _missing(snapshot: Permissions, accessibility: bool, screen_recording: bool) -> bool:
        return bool(PermissionProbe._missing_for(snapshot, accessibility, screen_recording))

    @staticmethod
    def _missing_for(
        snapshot: Permissions, accessibility: bool, screen_recording: bool
    ) -> list[str]:
        missing: list[str] = []
        if accessibility and not snapshot.accessibility:
            missing.append("accessibility")
        if screen_recording and not snapshot.screen_recording:
            missing.append("screen_recording")
        return missing


__all__ = ["BYPASS_ENV", "CACHE_TTL", "PermissionProbe", "Permissions"]
