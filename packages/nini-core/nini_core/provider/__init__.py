"""Providers: scripted fake + OpenAI-compatible HTTP."""

from __future__ import annotations

import os

from .base import (
    Done,
    ErrorEvent,
    Provider,
    ProviderConfig,
    ProviderEvent,
    ReasoningDelta,
    Retried,
    TextDelta,
    ToolCall,
    ToolCallDelta,
    Usage,
)
from .echo import EchoProvider, call, reasoning_turn, text_turn, tool_turn
from .openai import OpenAICompatProvider

__all__ = [
    "Done",
    "EchoProvider",
    "ErrorEvent",
    "OpenAICompatProvider",
    "Provider",
    "ProviderConfig",
    "ProviderEvent",
    "ReasoningDelta",
    "Retried",
    "TextDelta",
    "ToolCall",
    "ToolCallDelta",
    "Usage",
    "call",
    "provider_from_env",
    "reasoning_turn",
    "text_turn",
    "tool_turn",
]


def provider_from_env() -> Provider:
    """Resolve the model provider.

    Priority: ``NINI_BASE_URL``/``NINI_API_KEY``/``NINI_MODEL`` env vars, then
    ``~/.nini/providers.json`` (``default = "provider/model"``), then echo.
    """
    try:
        from ..providers import ProviderConfigError, load, resolve_default

        resolved = resolve_default(load())
    except ProviderConfigError:
        resolved = None
    except Exception:  # unreadable/invalid file must not stop the daemon
        resolved = None
    if resolved is not None and resolved.base_url:
        provider = OpenAICompatProvider(
            base_url=resolved.base_url,
            api_key=resolved.api_key or "",
            model=resolved.model or None,
        )
        provider.source = "file"
        provider.provider_id = resolved.provider_id
        # ADR-0010: the gateway's own verified capability — never assumed.
        provider.mid_system_message = bool(resolved.mid_system_message)
        return provider
    if (
        os.environ.get("NINI_BASE_URL")
        or os.environ.get("NINI_API_KEY")
        or os.environ.get("NINI_MODEL")
    ):
        provider = OpenAICompatProvider()
        provider.source = "env"
        return provider
    provider = EchoProvider()
    provider.source = "echo"
    return provider
