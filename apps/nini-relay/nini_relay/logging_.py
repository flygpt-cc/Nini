"""Structured (JSON-lines) logging for the relay.

Every lifecycle event is one JSON object on one line:

    {"ts":"2026-12-02T12:00:00.123Z","level":"info","event":"channel.opened",
     "machine":"mac-1","ch":"ch_000001"}

Payload bytes are never logged: call sites pass identifiers only. Client
addresses are never logged either — not even masked — because the only thing the
relay does with them is count connections in memory (`ratelimit.py`). The one
place an address could still reach a log is uvicorn's access log, which
`MaskClientAddressFilter` coarsens to a network prefix.
"""

from __future__ import annotations

import json
import logging
import sys
import time
from datetime import UTC, datetime
from typing import Any

from nini_relay.privacy import mask_client_address

LOGGER_NAME = "nini.relay"
ACCESS_LOGGER_NAME = "uvicorn.access"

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
    """Emit one structured event. Never pass payload content or a raw client IP here."""
    _log.log(level, event, extra={"relay_event": event, "relay_fields": fields})


class MaskClientAddressFilter(logging.Filter):
    """Coarsen the client address in uvicorn access-log records.

    uvicorn formats an access line with `client_addr` as the first `args` value
    (`'%s - "%s %s HTTP/%s" %d'`). Filtering the *logger* means every handler and
    every propagation target sees the masked value, not just the one we install.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and args and isinstance(args[0], str):
            masked = mask_client_address(args[0])
            if masked != args[0]:
                record.args = (masked, *args[1:])
        return True


def configure_access_log(stream: Any = None) -> None:
    """Install a stderr access-log handler that only ever sees masked addresses.

    uvicorn's own logging config is disabled (`log_config=None` in `__main__`), so
    without this handler `--access-log` silently emitted nothing. Masking is
    attached even when a future deployment swaps in its own handler.
    """
    logger = logging.getLogger(ACCESS_LOGGER_NAME)
    handler = logging.StreamHandler(stream or sys.stderr)
    handler.setFormatter(logging.Formatter("%(message)s"))
    logger.handlers[:] = [handler]
    logger.setLevel(logging.INFO)
    logger.propagate = False
    if not any(isinstance(existing, MaskClientAddressFilter) for existing in logger.filters):
        logger.addFilter(MaskClientAddressFilter())

