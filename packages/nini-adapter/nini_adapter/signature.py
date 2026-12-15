"""One rule for "what optional keyword does this callable accept?" (T1017, T1026).

The same question — *can this runtime's ``prompt`` take ``author`` / ``queue`` /
``delivery``?* — used to be answered in three separate places with three
slightly different rules:

* ``nini_adapter.router._prompt_takes``      → a named parameter **or** ``**kwargs``;
* ``nini_service.routes``                    → ``author`` counted ``**kwargs``,
  ``client_request_id``/``queue``/``priority`` did **not**;
* ``nini_service.core_agent._params``        → a named parameter only;
* ``nini_adapter.server._param_names``       → a named parameter only.

On a delegating wrapper (``async def prompt(self, …, **kwargs)``) that meant the
same value was forwarded by one hop and silently dropped by the next (T845 for
``owner_code_id``, T847 for ``author``). This module is the single home for the
rule and for the *loud drop* that T847 introduced, so the four hops can never
drift again.

Two predicates, both derived from one signature read, named for what they mean
(T1026 — a bool with a vague name is how the two got confused):

* :func:`can_pass` — "safe to pass": a named parameter **or** a ``**kwargs`` sink.
  A sink will not raise ``TypeError``, and a delegating wrapper genuinely
  forwards the value, so this is the rule for *forwarding an optional kwarg*.
* :func:`will_handle` — "states it handles this": a named parameter only. A
  ``**kwargs`` sink accepts anything but promises nothing, so this is the rule
  for *advertising a capability* (``prompt.author``, ``prompt.delivery``), for
  steer-vs-queue, and for any other commitment the caller will *believe*.

``takes`` / ``declares`` are kept as aliases for out-of-tree importers; adapter
production code uses ``can_pass`` / ``will_handle`` (guard test:
``test_t1026_signature_commitment.py``). A site that commits to a promise is
marked ``# T1026: commitment`` and must use ``will_handle``.

:func:`note_drop` is the shared trace: a value the host will not forward is
logged **once** per ``(owner, hop, kwarg)`` and as ``debug`` afterwards, so an
operator always sees the first loss with the session it belonged to, and a busy
install does not flood the log (T847's "never silent, never a storm"). T1027
adds a process-level burst cap per ``(owner class, hop, kwarg)``: request-scoped
proxies and slotted/frozen doubles cannot carry the per-owner marker, and a
fresh instance per request would otherwise warn on every call. The first
:data:`DROP_WARN_BURST` warnings in :data:`DROP_WARN_WINDOW` seconds are still
emitted (loud), the rest fall to ``debug`` — never silence.
"""

from __future__ import annotations

import functools
import inspect
import logging
import threading
import time
from typing import Any

_EMPTY: frozenset[str] = frozenset()

#: Process-level cap on drop warnings per ``(owner class, hop, kwarg)`` within
#: :data:`DROP_WARN_WINDOW` seconds (T1027). Keeps request-scoped proxies and
#: slotted/frozen doubles from turning one loss into a warning storm.
DROP_WARN_BURST = 20
DROP_WARN_WINDOW = 60.0

_BURST_LOCK = threading.Lock()
_BURST_WARNINGS: dict[tuple[str, str, str], list[float]] = {}


def _burst_allows(owner: Any, hop: str, kwarg: str) -> bool:
    """Whether another WARNING for this ``(class, hop, kwarg)`` fits the window."""
    key = (type(owner).__qualname__, hop, kwarg)
    now = time.monotonic()
    with _BURST_LOCK:
        recent = [at for at in _BURST_WARNINGS.get(key, ()) if now - at < DROP_WARN_WINDOW]
        if len(recent) >= DROP_WARN_BURST:
            _BURST_WARNINGS[key] = recent
            return False
        recent.append(now)
        _BURST_WARNINGS[key] = recent
        return True


def _warn_bounded(
    log: logging.Logger,
    owner: Any,
    hop: str,
    kwarg: str,
    message: str,
    *args: Any,
) -> None:
    """Emit the drop WARNING unless the process-level burst window is full."""
    if _burst_allows(owner, hop, kwarg):
        log.warning(message, *args)
    else:
        log.debug("suppressed drop warning burst for %r on %s", kwarg, hop)


def _function_of(fn: Any) -> Any:
    """The plain function behind a bound method.

    A bound method is a fresh object on every attribute access, so caching on it
    would grow without bound; the underlying function is stable per class. The
    only difference in the signature is the bound receiver, which no caller here
    ever asks about.
    """
    return getattr(fn, "__func__", fn)


