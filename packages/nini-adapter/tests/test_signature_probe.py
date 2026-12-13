"""T1017 — one signature rule, one drop trace, everywhere.

Before this module the "can this runtime take optional kwarg X?" question was
answered by four hand-written probes that disagreed on ``**kwargs``:

* ``router._prompt_takes``        — a name **or** ``**kwargs``;
* ``routes``                      — ``author`` counted ``**kwargs``,
  ``client_request_id`` / ``queue`` / ``priority`` did **not**;
* ``core_agent._params``          — a name only;
* ``server._param_names``         — a name only.

On a delegating wrapper (``async def prompt(self, …, **kwargs)``) that meant the
same value was forwarded at one hop and silently dropped at the next (T845 for
``owner_code_id``, T847 for ``author``). These tests pin the unified contract:

* :func:`takes` — "safe to pass": a named parameter **or** ``**kwargs``;
* :func:`declares` — "states it handles this": a named parameter only;
* :func:`note_drop` — the drop is traced **once** per ``(owner, hop, kwarg)``.
"""

from __future__ import annotations

import logging

import pytest
from nini_adapter.signature import declares, has_dropped, note_drop, params, takes


# --------------------------------------------------------------- the two rules
def test_named_parameter_is_taken_and_declared() -> None:
    async def prompt(self, session_id, text, *, author=None): ...

    assert takes(prompt, "author") is True
    assert declares(prompt, "author") is True
    assert takes(prompt, "queue") is False


def test_var_keyword_is_taken_but_not_declared() -> None:
    """A ``**kwargs`` sink swallows the kwarg, so forwarding is safe — but it
    promises nothing, so it must never *advertise* a capability or steer."""

    async def prompt(self, session_id, text, **kwargs): ...

    assert takes(prompt, "author") is True
    assert takes(prompt, "client_request_id") is True
    assert takes(prompt, "queue") is True
    assert declares(prompt, "author") is False
    assert declares(prompt, "client_request_id") is False
    assert declares(prompt, "queue") is False


def test_bare_signature_takes_nothing_optional() -> None:
    async def prompt(self, session_id, text): ...

    for name in ("author", "client_request_id", "queue", "priority", "delivery"):
        assert takes(prompt, name) is False
        assert declares(prompt, name) is False


def test_var_positional_does_not_count() -> None:
    """``*args`` is not a keyword sink: the value still cannot be passed."""

    async def prompt(self, session_id, text, *args): ...

    assert takes(prompt, "author") is False


def test_positional_only_name_is_not_keyword_callable() -> None:
    """A positional-only parameter has a name but cannot be handed by keyword,
    so the probe must say "no" (this is what the old kind-blind checks missed)."""

    async def prompt(self, session_id, text, author=None, /): ...

    assert takes(prompt, "author") is False
    assert declares(prompt, "author") is False


def test_bound_method_and_plain_function_agree() -> None:
    class R:
        async def prompt(self, session_id, text, *, author=None): ...

    assert takes(R().prompt, "author") is True
    assert takes(R.prompt, "author") is True
    assert params(R().prompt) == params(R.prompt)


def test_uninspectable_callable_is_safe_no() -> None:
    # A C builtin cannot be inspected; the probe must not raise.
    assert takes(len, "author") is False
    assert declares(len, "author") is False


# ------------------------------------------------------------ the drop trace
class _Owner:
    """A stand-in for a runtime: it can hold the per-owner drop marker."""


def test_note_drop_warns_once_then_falls_to_debug(
    caplog: pytest.LogCaptureFixture,
) -> None:
    log = logging.getLogger("nini_adapter.test.drop")
    owner = _Owner()
    with caplog.at_level(logging.DEBUG, logger="nini_adapter.test.drop"):
        note_drop(log, owner, "hop", "author", "dropped author for session %s", "ses_1")
        note_drop(log, owner, "hop", "author", "dropped author for session %s", "ses_1")
        note_drop(log, owner, "hop", "author", "dropped author for session %s", "ses_1")

    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1
    assert "ses_1" in warnings[0].getMessage()
    assert "author" in warnings[0].getMessage()
    # And the two repeats were still recorded, at debug level, so nothing is
    # genuinely lost from the log — only de-duplicated.
    assert sum(1 for r in caplog.records if r.levelno == logging.DEBUG) == 2
    assert has_dropped(owner, "hop", "author") is True


def test_note_drop_is_per_owner_and_per_kwarg(
    caplog: pytest.LogCaptureFixture,
) -> None:
    log = logging.getLogger("nini_adapter.test.drop2")
    first, second = _Owner(), _Owner()
    with caplog.at_level(logging.WARNING, logger="nini_adapter.test.drop2"):
        note_drop(log, first, "hop", "author", "drop author")
        note_drop(log, first, "hop", "client_request_id", "drop crid")
        note_drop(log, second, "hop", "author", "drop author")

    # Two different kwargs and two different runtimes are two independent traces.
    assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 3
    assert has_dropped(first, "hop", "author")
    assert has_dropped(first, "hop", "client_request_id")
    assert has_dropped(second, "hop", "author")
    assert not has_dropped(second, "hop", "client_request_id")


def test_note_drop_still_warns_when_owner_cannot_hold_the_marker(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A frozen/slotted double cannot carry the marker; losing the de-dup is
    safe, losing the *warning* is not."""

    class Frozen:
        __slots__ = ()

    log = logging.getLogger("nini_adapter.test.drop3")
    with caplog.at_level(logging.WARNING, logger="nini_adapter.test.drop3"):
        note_drop(log, Frozen(), "hop", "author", "drop author")
        note_drop(log, Frozen(), "hop", "author", "drop author")

    assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 2
