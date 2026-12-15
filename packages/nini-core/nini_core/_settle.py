"""Did the conditional write land? One answer for both managers (T914, T920).

``PermissionManager`` and ``QuestionManager`` both close a stored row with a
*conditional* write (``... WHERE id=? AND status='pending'``) and then announce
the result on the bus. The write can end three ways, and only one of them
licenses an announcement:

``WRITTEN``   it landed — or there is no store to write to — announce.
``LOST``      it did not land *because somebody else already closed the row*
              (the abort sweep, the HTTP resolve route). That writer owns the
              row and the event: stay silent instead of publishing a second,
              possibly opposite, decision.
``PENDING``   it failed and nobody closed the row (``SQLITE_BUSY``, a full
              disk). Nothing may be announced — the next sweep owns the row and
              will announce it once, honestly.
``UNKNOWN``   it failed and the row cannot be read back. Also silent: a missed
              event is repaired by the sweep, a wrong one is not.

Two bugs made this a shared concern. T914: ``QuestionManager._settle`` turned a
*raised* write into ``changed = True`` ("I could not write, so I must have
won") and woke the model twice. T920: ``PermissionManager.request`` published
``permission.resolved`` **before** attempting the write, so a failed write still
announced an ``allow`` that the row never held — and the next sweep then
announced the opposite decision (``deny``) for the same request.

The rule both now follow is the same one, so it lives here once: **read the row
back before you claim anything about it.**

Wake rule (T930): *what the verdict decides is the choice*.
:attr:`WriteVerdict.WRITTEN` means the closer owns the row — it announces once
and then wakes the waiter (if one is parked) with the same outcome. ``LOST`` /
``PENDING`` / ``UNKNOWN`` mean the row is not this closer's to settle: it stays
silent and wakes nobody (the winner already woke the waiter, or the next sweep
owns the row). Business differences (who/reason/status) stay at the call site;
only the conditional-write + announce/wake gate is shared.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from enum import Enum
from typing import Any

log = logging.getLogger(__name__)

Row = dict[str, Any]


class WriteVerdict(Enum):
    """What a conditional write is allowed to announce."""

    WRITTEN = "written"
    LOST = "lost"
    PENDING = "pending"
    UNKNOWN = "unknown"


@dataclass(slots=True)
class Settled:
    """Verdict plus the evidence: the row read back, and the write's exception."""

    verdict: WriteVerdict
    row: Row | None = None
    error: BaseException | None = None

    @property
    def may_announce(self) -> bool:
        return self.verdict is WriteVerdict.WRITTEN

    @property
    def closed_by_someone_else(self) -> bool:
        return self.verdict is WriteVerdict.LOST


async def settle_conditionally(
    write: Callable[[], Awaitable[Any]],
    *,
    read_back: Callable[[str], Awaitable[Row | None]] | None = None,
    row_id: str = "",
    what: str = "row",
    logger: logging.Logger | None = None,
) -> Settled:
    """Run *write*, then find out what the store actually holds.

    ``write`` returns the conditional write's boolean (``False`` = "the row was
    already closed") or ``None`` when the hook does not report one; anything but
    ``False`` is taken as "it landed", which is what an embedder without a store
    means by passing no hook at all.
    """
    sink = logger or log
    try:
        changed = await write()
    except Exception as exc:  # noqa: BLE001 - a failed write must not announce a win
        sink.warning("could not persist %s", what, exc_info=True)
        row = await _read_back(read_back, row_id, sink)
        if row is None:
            return Settled(WriteVerdict.UNKNOWN, None, exc)
        if row.get("status") == "pending":
            return Settled(WriteVerdict.PENDING, row, exc)
        return Settled(WriteVerdict.LOST, row, exc)

    if changed is None or changed:
        return Settled(WriteVerdict.WRITTEN)

    # ``rowcount == 0``: some other writer closed the row. The row, not the
    # caller's intent, decides what may be announced.
    row = await _read_back(read_back, row_id, sink)
    if row is None or row.get("status") == "pending":
        # A conditional write that reports "no change" while the row still says
        # ``pending`` is a lying adapter; a row we cannot read is a guess. Never
        # announce on either.
        return Settled(WriteVerdict.UNKNOWN, row)
    return Settled(WriteVerdict.LOST, row)


async def _read_back(
    read_back: Callable[[str], Awaitable[Row | None]] | None,
    row_id: str,
    sink: logging.Logger,
) -> Row | None:
    if read_back is None:
        return None
    try:
        return await read_back(row_id)
    except Exception:  # noqa: BLE001 - an unreadable store is no licence to guess
        sink.warning("could not read %s back", row_id, exc_info=True)
        return None


__all__ = ["Settled", "WriteVerdict", "settle_conditionally"]
