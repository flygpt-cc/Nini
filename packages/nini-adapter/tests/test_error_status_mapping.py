"""T1041 — the HTTP status contract at the adapter seam: 503 vs 404.

The daemon's session routes answer two very different things for a session id
that cannot be read, and clients act on the difference (404 = "this session is
gone, drop it"; 503 = "the backend is temporarily unavailable, keep it and
retry"):

* an adapter that is not running / in a restart window raises
  :class:`AdapterUnavailable` (``protocol._ensure_ready`` / transport failures;
  ``errors.AdapterUnavailable`` carries ``http_status = 503`` and
  ``code = "adapter_unavailable"``). ``SessionScope._live_row`` catches only
  ``LookupError``/``KeyError``, so this propagates unchanged to the daemon's
  ``NiniError`` handler → **503 adapter_unavailable**;
* an adapter answering ``-32010 session_not_found`` is translated by
  ``RemoteRuntime._translate`` to ``KeyError``; ``SessionScope.get_or_404``
  maps ``LookupError``/``KeyError`` to **404 not_found**.

These two tests pin that split from the adapter side (the daemon-level HTTP
assertion belongs in ``apps/nini-service/tests/`` — see the T1041 report gap).
"""

from __future__ import annotations

import pytest
from nini_adapter import AdapterSpec, AdapterUnavailable, RemoteRuntime

pytestmark = pytest.mark.asyncio


async def test_agent_unavailable_is_a_503_not_a_404() -> None:
    """A never-started / stopping adapter is a temporary outage, not a missing row."""
    runtime = RemoteRuntime(AdapterSpec(command=["/nonexistent/nini-agent"]))
    with pytest.raises(AdapterUnavailable) as get_error:
        await runtime.get_session("ses_guest")
    assert get_error.value.http_status == 503
    assert get_error.value.code == "adapter_unavailable"

    with pytest.raises(AdapterUnavailable) as list_error:
        await runtime.list_sessions()
    assert list_error.value.http_status == 503
    assert list_error.value.code == "adapter_unavailable"


async def test_missing_session_is_a_404_signal_not_503(echo_command: list[str]) -> None:
    """``-32010 session_not_found`` reaches the daemon as ``KeyError`` → 404."""
    spec = AdapterSpec(command=echo_command, restart_backoff=(0.05, 0.1))
    runtime = RemoteRuntime(spec, workspace="/tmp")
    await runtime.start()
    try:
        with pytest.raises(KeyError) as missing:
            await runtime.get_session("ses_missing")
    finally:
        await runtime.stop()
    assert not isinstance(missing.value, AdapterUnavailable), (
        "an unknown session must never be reported as an unavailable backend"
    )
