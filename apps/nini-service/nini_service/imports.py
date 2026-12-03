"""Single-flight orchestration for ``/api/import/opencode``.

The importer itself is stateless; this module owns the three things the HTTP
surface needs:

* **one import at a time** — a second ``POST`` while one is running answers
  ``409 import_busy`` instead of racing two writers through the same store;
* **progress for the status route** — the import is one long POST with no body
  streaming, so ``GET /api/import/opencode/status`` reads the counters here;
* **failure mapping** — every expected failure becomes ``import_failed`` (500)
  with a message the CLI/desktop can show verbatim, never a traceback.
"""

from __future__ import annotations

import logging
import os
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

from nini_service.errors import ApiError

from .importers.opencode import (
    SOURCE,
    ImportOptions,
    ImportSourceError,
    ImportUnavailable,
    OpencodeImporter,
    opencode_config_path,
    opencode_db_path,
)

log = logging.getLogger("nini_service.imports")


def opencode_paths(settings: Any) -> tuple[Path, Path, Path]:
    """``(opencode.db, opencode config, ~/.nini/mcp.json)`` for one import.

    Every path is injectable (``NINI_OPENCODE_DB`` / ``NINI_OPENCODE_CONFIG`` /
    ``NINI_MCP_CONFIG``) so tests and the E2E script never touch the user's real
    files.
    """
    mcp_override = os.environ.get("NINI_MCP_CONFIG")
    mcp_path = (
        Path(mcp_override).expanduser()
        if mcp_override and mcp_override.strip()
        else Path(settings.home) / "mcp.json"
    )
    return opencode_db_path(), opencode_config_path(), mcp_path


def _import_failed(message: str) -> ApiError:
    return ApiError(500, "import_failed", message)


def _busy() -> ApiError:
    return ApiError(409, "import_busy", "another opencode import is already running")


class ImportManager:
    """Owns the active flag, the progress counters and the status snapshot."""

    def __init__(self, settings: Any, runtime: Any, *, importer_factory: Any | None = None):
        self.settings = settings
        self.runtime = runtime
        self._importer_factory = importer_factory or self._build_importer
        self.active = False
        self.processed_sessions = 0
        self.processed_messages = 0
        self.last_run_at: str | None = None
        self.cursor: str | None = None

    # -- factory -----------------------------------------------------------
    def _build_importer(self) -> OpencodeImporter:
        db_path, config_path, mcp_path = opencode_paths(self.settings)
        return OpencodeImporter(db_path=db_path, config_path=config_path, mcp_path=mcp_path)

    def _store(self) -> Any:
        store = getattr(self.runtime, "store", None)
        if store is None or not hasattr(store, "import_upsert"):
            raise ImportUnavailable(
                "当前服务运行在 stub runtime 上，不支持导入；请用默认（nini_core）runtime 启动"
            )
        return store

    # -- run ---------------------------------------------------------------
    async def run(self, options: ImportOptions) -> dict[str, Any]:
        if self.active:
            raise _busy()
        # No await between the check and the flag: in one event loop this is
        # atomic, so two simultaneous POSTs cannot both observe ``active=False``.
        self.active = True
        self.processed_sessions = 0
        self.processed_messages = 0
        try:
            importer = self._importer_factory()
            store = self._store()
            if options.relink:
                report = await importer.relink(store, session_ids=options.session_ids)
            else:
                report = await importer.run(store, options=options, progress=self._progress)
        except ApiError:
            raise
        except (ImportUnavailable, ImportSourceError) as exc:
            log.warning("opencode import failed: %s", exc)
            raise _import_failed(str(exc)) from None
        except Exception as exc:  # noqa: BLE001 - the route must answer, not crash
            log.exception("opencode import failed")
            raise _import_failed(str(exc) or type(exc).__name__) from None
        else:
            if not options.dry_run:
                self.last_run_at = datetime.now(UTC).isoformat()
                self.cursor = next(
                    (
                        row["id"]
                        for row in reversed(report.get("sessions") or [])
                        if row.get("imported")
                    ),
                    self.cursor,
                )
                self.processed_sessions = int(report.get("sessions_scanned") or 0)
                self.processed_messages = int(
                    report.get("messages_read") or report.get("messages_imported") or 0
                )
            return report
        finally:
            self.active = False

    def _progress(self, sessions: int, messages: int) -> None:
        self.processed_sessions = int(sessions)
        self.processed_messages = int(messages)

    # -- status ------------------------------------------------------------
    async def status(self) -> dict[str, Any]:
        counts = {"sessions": 0, "messages": 0}
        cursor = self.cursor
        last_run_at = self.last_run_at
        try:
            store = self._store()
        except ImportUnavailable:
            store = None
        if store is not None:
            try:
                counts = await store.imported_counts(SOURCE)
                state = await store.import_cursor(SOURCE)
            except Exception:  # noqa: BLE001 - status must never 500
                log.warning("could not read import status", exc_info=True)
                state = None
            if state:
                cursor = cursor or state.get("cursor")
                last_run_at = last_run_at or state.get("last_run_at")
        return {
            "last_run_at": last_run_at,
            "cursor": cursor,
            "counts": counts,
            "processed_sessions": self.processed_sessions,
            "processed_messages": self.processed_messages,
            "running": self.active,
        }


def parse_since(value: str | None) -> date | None:
    """``YYYY-MM-DD`` (CLI) or an ISO datetime; anything else is a 422."""
    if value is None:
        return None
    text = value.strip()
    if not text:
        return None
    try:
        if len(text) > 10:
            return datetime.fromisoformat(text.replace("Z", "+00:00")).date()
        return date.fromisoformat(text)
    except ValueError:
        raise ApiError(
            422, "validation_error", f"since expects YYYY-MM-DD, got {value!r}"
        ) from None


__all__ = ["ImportManager", "parse_since"]
