"""Nini computer-use MCP server (macOS).

Exposed as an MCP server rather than a desktop-only API so that the CLI, the web
console, remote sessions and the desktop app all drive the same tools (ADR-0003).

Layers
------
``server``      MCP stdio transport (JSON-RPC framing, error codes)
``tools``       tool catalog + policy chain (validate → permission → safety → helper)
``validate``    argument bounds (coordinates, regions, text, key combos)
``permissions`` macOS TCC probes with typed ``permission_denied`` errors
``safety``      protected-app and denied-shortcut lists
``audit``       append-only ``audit.jsonl`` (0600)
``helper``      build/invoke the Swift ``nini-cu`` binary (CGEvent + screencapture)
"""

from __future__ import annotations

__version__ = "0.4.23"

__all__ = ["__version__"]
