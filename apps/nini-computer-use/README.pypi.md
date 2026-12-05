# nini-computer-use

The Nini computer-use MCP server (macOS): screenshot, window enumeration,
mouse/keyboard injection and permission probes, exposed over MCP stdio so the
CLI, web console, remote sessions and the desktop app all drive the same tools.

```bash
pip install nini-computer-use
nini-computer-use          # speak MCP over stdio (what ~/.nini/mcp.json starts)
nini-computer-use --info   # helper / permissions / tools as one JSON object
nini-computer-use --doctor # same probe, human-readable; exit 1 if a permission is missing
```

- macOS only: it is installed automatically on macOS by `pipx install nini`
  (`nini-computer-use; sys_platform == 'darwin'`).
- The wheel ships `native/main.swift`; on first use the Python side compiles it
  once into `~/.nini/computer-use/bin/nini-cu` (AppKit + CGEvent + screencapture).
  Grant Screen Recording and Accessibility when macOS asks.
- Every tool call passes validate → permission → safety → helper, then writes an
  append-only `~/.nini/computer-use/audit.jsonl` (0600).

Docs: <https://github.com/xusai2014/Nini> · License: MIT
