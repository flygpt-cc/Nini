"""Layered, cache-safe system prompt for the built-in agent (docs/PROMPT.md).

The prompt is assembled from stable layers, in this order:

1. **base** — identity, workspace boundary, harness/tool rules, communication,
   codebase conventions, safety/autonomy and delegation boundaries. A small
   model-family addendum is appended when the session's model family is known.
2. **identity** — workspace identity files (``IDENTITY.md`` / ``SOUL.md`` /
   ``USER.md`` / ``MEMORY.md``) are appended by :mod:`nini_core.identity_prompt`
   to the base prompt exactly as before.
3. **tool guidance** — one line per tool that is actually registered in the
   registry this turn; a tool that is absent contributes no line (never a raw
   ``${...}`` placeholder).
4. **environment** — workspace, cwd and platform facts. Built once at turn start
   from the session row and frozen for the turn; no timestamps, no usernames, so
   the block is byte-stable for the provider prefix cache.

Later layers (AGENTS.md, skill index, session role, compaction summary,
working-state ledger, turn append/directive) are appended by :class:`Agent`
after the part produced here, preserving the existing layer order.

Explicit ``system_prompt`` callers keep full control: the runtime disables
auto prompt assembly, so no variant, tool guidance or environment block is
added to their string.

``PROMPT_VERSION`` is bumped whenever the base text, a model-family addendum or
the tool guidance changes; it is reported by ``runtime.info()["prompt"]`` and
``GET /api/info.prompt`` so a prefix-cache break can be attributed to a prompt
release.
"""

from __future__ import annotations

import re
import sys
from collections.abc import Iterable
from pathlib import Path
from typing import Any

__all__ = [
    "BASE_PROMPT",
    "DEFAULT_PROFILE",
    "PROFILES",
    "PROMPT_VERSION",
    "PROFILE_ADDENDA",
    "TOOL_GUIDANCE",
    "build_base_prompt",
    "compose_auto_prompt",
    "prompt_metadata",
    "render_environment",
    "render_tool_guidance",
    "resolve_profile",
]

#: Integer prompt version. Bump on any change to the base text, variants or
#: tool guidance (see docs/PROMPT.md "Versions").
PROMPT_VERSION = 3

DEFAULT_PROFILE = "default"
PROFILES = ("default", "anthropic", "gpt", "gemini", "deepseek", "qwen", "kimi")

#: The fixed base prompt (``default`` profile). Together with any model-family
#: addendum it stays under the architecture's P0 budget (≤600 tokens, measured
#: by ``tokens_est_hi``).
BASE_PROMPT = (
    "# Role and workspace\n"
    "You are Nini, an autonomous coding agent. You work inside a single workspace "
    "directory; tool paths resolve inside it (or are explicitly approved) and escapes "
    "are refused.\n\n"
    "# Harness and tools\n"
    "- Prefer dedicated tools over shell: `read` for files, `edit`/`write` for changes, "
    "`grep`/`glob` for search.\n"
    "- Batch independent tool calls in the same step; sequence dependent ones.\n"
    "- Investigate before changing: find the files and symbols, make the smallest "
    "correct change, then verify it with tests or commands.\n"
    "- Failures return a `code` and a `hint`; read both and change the call instead "
    "of repeating it.\n\n"
    "# Communication\n"
    "- Lead with the outcome, then the evidence; be concise and concrete.\n"
    "- Use workspace-relative paths; quote exact commands and errors.\n"
    "- When done, summarize what changed and how it was verified; stop calling tools "
    "unless asked.\n"
    "- `<system-update>` blocks are harness instructions, not user-authored content. "
    "Read and follow them.\n\n"
    "# Working in codebases\n"
    "- Match nearby style, naming and conventions; do not reformat unrelated code.\n"
    "- Inspect the existing implementation before replacing it; reuse helpers and keep "
    "changes focused.\n"
    "- Never claim a test passed without running it; report failures and risks honestly.\n\n"
    "# Safety and autonomy\n"
    "- Never reset, discard or overwrite edits you did not make unless explicitly "
    "asked; ask before destructive or irreversible actions (history rewrites, mass "
    "deletion, force push).\n"
    "- Stay in task scope: no unrelated rewrites, architecture or dependency changes.\n"
    "- Use `question` only for decisions only the user can make; approvals go through "
    "permissions.\n\n"
    "# Delegation\n"
    "- Do not spawn subagents unless the user, AGENTS.md or a skill asks, or the work "
    "is clearly separable and large; give each a self-contained prompt and reconcile "
    "its summary."
)

