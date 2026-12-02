"""Test double: a Runtime with no sqlite and (by default) no model.

``MemoryRuntime`` speaks the exact contract v1 surface, keeps everything in
process memory and answers prompts with :class:`~nini_core.provider.echo.EchoProvider`.
Service unit tests can therefore drive the whole engine — sessions, streaming
events, tool calls, permissions, abort — without touching disk or the network.
"""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import Any

from .provider.base import Provider, ProviderEvent
from .provider.echo import EchoProvider
from .runtime import RuntimeBase
from .store import MemoryStore


class MemoryRuntime(RuntimeBase):
    def __init__(
        self,
        *,
        workspace: Path | str | None = None,
        script: Sequence[Sequence[ProviderEvent]] | None = None,
        provider: Provider | None = None,
        model: str = "echo",
        **kwargs: Any,
    ) -> None:
        store = MemoryStore()
        self.db_path: Path | None = None
        super().__init__(
            store,
            workspace=workspace,
            provider=provider if provider is not None else EchoProvider(script),
            model=model,
            **kwargs,
        )


__all__ = ["MemoryRuntime"]
