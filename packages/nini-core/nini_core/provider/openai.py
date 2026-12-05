"""OpenAI-compatible ``/chat/completions`` SSE provider.

Configuration comes from the environment unless overridden:

* ``NINI_BASE_URL`` (default ``https://api.openai.com/v1``)
* ``NINI_API_KEY``
* ``NINI_MODEL`` (default ``gpt-4o-mini``)

Tool calls arrive as fragments (``delta.tool_calls[].function.arguments``); they
are concatenated by index and only emitted assembled in :class:`Done`, which is
what the agent needs. Fragments are also yielded as :class:`ToolCallDelta` for
observability.
"""

from __future__ import annotations

import json
import os
from collections.abc import AsyncIterator
from typing import Any

import httpx

from .base import (
    Done,
    ErrorEvent,
    ProviderEvent,
    ReasoningDelta,
    TextDelta,
    ToolCall,
    ToolCallDelta,
    Usage,
)


class OpenAICompatProvider:
    name = "openai"

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        timeout: float = 120.0,
        temperature: float | None = None,
        max_tokens: int | None = None,
        extra_headers: dict[str, str] | None = None,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.base_url = (
            base_url or os.environ.get("NINI_BASE_URL") or "https://api.openai.com/v1"
        ).rstrip("/")
        self.api_key = api_key if api_key is not None else os.environ.get("NINI_API_KEY", "")
        self.model = model or os.environ.get("NINI_MODEL") or "gpt-4o-mini"
        self.timeout = float(timeout)
        self.temperature = temperature
        self.max_tokens = max_tokens
        self.extra_headers = dict(extra_headers or {})
        self._client = client
        self._owns_client = client is None

    # -- lifecycle ---------------------------------------------------------
    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=self.timeout)
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and self._owns_client:
            await self._client.aclose()
            self._client = None

    # -- stream ------------------------------------------------------------
    async def stream(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        *,
        model: str | None = None,
    ) -> AsyncIterator[ProviderEvent]:
        payload: dict[str, Any] = {
            "model": model or self.model,
            "messages": messages,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"
        if self.temperature is not None:
            payload["temperature"] = self.temperature
        if self.max_tokens is not None:
            payload["max_tokens"] = self.max_tokens
        headers = {"Content-Type": "application/json", **self.extra_headers}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        accumulated: dict[int, dict[str, Any]] = {}
        usage = Usage()
        finish_reason: str | None = None
        url = f"{self.base_url}/chat/completions"

        try:
            async with self._http().stream("POST", url, json=payload, headers=headers) as response:
                if response.status_code >= 400:
                    body = (await response.aread()).decode("utf-8", "replace")[:500]
                    yield ErrorEvent(
                        code=f"http_{response.status_code}",
                        message=f"{response.status_code}: {body}",
                    )
                    return
                async for raw_line in response.aiter_lines():
                    line = raw_line.strip()
                    if not line or line.startswith(":"):
                        continue
                    if not line.startswith("data:"):
                        continue
                    chunk = line[len("data:") :].strip()
                    if chunk == "[DONE]":
                        break
                    try:
                        obj = json.loads(chunk)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(obj.get("usage"), dict):
                        completion_details = obj["usage"].get("completion_tokens_details") or {}
                        prompt_details = obj["usage"].get("prompt_tokens_details") or {}
                        # DeepSeek reports the cache hit as the top-level
                        # ``prompt_cache_hit_tokens`` (``prompt_tokens`` = hit + miss);
                        # OpenAI reports it as ``prompt_tokens_details.cached_tokens``.
                        # Reading both shapes keeps the turn budget from charging the
                        # cached prefix as real work (which made long sessions trip the
                        # token budget every few steps).
                        cached_tokens = int(
                            obj["usage"].get("prompt_cache_hit_tokens")
                            or prompt_details.get("cached_tokens")
                            or 0
                        )
                        usage = Usage(
                            input_tokens=int(obj["usage"].get("prompt_tokens") or 0),
                            output_tokens=int(obj["usage"].get("completion_tokens") or 0),
                            reasoning_tokens=int(completion_details.get("reasoning_tokens") or 0),
                            cached_tokens=cached_tokens,
                        )
                    for choice in obj.get("choices") or []:
                        delta = choice.get("delta") or {}
                        if choice.get("finish_reason"):
                            finish_reason = choice["finish_reason"]
                        reasoning = next(
                            (
                                delta.get(field)
                                for field in ("reasoning_content", "reasoning", "reasoning_text")
                                if isinstance(delta.get(field), str) and delta[field]
                            ),
                            None,
                        )
                        if reasoning:
                            yield ReasoningDelta(text=reasoning)
                        content = delta.get("content")
                        if isinstance(content, list):
                            content = "".join(
                                part.get("text", "") for part in content if isinstance(part, dict)
                            )
                        if content:
                            yield TextDelta(text=str(content))
                        for fragment in delta.get("tool_calls") or []:
                            index = int(fragment.get("index") or 0)
                            slot = accumulated.setdefault(
                                index, {"id": None, "name": None, "arguments": ""}
                            )
                            if fragment.get("id"):
                                slot["id"] = fragment["id"]
                            function = fragment.get("function") or {}
                            if function.get("name"):
                                slot["name"] = function["name"]
                            arguments = function.get("arguments") or ""
                            if arguments:
                                slot["arguments"] += arguments
                            yield ToolCallDelta(
                                index=index,
                                id=fragment.get("id"),
                                name=function.get("name"),
                                arguments_delta=arguments,
                            )
        except httpx.HTTPError as exc:
            yield ErrorEvent(code="http_error", message=f"{type(exc).__name__}: {exc}")
            return

        yield Done(
            usage=usage,
            finish_reason=finish_reason or ("tool_calls" if accumulated else "stop"),
            tool_calls=[self._assemble(index, slot) for index, slot in sorted(accumulated.items())],
        )

    @staticmethod
    def _assemble(index: int, slot: dict[str, Any]) -> ToolCall:
        raw = (slot.get("arguments") or "").strip()
        arguments: dict[str, Any] = {}
        if raw:
            try:
                decoded = json.loads(raw)
                arguments = decoded if isinstance(decoded, dict) else {"value": decoded}
            except json.JSONDecodeError:
                arguments = {}
        return ToolCall(
            id=slot.get("id") or f"call_{index}",
            name=slot.get("name") or "unknown",
            arguments=arguments,
            raw_arguments=raw or None,
        )


__all__ = ["OpenAICompatProvider"]
