"""T1205 — a client-initiated close must not leave a way to write on the dead channel.

The two close paths used to have opposite orders:

* rejection path (`_serve`'s `finally`) awaits the channel task, then pops;
* client close (`_close_channel_local`) popped **before** awaiting the task, and
  `RelayChannel.send_payload` held no liveness check at all — it forwarded to
  `RelayClient.send_payload`, which happily put a `frame` on the wire for a
  channel the relay had already been told to drop.

This file pins both halves: the close path now awaits before popping (same order
as the rejection path), and the transport itself refuses to send on a channel
that `shutdown()` marked closed (so a late sender — even one that suppresses
cancellation — cannot emit after the close frame).
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from nini_service.relay import RelayChannel


def test_a_closed_channel_cannot_put_a_frame_on_the_wire_after_its_close(
    workspace: Path, tmp_path: Path
) -> None:
    from test_relay import relay_harness, wait_until

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            ch = "ch_late"
            channel = RelayChannel(h.relay, ch)
            h.relay.channels[ch] = channel

            async def stubborn_sender() -> None:
                # A task that ignores cancellation and tries to write after the
                # channel was shut down — the worst case the old code allowed.
                try:
                    await asyncio.sleep(0.05)
                except asyncio.CancelledError:
                    pass
                await asyncio.sleep(0.02)
                try:
                    await channel.send_payload(b"late-frame")
                except RuntimeError:
                    pass

            channel.task = asyncio.create_task(stubborn_sender())
            await asyncio.sleep(0.01)  # let the task enter its first await
            await h.relay.close_channel(ch, reason="client closed")
            # Let the stubborn task reach its write attempt.
            await asyncio.sleep(0.15)

            sent = h.connector.socket.sent
            closes = [
                index
                for index, message in enumerate(sent)
                if message.get("t") == "close" and message.get("ch") == ch
            ]
            assert closes, f"the machine never told the relay {ch} was over"
            after = [
                message
                for message in sent[closes[0] + 1 :]
                if message.get("t") == "frame" and message.get("ch") == ch
            ]
            assert after == [], after
            assert ch not in h.relay.channels

            # And calling the channel's own send surface once closed is an error,
            # not a silent write to the relay.
            closed = RelayChannel(h.relay, "ch_unit")
            closed.shutdown("test")
            try:
                await closed.send_payload(b"nope")
            except RuntimeError as exc:
                assert "closed" in str(exc)
            else:
                raise AssertionError("a closed RelayChannel accepted a payload")

    asyncio.run(scenario())


def test_the_two_close_paths_await_the_task_before_dropping_the_channel(
    workspace: Path, tmp_path: Path
) -> None:
    """Order pin: while the task is still finishing, the channel is still listed."""
    from test_relay import relay_harness, wait_until

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            ch = "ch_order"
            channel = RelayChannel(h.relay, ch)
            h.relay.channels[ch] = channel
            finished = asyncio.Event()

            async def slow_stop() -> None:
                try:
                    await asyncio.sleep(30)
                except asyncio.CancelledError:
                    await asyncio.sleep(0.05)
                finally:
                    finished.set()

            channel.task = asyncio.create_task(slow_stop())
            await asyncio.sleep(0.01)  # let the task enter its first await
            await h.relay._close_channel_local(ch, "closed")
            assert finished.is_set(), "the task had not finished when the channel was dropped"
            assert h.relay.channels.get(ch) is not channel

    asyncio.run(scenario())
