"""OpenAI-compatible ``/chat/completions`` SSE provider.

Configuration comes from the environment unless overridden:

* ``NINI_BASE_URL`` (default ``https://api.openai.com/v1``)
* ``NINI_API_KEY``
* ``NINI_MODEL`` (default ``gpt-4o-mini``)
* ``NINI_STREAM_RETRIES`` (default ``1``) — how many times a stream that died
  *before the first delta* is restarted. ``0`` disables the retry.

Tool calls arrive as fragments (``delta.tool_calls[].function.arguments``); they
are concatenated by index and only emitted assembled in :class:`Done`, which is
what the agent needs. Fragments are also yielded as :class:`ToolCallDelta` for
observability.

Transport failures come in two shapes and only one of them may be retried:

* **before the first delta** nothing reached the model's audience yet, so a
  fresh request cannot duplicate text — restart it (bounded, see
  ``NINI_STREAM_RETRIES``);
* **after the first delta** a restart would replay the same sentence, so the
  stream fails with :class:`ErrorEvent` ``partial=True`` and the caller keeps
  what it already received.

HTTP statuses keep their existing semantics (no retry), except ``429 / 502 /
503 / 504``, which are retried once — the gateway's own transient answers.
"""

from __future__ import annotations

import asyncio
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
    Retried,
    TextDelta,
    ToolCall,
    ToolCallDelta,
    Usage,
)

#: How many characters of a raw exception/body survive in ``ErrorEvent.detail``.
DETAIL_LIMIT = 200

#: Statuses worth one more attempt: the gateway answered "try again shortly".
RETRYABLE_STATUS = frozenset({429, 502, 503, 504})

#: "Could not get connected at all" — DNS, refused TCP, proxy, TLS.
_CONNECT_ERRORS: tuple[type[Exception], ...] = (
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.ProxyError,
    httpx.UnsupportedProtocol,
)


def _env_retries() -> int:
    """``NINI_STREAM_RETRIES``: bounded, non-negative, default ``1``."""
    raw = os.environ.get("NINI_STREAM_RETRIES")
    if raw is None or not raw.strip():
        return 1
    try:
        return max(0, int(raw))
    except ValueError:
        return 1


def _detail(exc: BaseException) -> str:
    return f"{type(exc).__name__}: {exc}"[:DETAIL_LIMIT]


