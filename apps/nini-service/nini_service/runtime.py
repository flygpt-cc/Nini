"""Resolve the runtime: `nini_core` when it exists, the in-repo stub otherwise.

Contract §9 fixes the seam. `nini-core` has not shipped `nini_core.api` yet, so
the daemon must still boot: we import lazily, filter the constructor kwargs to
whatever the real class accepts, and degrade to `runtime_stub.MemoryRuntime` with
a warning. `/api/info` reports which one is live.
"""

from __future__ import annotations

import inspect
import logging
import os

from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

log = logging.getLogger("nini_service.runtime")

STUB_MODES = {"stub", "memory", "fake"}


def create_runtime(settings: Settings) -> tuple[object, str]:
    """Return `(runtime, source)` where source is `nini_core` or `stub`."""
    mode = os.environ.get("NINI_RUNTIME", "").strip().lower()
    if mode in STUB_MODES:
        return _stub(settings), "stub"
    try:
        from nini_core.api import SqliteRuntime as CoreRuntime  # type: ignore[attr-defined]
    except Exception as exc:  # ImportError, but also a half-written module
        log.info("nini_core.api unavailable (%s); using in-process runtime stub", exc)
        return _stub(settings), "stub"
    runtime = _instantiate(CoreRuntime, settings)
    if runtime is None:
        return _stub(settings), "stub"
    log.info("using %s from nini_core", type(runtime).__name__)
    return runtime, "nini_core"


def _stub(settings: Settings) -> MemoryRuntime:
    return MemoryRuntime(workspace=settings.workspace, db_path=settings.local_db_path)


def _instantiate(cls: object, settings: Settings) -> object | None:
    candidates = {
        "workspace": str(settings.workspace),
        "root": str(settings.workspace),
        "cwd": str(settings.workspace),
        "db_path": settings.db_path,
        "path": settings.db_path,
        "database": settings.db_path,
    }
    try:
        signature = inspect.signature(cls)  # type: ignore[arg-type]
        kwargs = {
            name: value
            for name, value in candidates.items()
            if name in signature.parameters
            and signature.parameters[name].kind
            in {inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY}
        }
        return cls(**kwargs)  # type: ignore[operator]
    except Exception as exc:
        log.warning("could not construct nini_core runtime (%s); falling back to stub", exc)
        return None
