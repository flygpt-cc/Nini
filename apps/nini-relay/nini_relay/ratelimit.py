"""Per-IP sliding-window limiter for connection setup.

In-memory and per-process: V1 runs a single relay process, and the limiter only
protects handshakes (a cheap abuse vector), not frame throughput.
"""

from __future__ import annotations

import time
from collections import deque
from collections.abc import Callable


class SlidingWindowLimiter:
    def __init__(
        self,
        limit: int,
        window: float = 60.0,
        clock: Callable[[], float] = time.monotonic,
        max_keys: int = 8192,
    ) -> None:
        self.limit = max(0, limit)
        self.window = window
        self._clock = clock
        self._max_keys = max_keys
        self._hits: dict[str, deque[float]] = {}

    def allow(self, key: str) -> tuple[bool, float]:
        """Return `(allowed, retry_after_seconds)`.

        A limit of 0 disables the limiter entirely.
        """
        if self.limit <= 0:
            return True, 0.0
        now = self._clock()
        cutoff = now - self.window
        bucket = self._hits.get(key)
        if bucket is None:
            bucket = deque()
            self._hits[key] = bucket
            if len(self._hits) > self._max_keys:
                self._prune(cutoff)
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= self.limit:
            retry_after = max(0.0, bucket[0] + self.window - now)
            return False, retry_after
        bucket.append(now)
        return True, 0.0

    def _prune(self, cutoff: float) -> None:
        stale = [key for key, bucket in self._hits.items() if not bucket or bucket[-1] <= cutoff]
        for key in stale:
            self._hits.pop(key, None)

    def reset(self) -> None:
        self._hits.clear()

    def __len__(self) -> int:
        return len(self._hits)
