"""One rule for "what optional keyword does this callable accept?" (T1017).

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

Two predicates, both derived from one signature read:

* :func:`takes` — "safe to pass": a named parameter **or** a ``**kwargs`` sink.
  A sink will not raise ``TypeError``, and a delegating wrapper genuinely
  forwards the value, so this is the rule for *forwarding an optional kwarg*.
* :func:`declares` — "states it handles this": a named parameter only. A
  ``**kwargs`` sink accepts anything but promises nothing, so this is the rule
  for *advertising a capability* (``prompt.author``, ``prompt.delivery``) and for
  decisions that must stay a promise (steer, not "I got the kwarg").

:func:`note_drop` is the shared trace: a value the host will not forward is
logged **once** per ``(owner, hop, kwarg)`` and as ``debug`` afterwards, so an
operator always sees the first loss with the session it belonged to, and a busy
install does not flood the log (T847's "never silent, never a storm").
"""

from __future__ import annotations

import functools
import inspect
import logging
from typing import Any

_EMPTY: frozenset[str] = frozenset()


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


def takes(fn: Any, name: str) -> bool:
    """True when *fn* can be handed keyword *name* without a ``TypeError``.

    A named parameter counts, and so does a ``**kwargs`` sink: a delegating
    wrapper must keep receiving the value it forwards, or the loss simply moves
    one hop down (the T847 bug).
    """
    names, has_var_keyword = _facts(_function_of(fn))
    return name in names or has_var_keyword


def declares(fn: Any, name: str) -> bool:
    """True only when *fn* names *name* explicitly and can take it as a keyword.

    A ``**kwargs`` sink swallows anything, so it can answer :func:`takes` but not
    :func:`declares`. This is the honest predicate where accepting the kwarg is
    not the same as honouring it — a capability bit, or steer-vs-queue.
    """
    return name in params(fn)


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
    is actionable. An owner that cannot hold the marker (a frozen/slotted double)
    is warned every time rather than silently — losing the de-dup is safe.
    """
    seen = getattr(owner, _DROP_ATTR, None)
    if seen is None:
        seen = set()
        try:
            setattr(owner, _DROP_ATTR, seen)
        except (AttributeError, TypeError):
            log.warning(message, *args)
            return
    key = (hop, kwarg)
    if key in seen:
        log.debug("suppressed repeat drop of %r on %s", kwarg, hop)
        return
    seen.add(key)
    log.warning(message, *args)


def has_dropped(owner: Any, hop: str, kwarg: str) -> bool:
    """True when :func:`note_drop` already warned for this ``(owner, hop, kwarg)``.

    Exposed for tests and for an assertion that "the drop was recorded", without
    reaching into the private attribute.
    """
    seen = getattr(owner, _DROP_ATTR, None)
    return isinstance(seen, set) and (hop, kwarg) in seen


__all__ = ["declares", "has_dropped", "note_drop", "params", "takes"]
