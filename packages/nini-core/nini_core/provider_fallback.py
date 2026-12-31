"""Configured provider/model fallback for a request that died before any output.

Production's default gateway can answer ``503`` intermittently. Compaction has
had a provider fallback since PR #25, but a normal model call still ended the
turn on the first retryable provider error. This module owns the one rule that
makes a fallback safe:

* **nothing has been emitted yet** (no ``TextDelta`` / ``ReasoningDelta`` /
  ``ToolCallDelta`` / ``Done``) and the provider failed with a retryable error
  (or raised) → switch to the configured fallback provider/model and replay the
  exact same request once;
* anything already streamed → never switch (the same sentence would appear
  twice); the original ``ErrorEvent`` is yielded untouched.

The switch is announced as :class:`~nini_core.provider.base.Retried` so the
agent publishes the existing ``provider.retried`` event
(``reason="provider_fallback"``) — no new event type is registered.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

from .provider.base import (
    Done,
    ErrorEvent,
    ProviderEvent,
    ReasoningDelta,
    Retried,
    TextDelta,
    ToolCallDelta,
)

#: Provider error codes that are safe to retry on another provider/model.
#: Anything auth-shaped (``auth_error``, ``model_not_found``, ``bad_request``,
#: …) is configuration, not weather, and is never retried.
RETRYABLE_PROVIDER_CODES = frozenset(
    {
        "provider_error",  # HTTP >= 500 (503 overloaded is the production case)
        "rate_limited",  # HTTP 429
        "connect_error",
        "stream_interrupted",
    }
)

#: The ``Retried.reason`` announced when the switch happens.
FALLBACK_REASON = "provider_fallback"

_CONTENT_EVENTS = (TextDelta, ReasoningDelta, ToolCallDelta)


def is_retryable_provider_error(event: ErrorEvent) -> bool:
    """True when *event* is a pre-content failure worth another provider."""

    if event.partial:
        return False
    return event.code in RETRYABLE_PROVIDER_CODES


def fallback_model_id(fallback_ref: str, provider: Any) -> str:
    """The model id to send to *provider* for the configured *fallback_ref*.

    The routed provider already carries the model id parsed from the catalogue
    (``provider.model``); a bare/unknown provider falls back to the part after
    ``provider/`` in the configured reference.
    """

    model = getattr(provider, "model", None)
    if isinstance(model, str) and model.strip():
        return model.strip()
    _, sep, rest = fallback_ref.partition("/")
    rest = rest.strip()
    return rest if sep and rest else fallback_ref.strip()


def provider_identity(provider: Any) -> tuple[str, Any]:
    """Stable identity for *provider* (catalogue id, URL, else the object).

    Two instances of the same catalogue provider built for different models
    share a ``provider_id``; an anonymous test double is compared by object id.
    """

    provider_id = getattr(provider, "provider_id", None)
    if isinstance(provider_id, str) and provider_id.strip():
        return ("id", provider_id.strip())
    base_url = getattr(provider, "base_url", None)
    if isinstance(base_url, str) and base_url.strip():
        return ("url", base_url.strip().rstrip("/"))
    return ("obj", id(provider))


def same_provider_model(
    provider_a: Any,
    model_a: str | None,
    provider_b: Any,
    model_b: str | None,
) -> bool:
    """True when both sides would hit the same provider *and* the same model."""

    if provider_a is provider_b:
        return True
    return provider_identity(provider_a) == provider_identity(provider_b) and (
        (model_a or "") == (model_b or "")
    )


async def stream_with_fallback(
    primary: Any,
    fallback: Any,
    fallback_model: str,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    *,
    model: str | None,
) -> AsyncIterator[ProviderEvent]:
    """Yield *primary*'s events; switch to *fallback* once on a pre-content failure.

    Only wraps ``provider.stream(...)``: the rest of ``_stream_assistant``
    (steer settling, delta batching, console record, ``ErrorEvent`` →
    ``AgentFailure``) sees one ordinary stream regardless of which provider
    produced the events.
    """

    emitted = False
    switched = False
    try:
        async for event in primary.stream(messages, tools, model=model):
            if isinstance(event, (_CONTENT_EVENTS, Done)):
                emitted = True
            if isinstance(event, ErrorEvent) and not emitted and not switched:
                if is_retryable_provider_error(event):
                    switched = True
                    yield Retried(attempt=1, reason=FALLBACK_REASON)
                    async for fb_event in fallback.stream(messages, tools, model=fallback_model):
                        yield fb_event
                    return
            yield event
    except Exception:  # noqa: BLE001 - a transport exception before content is safe to switch
        if emitted or switched:
            raise
        switched = True
        yield Retried(attempt=1, reason=FALLBACK_REASON)
        async for fb_event in fallback.stream(messages, tools, model=fallback_model):
            yield fb_event


__all__ = [
    "FALLBACK_REASON",
    "RETRYABLE_PROVIDER_CODES",
    "fallback_model_id",
    "is_retryable_provider_error",
    "provider_identity",
    "same_provider_model",
    "stream_with_fallback",
]
