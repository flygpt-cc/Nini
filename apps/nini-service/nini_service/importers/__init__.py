"""Import engines for other agents (see ``docs/IMPORT_OPENCODE.md``).

Only ``nini-service`` parses another tool's storage; the CLI and the desktop
window are thin clients of ``POST /api/import/opencode``. Keeping the mapping in
exactly one module is what stops the two clients from drifting.

* :mod:`nini_service.importers.opencode` — read-only opencode SQLite/JSON reader
  plus the mapping onto Nini's canonical rows;
* :mod:`nini_service.imports` — the single-flight manager and the two REST
  routes' payloads.
"""

from __future__ import annotations

from .opencode import ImportOptions, ImportUnavailable, OpencodeImporter

__all__ = ["ImportOptions", "ImportUnavailable", "OpencodeImporter"]