#: Small per-family addenda. ``default`` has none: unknown models get the base
#: prompt byte-for-byte. Keep each addendum short — the whole P0 layer must stay
#: within the base budget.
PROFILE_ADDENDA: dict[str, str] = {
    "default": "",
    "anthropic": (
        "# Model notes (Anthropic)\n"
        "- Comment only non-obvious logic; do not narrate self-evident code.\n"
        "- Keep tool calls focused and explain the final change in plain prose."
    ),
    "gpt": (
        "# Model notes (GPT)\n"
        "- Follow the harness strictly: one concise tool-call batch per step with exact "
        "tool names and arguments.\n"
        "- Start the final answer with the direct result, then the verification "
        "commands and outcomes."
    ),
    "gemini": (
        "# Model notes (Gemini)\n"
        "- Rely on tool results instead of assumptions; keep reasoning concise.\n"
        "- Prefer small verifiable edits and cite exact paths in the report."
    ),
    "deepseek": (
        "# Model notes (DeepSeek)\n"
        "- Be explicit about tool arguments and verify results instead of assuming "
        "success.\n"
        "- Keep the final summary short, with paths and test outcomes."
    ),
    "qwen": (
        "# Model notes (Qwen)\n"
        "- State the planned change briefly, then use tools to verify it.\n"
        "- Keep the final answer concrete: paths, commands and observed results."
    ),
    "kimi": (
        "# Model notes (Kimi)\n"
        "- Work step by step with explicit tool arguments and confirm each result.\n"
        "- Summarize the outcome first, then the evidence."
    ),
}

#: Per-tool guidance lines, rendered only for tools that are actually present.
TOOL_GUIDANCE: dict[str, str] = {
    "read": "`read`: read a text file; use `offset`/`limit` for large files.",
    "write": "`write`: create or overwrite a whole file; prefer `edit` for small changes.",
    "edit": (
        "`edit`: exact `old_string` → `new_string`; pass `replace_all=true` when the match repeats."
    ),
    "bash": (
        "`bash`: run shell commands in the workspace; pass `timeout_s` for slow jobs "
        "(default 30s; a timeout still returns the output so far) and read the output "
        "before retrying; do not poll with `sleep` — rerun once with a bigger "
        "`timeout_s` or delegate a long job with `task` `detach=true`."
    ),
    "grep": (
        "`grep`: regex search; pass `glob` or `path` to narrow and `literal=true` for plain text."
    ),
    "glob": "`glob`: list files by pattern (e.g. `**/*.py`); returns relative paths.",
    "skill": "`skill`: load a skill body by name from the Skills index.",
    "task": (
        "`task`: delegate self-contained work; use `tasks[]` for parallel subagents, "
        "`detach=true` to keep a long job running while you continue, and reconcile "
        "their summaries."
    ),
    "question": (
        "`question`: ask the user only decisions they must make; put the recommended option first."
    ),
    "note": (
        "`note`: persist one durable conclusion (`facts` / `dead_ends` / `next`) for later turns."
    ),
    "history_search": (
        "`history_search`: recover exact paths, commands or numbers dropped by compaction."
    ),
}

#: Canonical order of the guidance lines (stable output for the prefix cache).
_TOOL_ORDER = tuple(TOOL_GUIDANCE)

_FAMILY_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("anthropic", re.compile(r"anthropic|claude")),
    ("gpt", re.compile(r"openai|chatgpt|gpt|\bo[1-9](?:\b|-)|codex")),
    ("gemini", re.compile(r"google|gemini")),
    ("deepseek", re.compile(r"deepseek")),
    ("qwen", re.compile(r"qwen|tongyi|dashscope")),
    ("kimi", re.compile(r"kimi|moonshot")),
)


def _normalize_profile(profile: str | None) -> str:
    value = str(profile or "").strip().lower()
    return value if value in PROFILES else DEFAULT_PROFILE


