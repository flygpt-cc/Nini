"""Durable event sequence for an adapter (contract §25 "事件").

The adapter — not the daemon — owns this number: it is the cursor a host keeps
per connection and may ask about after a restart. It is therefore persisted
before the event is sent, so a crash can repeat a ``seq`` at worst (the host
dedupes), never skip one.

Storage is a tiny JSON file written atomically (``tmp`` + ``os.replace``), which
is all a single-process adapter needs; ``path=None`` keeps it in memory for
tests and throwaway adapters.
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path


class SeqStore:
    """Monotonic, crash-safe counter shared by every event the adapter emits."""

    def __init__(self, path: str | Path | None = None, *, start: int = 0) -> None:
        self.path = Path(path).expanduser() if path is not None else None
        self._lock = threading.Lock()
        self._seq = max(int(start), 0)
        if self.path is not None and self.path.exists():
            self._seq = max(self._seq, self._load())

    # ------------------------------------------------------------------ reads
    @property
    def current(self) -> int:
        return self._seq

    def _load(self) -> int:
        assert self.path is not None
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8") or "{}")
        except (OSError, ValueError):
            return 0
        value = payload.get("seq") if isinstance(payload, dict) else None
        return int(value) if isinstance(value, int) and value >= 0 else 0

    # ------------------------------------------------------------------ writes
    def next(self) -> int:
        """Increment and persist; returns the seq to stamp on the next event."""
        with self._lock:
            self._seq += 1
            self._persist()
            return self._seq

    def _persist(self) -> None:
        if self.path is None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(json.dumps({"seq": self._seq}) + "\n", encoding="utf-8")
        os.replace(tmp, self.path)


__all__ = ["SeqStore"]
