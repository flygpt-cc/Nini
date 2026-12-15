"""T1215 — an unarmed ``snapshot_gate`` must fail loudly, not pass silently.

The old double had ``snapshot_gate = None`` by default, so a test that forgot to
arm the gate got a snapshot that was never parked and still passed: "no gate"
looked identical to "the gate was armed and never fired".  ``FakeClient`` now
defaults to the ``UNARMED`` sentinel and ``snapshot_page`` raises; a test that
needs no gate opts out explicitly with ``NOT_GATED``.
"""

from __future__ import annotations

import asyncio

import pytest
from support import NOT_GATED, FakeClient

pytestmark = pytest.mark.asyncio


async def test_snapshot_page_without_an_armed_gate_raises() -> None:
    client = FakeClient()

    with pytest.raises(RuntimeError, match="did not arm snapshot_gate"):
        await client.snapshot_page("ses_1")


async def test_not_gated_is_the_explicit_opt_out() -> None:
    client = FakeClient(snapshot_gate=NOT_GATED)

    payload = await client.snapshot_page("ses_1")

    assert payload["session"]["id"] == "ses_1"
    assert payload["messages"]


async def test_an_armed_gate_parks_the_fetch_until_it_is_set() -> None:
    gate = asyncio.Event()
    client = FakeClient(snapshot_gate=gate)

    task = asyncio.create_task(client.snapshot_page("ses_1"))
    await asyncio.sleep(0)
    assert not task.done(), "an armed gate must park snapshot_page"
    assert client.snapshot_task is not None

    gate.set()
    payload = await task

    assert payload["session"]["id"] == "ses_1"
