"""Per-connection sliding-window message limiter (in-memory, single process)."""

from __future__ import annotations

import time
from collections import deque
from collections.abc import Callable


class SlidingWindowLimiter:
    def __init__(
        self,
        limit: int,
        window: float = 10.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.limit = max(0, limit)
        self.window = window
        self._clock = clock
        self._hits: deque[float] = deque()

    def allow(self) -> tuple[bool, float]:
        """Return ``(allowed, retry_after_seconds)``. Limit 0 disables the limiter."""
        if self.limit <= 0:
            return True, 0.0
        now = self._clock()
        cutoff = now - self.window
        while self._hits and self._hits[0] <= cutoff:
            self._hits.popleft()
        if len(self._hits) >= self.limit:
            retry_after = max(0.0, self._hits[0] + self.window - now)
            return False, retry_after
        self._hits.append(now)
        return True, 0.0

    def reset(self) -> None:
        self._hits.clear()