@functools.lru_cache(maxsize=1024)
def _facts(fn: Any) -> tuple[frozenset[str], bool]:
    """``(keywordable names, has **kwargs)`` for one callable.

    A positional-only parameter has a name but cannot be passed by keyword, so it
    is excluded — the whole point of this module is "can I hand this keyword
    over?", and a positional-only name would raise ``TypeError``.
    """
    try:
        parameters = inspect.signature(fn).parameters
    except (TypeError, ValueError):  # pragma: no cover - builtins/C callables
        return _EMPTY, False
    names = frozenset(
        p.name for p in parameters.values() if p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY)
    )
    has_var_keyword = any(p.kind is p.VAR_KEYWORD for p in parameters.values())
    return names, has_var_keyword


def params(fn: Any) -> frozenset[str]:
    """Every keyword name *fn* can be called with (empty when uninspectable)."""
    return _facts(_function_of(fn))[0]


def can_pass(fn: Any, name: str) -> bool:
    """True when *fn* can be handed keyword *name* without a ``TypeError``.

    A named parameter counts, and so does a ``**kwargs`` sink: a delegating
    wrapper must keep receiving the value it forwards, or the loss simply moves
    one hop down (the T847 bug). This is **not** a promise that the value is
    honoured — use :func:`will_handle` wherever the caller will act on that
    promise (capability bits, steer, queue, a recorded reason).
    """
    names, has_var_keyword = _facts(_function_of(fn))
    return name in names or has_var_keyword


def will_handle(fn: Any, name: str) -> bool:
    """True only when *fn* names *name* explicitly and can take it as a keyword.

    A ``**kwargs`` sink swallows anything, so it can answer :func:`can_pass` but
    not :func:`will_handle`. This is the honest predicate where accepting the
    kwarg is not the same as honouring it — a capability bit, steer-vs-queue, a
    delivered promise.
    """
    return name in params(fn)


#: Legacy names (T1017 → T1026). Out-of-tree and service imports still use these;
#: adapter production code is guarded to use the unambiguous names above.
takes = can_pass
declares = will_handle


#: ``(hop, kwarg)`` pairs already warned per owner object. Stored on the owner
#: (an ``AgentRouter``/``RemoteRuntime``/``AdapterServer``/route runtime) so the
#: trace resets with every new runtime — tests and short-lived proxies each get
#: their own first warning instead of sharing a process-wide tombstone.
_DROP_ATTR = "_nini_drop_seen"


def note_drop(
    log: logging.Logger,
    owner: Any,
    hop: str,
    kwarg: str,
    message: str,
    *args: Any,
) -> None:
    """Warn that *kwarg* is dropped, **once** per ``(owner, hop, kwarg)``.

    The first drop is a ``warning`` at the caller's logger (so the record still
    names ``nini_adapter.remote`` etc.); repeats fall to ``debug``. Callers pass
    a message that names the kwarg and the session, so the single surviving line
    is actionable. An owner that cannot hold the marker (a frozen/slotted double,
    or a request-scoped proxy created fresh per request) is warned every time
    until the process-level burst cap (:data:`DROP_WARN_BURST` per
    :data:`DROP_WARN_WINDOW` seconds per owner class) kicks in — losing the
    de-dup is safe, losing the *warning* is not.
    """
    seen = getattr(owner, _DROP_ATTR, None)
    if seen is None:
        seen = set()
        try:
            setattr(owner, _DROP_ATTR, seen)
        except (AttributeError, TypeError):
            _warn_bounded(log, owner, hop, kwarg, message, *args)
            return
    key = (hop, kwarg)
    if key in seen:
        log.debug("suppressed repeat drop of %r on %s", kwarg, hop)
        return
    seen.add(key)
    _warn_bounded(log, owner, hop, kwarg, message, *args)


def has_dropped(owner: Any, hop: str, kwarg: str) -> bool:
    """True when :func:`note_drop` already warned for this ``(owner, hop, kwarg)``.

    Exposed for tests and for an assertion that "the drop was recorded", without
    reaching into the private attribute.
    """
    seen = getattr(owner, _DROP_ATTR, None)
    return isinstance(seen, set) and (hop, kwarg) in seen


__all__ = [
    "DROP_WARN_BURST",
    "DROP_WARN_WINDOW",
    "can_pass",
    "declares",
    "has_dropped",
    "note_drop",
    "params",
    "takes",
    "will_handle",
]