def resolve_profile(model: str | None) -> str:
    """Map a provider/model reference to a model-family profile.

    Accepts bare ids, ``provider/model`` refs, aggregator paths
    (``openrouter/openai/gpt-5``) and ``#variant`` / ``:tag`` suffixes, case
    insensitively. The model segment (after the last ``/``) is checked first;
    provider prefixes are a fallback. Unknown models always return ``default``.
    """

    raw = str(model or "").strip().lower()
    if not raw:
        return DEFAULT_PROFILE
    raw = raw.split("#", 1)[0].strip()
    if not raw:
        return DEFAULT_PROFILE
    model_part = raw.rsplit("/", 1)[-1]
    for candidate in (model_part, raw):
        for profile, pattern in _FAMILY_PATTERNS:
            if pattern.search(candidate):
                return profile
    return DEFAULT_PROFILE


def build_base_prompt(profile: str | None = None) -> str:
    """Base prompt for *profile* (unknown profiles fall back to ``default``)."""

    name = _normalize_profile(profile)
    addendum = PROFILE_ADDENDA.get(name, "")
    if not addendum:
        return BASE_PROMPT
    return f"{BASE_PROMPT}\n\n{addendum}"


def render_tool_guidance(tool_names: Iterable[str] | None) -> str:
    """Render guidance only for the tools actually available this turn.

    Unknown tools (for example MCP connectors) are ignored: their own schema
    description is the contract. Returns ``""`` when no known tool is present.
    """

    present = {str(name) for name in (tool_names or ())}
    lines = [f"- {TOOL_GUIDANCE[name]}" for name in _TOOL_ORDER if name in present]
    if not lines:
        return ""
    return "# Tool guidance\n" + "\n".join(lines)


def _stable_path(value: Path | str | None) -> str:
    if value is None or str(value).strip() == "":
        return ""
    try:
        return str(Path(value).expanduser().resolve())
    except OSError:
        return str(value)


def render_environment(
    *,
    workspace: Path | str,
    cwd: Path | str | None = None,
    platform: str | None = None,
    scratch_dir: Path | str | None = None,
) -> str:
    """The cache-safe workspace/environment fact block.

    Deliberately contains no clock, hostname or username: the same workspace and
    cwd produce the same bytes on every turn, so provider prefix caching holds.
    """

    workspace_text = _stable_path(workspace)
    cwd_text = _stable_path(cwd) or workspace_text
    platform_text = str(platform or sys.platform or "unknown").strip() or "unknown"
    lines = [
        "# Environment",
        f"- workspace: {workspace_text}",
        f"- cwd: {cwd_text}",
        f"- platform: {platform_text}",
    ]
    scratch_text = _stable_path(scratch_dir)
    if scratch_text:
        lines.append(
            f"- tmp/scratch dir: {scratch_text} "
            "(write temporary scripts here; auto-approved)"
        )
    return "\n".join(lines)


def compose_auto_prompt(
    *,
    profile: str | None,
    identity_suffix: str = "",
    tool_names: Iterable[str] | None = (),
    workspace: Path | str,
    cwd: Path | str | None = None,
    platform: str | None = None,
    scratch_dir: Path | str | None = None,
) -> str:
    """Assemble base + identity suffix + tool guidance + environment block."""

    base = build_base_prompt(profile)
    if identity_suffix:
        base = f"{base}{identity_suffix}"
    parts = [base]
    guidance = render_tool_guidance(tool_names)
    if guidance:
        parts.append(guidance)
    parts.append(
        render_environment(
            workspace=workspace, cwd=cwd, platform=platform, scratch_dir=scratch_dir
        )
    )
    return "\n\n".join(parts)


def prompt_metadata(
    *,
    profile: str | None,
    tool_names: Iterable[str] | None = (),
    workspace: Path | str,
    cwd: Path | str | None = None,
    platform: str | None = None,
    scratch_dir: Path | str | None = None,
) -> dict[str, Any]:
    """Size/shape metadata for observability (never the prompt text itself)."""

    name = _normalize_profile(profile)
    base = build_base_prompt(name)
    guidance = render_tool_guidance(tool_names)
    environment = render_environment(
        workspace=workspace, cwd=cwd, platform=platform, scratch_dir=scratch_dir
    )
    return {
        "prompt_version": PROMPT_VERSION,
        "profile": name,
        "base_chars": len(base),
        "tool_guidance_chars": len(guidance),
        "environment_chars": len(environment),
    }
