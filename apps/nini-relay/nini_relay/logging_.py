"""Structured (JSON-lines) logging for the relay.

Every lifecycle event is one JSON object on one line:

    {"ts":"2026-12-02T12:00:00.123Z","level":"info","event":"channel.opened",
     "machine":"mac-1","ch":"ch_000001","client":"1.2.3.4"}

Payload bytes are never logged: call sites pass identifiers only. Tests assert
this by scanning emitted records for a known payload string.
"""

from __future__ import annotations

import json
import logging
import sys
import time
from datetime import UTC, datetime
from typing import Any

LOGGER_NAME = "nini.relay"

_log = logging.getLogger(LOGGER_NAME)


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        ts = datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds")
        out: dict[str, Any] = {
            "ts": ts.replace("+00:00", "Z"),
            "level": record.levelname.lower(),
            "event": getattr(record, "relay_event", record.getMessage()),
        }
        fields = getattr(record, "relay_fields", None)
        if fields:
            out.update(fields)
        if record.exc_info:
            out["error"] = self.formatException(record.exc_info)
        return json.dumps(out, ensure_ascii=False, default=str)


class TextFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        fields = getattr(record, "relay_fields", None) or {}
        suffix = " ".join(f"{k}={v}" for k, v in fields.items())
        return (
            f"{time.strftime('%H:%M:%S', time.localtime(record.created))} "
            f"{record.levelname:<7} {getattr(record, 'relay_event', record.getMessage())}"
            f"{' ' + suffix if suffix else ''}"
        )


def configure_logging(level: str = "INFO", json_logs: bool = True) -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(JsonFormatter() if json_logs else TextFormatter())
    _log.handlers[:] = [handler]
    _log.setLevel(level.upper())
    _log.propagate = False


def log_event(event: str, level: int = logging.INFO, **fields: Any) -> None:
    """Emit one structured event. Never pass payload content here."""
    _log.log(level, event, extra={"relay_event": event, "relay_fields": fields})
