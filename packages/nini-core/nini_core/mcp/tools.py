"""Bridge MCP tools into the core :class:`~nini_core.tools.ToolRegistry`.

Naming
------
``mcp__<server>__<tool>``. The double underscore namespace is reserved: built-in
tools (``read``, ``write``, ...) can never collide with a connector, and the
permission layer can tell MCP tools apart from local tools by prefix alone.

Validation
----------
``inputSchema`` is passed through to the provider unchanged so the model sees
the server's real contract. Before a call we do a *lenient* local check:
required fields must be present and declared scalar/list/object types must
match; unknown fields are preserved and forwarded (JSON Schema
``additionalProperties`` default is true, and servers frequently accept richer
arguments than their schema advertises). ``anyOf`` / ``oneOf`` / ``allOf``
branches, ``enum`` and ``format`` are not enforced locally — the server is the
authority.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from ..tools.base import Tool, ToolContext, ToolError, ToolResult, truncate
from .client import McpError

MAX_TOOL_NAME = 64
_INVALID_NAME = re.compile(r"[^A-Za-z0-9_-]")
_LONG_UNDERSCORES = re.compile(r"_{3,}")

_TYPE_NAMES = {
    "string": (str,),
    "number": (int, float),
    "integer": (int,),
    "boolean": (bool,),
    "array": (list, tuple),
    "object": (dict,),
}


def make_tool_name(server: str, tool: str) -> str:
    """Return an OpenAI-safe, collision-resistant ``mcp__server__tool`` name."""
    raw = f"mcp__{server}__{tool}"
    cleaned = _INVALID_NAME.sub("_", raw)
    cleaned = _LONG_UNDERSCORES.sub("__", cleaned)
    if len(cleaned) > MAX_TOOL_NAME:
        digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:8]
        cleaned = f"{cleaned[: MAX_TOOL_NAME - 10].rstrip('_')}__{digest}"
    return cleaned


def normalize_schema(input_schema: dict[str, Any] | None) -> dict[str, Any]:
    """Return a JSON-Schema object suitable for ``Tool.schema``."""
    if not isinstance(input_schema, dict) or not input_schema:
        return {"type": "object", "properties": {}}
    schema = dict(input_schema)
    if schema.get("type") not in (None, "object"):
        # MCP requires inputSchema to be an object schema; a malformed one must
        # not break tool listing, so fall back to an empty object schema.
        return {"type": "object", "properties": {}}
    schema.setdefault("type", "object")
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        schema["properties"] = {}
    required = schema.get("required")
    if isinstance(required, list):
        schema["required"] = [name for name in required if isinstance(name, str)]
    elif "required" in schema:
        schema["required"] = []
    return schema


def _type_matches(value: Any, expected: str) -> bool:
    if expected == "null":
        return value is None
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected == "boolean":
        return isinstance(value, bool)
    types = _TYPE_NAMES.get(expected)
    if types is None:
        return True  # unknown keyword: do not guess
    return isinstance(value, types)


def validate_arguments(schema: dict[str, Any], args: dict[str, Any]) -> None:
    """Lenient local validation; raises ``ToolError(code='bad_arguments')``."""
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return
    required = schema.get("required")
    if isinstance(required, list):
        missing = [name for name in required if isinstance(name, str) and name not in args]
        if missing:
            raise ToolError(
                f"missing required argument(s): {', '.join(missing)}", code="bad_arguments"
            )
    for key, value in args.items():
        spec = properties.get(key)
        if not isinstance(spec, dict):
            continue  # unknown field: preserved, validated by the server
        if any(branch in spec for branch in ("anyOf", "oneOf", "allOf", "$ref")):
            continue
        expected = spec.get("type")
        if isinstance(expected, str):
            if value is None and not spec.get("nullable"):
                raise ToolError(f"argument {key} must not be null", code="bad_arguments")
            if value is not None and not _type_matches(value, expected):
                raise ToolError(
                    f"argument {key} must be {expected}, got {type(value).__name__}",
                    code="bad_arguments",
                )
        elif isinstance(expected, list):
            if value is not None and not any(
                isinstance(item, str) and _type_matches(value, item) for item in expected
            ):
                raise ToolError(
                    f"argument {key} must be one of {expected}, got {type(value).__name__}",
                    code="bad_arguments",
                )


def _content_images(raw: dict[str, Any]) -> list[dict[str, str]]:
    """MCP ``image`` blocks as ``{"mime", "data"}`` pairs the model can see.

    A server that answers with an image (``nini-computer-use``'s screenshot) is
    otherwise reduced to ``[image: image/png]`` and the model never gets a
    pixel. Blocks without base64 (e.g. a URL-only image) are skipped here and
    keep their placeholder text in :func:`_content_text`.
    """
    images: list[dict[str, str]] = []
    content = raw.get("content")
    if not isinstance(content, list):
        return images
    for item in content:
        if not isinstance(item, dict) or item.get("type") != "image":
            continue
        data = item.get("data")
        if not isinstance(data, str) or not data.strip():
            continue
        mime = str(item.get("mimeType") or "image/png").strip().lower()
        images.append({"mime": mime, "data": "".join(data.split())})
    return images


def _content_text(raw: dict[str, Any]) -> str:
    chunks: list[str] = []
    content = raw.get("content")
    if isinstance(content, list):
        for item in content:
            if isinstance(item, str):
                chunks.append(item)
                continue
            if not isinstance(item, dict):
                chunks.append(str(item))
                continue
            kind = item.get("type")
            if kind == "text":
                chunks.append(str(item.get("text") or ""))
            elif kind == "image":
                mime = item.get("mimeType") or "image"
                chunks.append(f"[image: {mime}]")
            elif kind == "audio":
                mime = item.get("mimeType") or "audio"
                chunks.append(f"[audio: {mime}]")
            elif kind == "resource":
                resource = item.get("resource")
                if isinstance(resource, dict) and resource.get("text") is not None:
                    chunks.append(str(resource["text"]))
                else:
                    uri = resource.get("uri") if isinstance(resource, dict) else None
                    chunks.append(f"[resource: {uri or 'unknown'}]")
            else:
                chunks.append(json.dumps(item, ensure_ascii=False))
    return "\n".join(chunk for chunk in chunks if chunk)


def tool_result_from_call(
    raw: dict[str, Any], ctx: ToolContext, *, server: str, tool: str
) -> ToolResult:
    """Convert an MCP ``tools/call`` result into the core ``ToolResult`` shape."""
    output = _content_text(raw)
    structured = raw.get("structuredContent")
    if structured is not None and not output:
        output = json.dumps(structured, ensure_ascii=False, indent=2)
    output, dropped = truncate(output, ctx.max_output)
    if dropped:
        output += f"\n... [truncated {dropped} bytes]"
    failed = bool(raw.get("isError"))
    meta: dict[str, Any] = {"server": server, "tool": tool}
    if structured is not None:
        meta["structured"] = structured
    images = [] if failed else _content_images(raw)
    if images:
        meta["images"] = len(images)
    return ToolResult(
        ok=not failed,
        output=output,
        error=(output or f"tool '{tool}' reported an error") if failed else None,
        code="mcp_tool_error" if failed else None,
        meta=meta,
        images=images,
    )


class McpTool(Tool):
    """A remote MCP tool exposed under ``mcp__<server>__<tool>``."""

    # A remote session brings its own request deadline; a local wall clock would
    # only guess at it (and would report ``timeout`` for a call the server is
    # still servicing).
    deadline_s = None

    def __init__(
        self,
        *,
        server: str,
        remote_name: str,
        description: str,
        input_schema: dict[str, Any] | None,
        caller: Any,
        annotations: dict[str, Any] | None = None,
    ) -> None:
        self.server = server
        self.remote_name = remote_name
        self.name = make_tool_name(server, remote_name)
        summary = description.strip() or remote_name
        self.description = f"[MCP:{server}] {summary}"
        self.schema = normalize_schema(input_schema)
        self.annotations = dict(annotations or {})
        self._caller = caller  # async callable(server, tool, args) -> raw result

    # Permission dialog text: the tool name already encodes server and tool, but
    # an explicit label is clearer for humans and survives name sanitisation.
    def approval_label(self, args: dict[str, Any] | None = None) -> str:
        return f"MCP server '{self.server}' · tool '{self.remote_name}'"

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        validate_arguments(self.schema, args)
        try:
            raw = await self._caller(self.server, self.remote_name, args)
        except McpError as exc:
            raise ToolError(str(exc), code=exc.code) from exc
        if not isinstance(raw, dict):
            raise ToolError(
                f"MCP server '{self.server}' returned a non-object tool result",
                code="mcp_protocol_error",
            )
        return tool_result_from_call(raw, ctx, server=self.server, tool=self.remote_name)


__all__ = [
    "MAX_TOOL_NAME",
    "McpTool",
    "make_tool_name",
    "normalize_schema",
    "tool_result_from_call",
    "validate_arguments",
]
