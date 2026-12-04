"""Make this shell's project root writable on the daemon (R1, best effort).

The daemon's writable set is ``workspace ∪ projects.path``. A shell can start in
any repository, so before creating a session the CLI registers the directory it
was launched in (``projects.host_root()``: the git root, else the cwd itself).

This is strictly best effort:

* an old daemon answers ``404`` → the feature simply does not exist there, the
  session is created exactly like before;
* any other failure (relay, permissions) → one warning, never a blocked `nini`.

The caller decides how to surface the warning (a terminal line for `nini run`,
a toast inside the TUI), so this module carries no UI imports.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from nini_cli.projects import host_root, realpath


async def ensure_root_registered(
    client: Any, root: str | Path | None = None
) -> tuple[bool, str | None]:
    """Register ``root`` (default: this shell's project root) on the daemon.

    Returns ``(ok, error)``; ``error`` is ``None`` when the root was registered
    or when the daemon has no ``/api/workspaces`` (silent downgrade).
    """
    register = getattr(client, "register_workspace", None)
    if not callable(register):
        return False, None
    path = str(realpath(root)) if root is not None else str(host_root())
    try:
        await register(path)
        return True, None
    except Exception as exc:  # noqa: BLE001 - registration must never block a start
        status = getattr(exc, "status_code", None)
        if status is None or status == 404:
            # Pre-R1 daemon (404) or a transport error: the session request that
            # follows will surface the real problem with its own message.
            return False, None
        return False, str(exc)


__all__ = ["ensure_root_registered"]