def _http_failure(status: int, body: str) -> ErrorEvent:
    """Map an HTTP status onto a machine code + one sentence a user can act on."""
    detail = body[:DETAIL_LIMIT]
    if status in (401, 403):
        return ErrorEvent(code="auth_error", message="模型服务拒绝了这把 key", detail=detail)
    if status == 429:
        return ErrorEvent(code="rate_limited", message="模型服务限流，请稍后再试", detail=detail)
    if status >= 500:
        return ErrorEvent(code="provider_error", message=f"模型服务返回 {status}", detail=detail)
    # Unknown 4xx keeps the old spelling (`http_400: ...`) so nothing that logs
    # on it has to change; only the four documented cases got a friendly name.
    return ErrorEvent(code=f"http_{status}", message=f"{status}: {body}", detail=detail)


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
        retries: int | None = None,
        retry_delay: float = 0.3,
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
        # ``None`` means "read NINI_STREAM_RETRIES at call time"; an explicit
        # value is for tests and for embeddings that pin their own policy.
        self._retries = retries
        self.retry_delay = float(retry_delay)

    # -- lifecycle ---------------------------------------------------------
    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=self.timeout)
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and self._owns_client:
            await self._client.aclose()
            self._client = None

    @property
    def retries(self) -> int:
        return _env_retries() if self._retries is None else max(0, int(self._retries))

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

        url = f"{self.base_url}/chat/completions"
        max_retries = self.retries
        attempts = 0

        # One `stream()` call owns the whole retry loop: the boundary that makes
        # a retry safe ("has this request emitted anything?") only exists here.
        while True:
            attempts += 1
            # Any delta of any kind already reached the caller. A retry from here
            # on would replay that content, so it is forbidden.
            emitted = False
            accumulated: dict[int, dict[str, Any]] = {}
            usage = Usage()
            finish_reason: str | None = None
            try:
                async with self._http().stream(
                    "POST", url, json=payload, headers=headers
                ) as response:
                    if response.status_code >= 400:
                        body = (await response.aread()).decode("utf-8", "replace")[:500]
                        if response.status_code in RETRYABLE_STATUS and attempts <= max_retries:
                            yield Retried(attempt=attempts, reason=f"http_{response.status_code}")
                            await asyncio.sleep(self.retry_delay)
                            continue
                        yield _http_failure(response.status_code, body)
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
                        if not isinstance(obj, dict):
                            continue
                        # OpenAI-compatible gateways may answer HTTP 200 and then
                        # report the failure in-band as ``{"error": {...}}`` (no
                        # ``choices``). Swallowing it left the turn with no text
                        # and no error, i.e. the vague "模型没有返回内容（空响应）"
                        # notice, so surface it as a real provider error.
                        if obj.get("error"):
                            failure = obj["error"]
                            text = (
                                failure.get("message")
                                if isinstance(failure, dict)
                                else str(failure)
                            ) or str(failure)
                            text = str(text).strip() or "模型服务返回未知错误"
                            yield ErrorEvent(
                                code="provider_error",
                                message=f"模型服务报错: {text}"[:DETAIL_LIMIT],
                                detail=text[:DETAIL_LIMIT],
                                partial=emitted,
                            )
                            return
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
                                reasoning_tokens=int(
                                    completion_details.get("reasoning_tokens") or 0
                                ),
                                cached_tokens=cached_tokens,
                            )
                        for choice in obj.get("choices") or []:
                            delta = choice.get("delta") or {}
                            if choice.get("finish_reason"):
                                finish_reason = choice["finish_reason"]
                            reasoning = next(
                                (
                                    delta.get(field)
                                    for field in (
                                        "reasoning_content",
                                        "reasoning",
                                        "reasoning_text",
                                    )
                                    if isinstance(delta.get(field), str) and delta[field]
                                ),
                                None,
                            )
                            if reasoning:
                                emitted = True
                                yield ReasoningDelta(text=reasoning)
                            content = delta.get("content")
                            if isinstance(content, list):
                                content = "".join(
                                    part.get("text", "")
                                    for part in content
                                    if isinstance(part, dict)
                                )
                            if content:
                                emitted = True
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
                                emitted = True
                                yield ToolCallDelta(
                                    index=index,
                                    id=fragment.get("id"),
                                    name=function.get("name"),
                                    arguments_delta=arguments,
                                )
            except httpx.TransportError as exc:
                # The user's proxy chain closed the connection mid-body
                # (`RemoteProtocolError: ... incomplete chunked read`, the
                # 2026-12-07 report). Retry only while nothing was emitted.
                if not emitted and attempts <= max_retries:
                    yield Retried(attempt=attempts, reason=type(exc).__name__)
                    await asyncio.sleep(self.retry_delay)
                    continue
                if emitted:
                    yield ErrorEvent(
                        code="stream_interrupted",
                        message="模型输出中途连接中断，可重试本条消息",
                        detail=_detail(exc),
                        partial=True,
                    )
                elif isinstance(exc, _CONNECT_ERRORS):
                    yield ErrorEvent(
                        code="connect_error",
                        message="无法连接模型服务，请检查网络或代理",
                        detail=_detail(exc),
                    )
                else:
                    yield ErrorEvent(
                        code="stream_interrupted",
                        message="模型输出中途连接中断，可重试本条消息",
                        detail=_detail(exc),
                    )
                return
            except httpx.HTTPError as exc:
                # Non-transport HTTP client errors (bad URL, redirect loop, …):
                # retrying cannot help, so fail with the same connect wording.
                yield ErrorEvent(
                    code="connect_error",
                    message="无法连接模型服务，请检查网络或代理",
                    detail=_detail(exc),
                )
                return
            if (
                not emitted
                and not accumulated
                and finish_reason is None
                and attempts <= max_retries
            ):
                # HTTP 200 with a stream that carried nothing at all (no text,
                # no tool call, no finish_reason): the gateway gave up before
                # answering. Nothing reached the user, so one bounded retry is
                # safe; without it the turn dies on the vague
                # "模型没有返回内容（空响应）" notice.
                yield Retried(attempt=attempts, reason="empty_stream")
                await asyncio.sleep(self.retry_delay)
                continue
            break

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
