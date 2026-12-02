"""Providers: scripted fake + OpenAI-compatible HTTP."""

from __future__ import annotations

import os

from .base import (
    Done,
    ErrorEvent,
    Provider,
    ProviderConfig,
    ProviderEvent,
    TextDelta,
    ToolCall,
    ToolCallDelta,
    Usage,
)
from .echo import EchoProvider, call, text_turn, tool_turn
from .openai import OpenAICompatProvider

__all__ = [
    "Done",
    "EchoProvider",
    "ErrorEvent",
    "OpenAICompatProvider",
    "Provider",
    "ProviderConfig",
    "ProviderEvent",
    "TextDelta",
    "ToolCall",
    "ToolCallDelta",
    "Usage",
    "call",
    "provider_from_env",
    "text_turn",
    "tool_turn",
]


def provider_from_env() -> Provider:
    """Return an HTTP provider when a model endpoint is configured, else echo."""
    if (
        os.environ.get("NINI_BASE_URL")
        or os.environ.get("NINI_API_KEY")
        or os.environ.get("NINI_MODEL")
    ):
        return OpenAICompatProvider()
    return EchoProvider()
