"""Append-only audit log for every computer-use call.

The log is the only durable trace of an agent touching the user's machine, so
it is written on *every* outcome (success, validation error, permission denial,
dangerous-target refusal) and it must never be able to break a call: a failing
audit write degrades to stderr, never to an exception.

Record shape::

    {"ts": "2026-12-02T18:04:11.412Z", "tool": "type_text",
     "args": {"text": "hello…", "chars": 1200, "truncated": true},
     "ok": false, "code": "dangerous_target", "duration_ms": 41}
"""

from __future__ import annotations

import datetime as dt
import json
import os
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from .paths import audit_path, ensure_private_dir

SUMMARY_LIMIT = 200


def _now() -> str:
    return dt.datetime.now(dt.UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _summarize_value(value: Any) -> Any:
    if isinstance(value, str):
        return value if len(value) <= SUMMARY_LIMIT else value[:SUMMARY_LIMIT] + "…"
    if isinstance(value, dict):
        return {key: _summarize_value(item) for key, item in list(value.items())[:8]}
    if isinstance(value, (list, tuple)):
        return [_summarize_value(item) for item in list(value)[:8]]
    return value


def summarize_arguments(arguments: Mapping[str, Any] | None) -> dict[str, Any]:
    """Short, secret-free view of the arguments for the log.

    ``text`` is kept as a truncated preview plus its real length, so a reviewer
    can see "a 4 000-character paste" without copying the payload around.
    """
    if not arguments:
        return {}
    summary: dict[str, Any] = {}
    for key, value in arguments.items():
        if key == "text" and isinstance(value, str):
            entry: dict[str, Any] = {"text": value[:SUMMARY_LIMIT], "chars": len(value)}
            if len(value) > SUMMARY_LIMIT:
                entry["truncated"] = True
            summary[key] = entry
        else:
            summary[key] = _summarize_value(value)
    return summary


class AuditLog:
    """Writes NDJSON to ``<state>/audit.jsonl`` with 0600 permissions."""

    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path) if path is not None else audit_path()

    def record(
        self,
        tool: str,
        arguments: Mapping[str, Any] | None,
        *,
        ok: bool,
        code: str | None = None,
        duration_ms: int = 0,
        extra: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        entry: dict[str, Any] = {
            "ts": _now(),
            "tool": tool,
            "args": summarize_arguments(arguments),
            "ok": bool(ok),
            "duration_ms": int(duration_ms),
        }
        if not ok:
            entry["code"] = code or "error"
        if extra:
            entry["extra"] = dict(extra)
        self._append(entry)
        return entry

    def _append(self, entry: dict[str, Any]) -> None:
        try:
            ensure_private_dir(self.path.parent)
            line = json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n"
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            try:
                # A pre-existing file created by an older build (or by hand) may
                # be group/world readable; tighten it on every append.
                os.fchmod(fd, 0o600)
                os.write(fd, line.encode("utf-8"))
            finally:
                os.close(fd)
        except OSError as exc:  # pragma: no cover - disk full / permissions
            print(f"nini-computer-use: audit write failed: {exc}", file=sys.stderr)

    def tail(self, limit: int = 20) -> list[dict[str, Any]]:
        """Read back the last ``limit`` entries (used by ``--info`` and tests)."""
        if not self.path.exists():
            return []
        rows: list[dict[str, Any]] = []
        try:
            with self.path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        payload = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(payload, dict):
                        rows.append(payload)
        except OSError:
            return []
        return rows[-limit:] if limit > 0 else rows


__all__ = ["SUMMARY_LIMIT", "AuditLog", "summarize_arguments"]
