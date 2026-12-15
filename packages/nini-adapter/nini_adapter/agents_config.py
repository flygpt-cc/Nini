"""Read and write ``[[runtime.agents]]`` profiles — the one shared writer.

The CLI (``nini agent add``) and the desktop API both describe the same thing:
one agent reached through an adapter process, stored in the ``config.toml`` the
daemon reads. OpenCode's default adapter is ``nini-opencode-http`` (opencode's
own HTTP/SSE API, sharing the TUI's session store); the ACP bridge
(``nini-acp-bridge``) stays the preset adapter for WorkBuddy and custom ACP
agents. Keeping the writer here means both callers get the same
backup/atomic-write/comment-preserving semantics — a desktop button must never
be able to produce a config the CLI would refuse to touch.

The file is edited as **text** and validated with :mod:`tomllib`; it is never
re-serialised, so comments and ordering are preserved. Every write is atomic
(``tmp`` + :func:`os.replace`) and leaves ``config.toml.bak-<ts>`` behind.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import sys
import tempfile
import tomllib
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

BRIDGE_BINARY = "nini-acp-bridge"
"""Console script for ACP agents (WorkBuddy, custom ACP presets)."""

OPENCODE_HTTP_BINARY = "nini-opencode-http"
"""Console script for OpenCode's default path: its own HTTP/SSE API."""

OPENCODE_INSTALL_URL = "https://opencode.ai/docs"
WORKBUDDY_INSTALL_URL = "https://www.workbuddy.cn"
DEFAULT_WORKBUDDY_APP = "/Applications/WorkBuddy.app"
WORKBUDDY_PRODUCT_RELATIVE = "Contents/Resources/app.asar.unpacked/cli/product.json"

AGENT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
CORE_AGENT_ID = "nini"
"""The built-in runtime's reserved id; it stays the default on a fresh config."""
_AGENT_HEADER = re.compile(r"^\s*\[\[\s*runtime\s*\.\s*agents\s*\]\]\s*(?:#.*)?$")
_AGENT_SUBHEADER = re.compile(r"^\s*\[\[?\s*runtime\s*\.\s*agents\s*\.")
_ANY_HEADER = re.compile(r"^\s*\[")
_RUNTIME_HEADER = re.compile(r"^\s*\[\s*runtime\s*\]\s*(?:#.*)?$")
_TEMPLATE = Path(__file__).resolve().parent / "templates" / "workbuddy_cli.sh"


class AgentConfigError(Exception):
    """A write/read failure with a stable code (``agent_exists`` …)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True, slots=True)
class AgentPreset:
    """One complete ``[[runtime.agents]]`` block, ready to write."""

    id: str
    name: str
    command: list[str]
    cwd: str | None = None
    handshake_timeout: float = 60.0
    request_timeout: float = 180.0

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "command": list(self.command),
            "cwd": self.cwd,
            "handshake_timeout": self.handshake_timeout,
            "request_timeout": self.request_timeout,
        }


# --------------------------------------------------------------------- paths


def resolve_config_path(nini_home: Path, override: str | None = None) -> Path:
    """``--config`` > active workspace's ``config.toml`` > ``$NINI_HOME/config.toml``."""
    if override:
        return Path(override).expanduser()
    home = Path(nini_home).expanduser()
    try:
        active = (home / "active").read_text(encoding="utf-8").strip()
    except OSError:
        active = ""
    if active:
        workspace = home / "workspaces" / active / "config.toml"
        if workspace.is_file():
            return workspace
    return home / "config.toml"


# ---------------------------------------------------------------------- read


def read_agents(config_path: Path) -> list[dict[str, Any]]:
    """Configured ``[[runtime.agents]]`` as normalised dicts (``[]`` if absent).

    The core profile is always first: it is the primary engine, and a picker
    must never present an ACP side-car above it.
    """
    data = _parse(_read_text(Path(config_path)), Path(config_path))
    runtime = data.get("runtime")
    entries = runtime.get("agents") if isinstance(runtime, dict) else None
    if not isinstance(entries, list):
        return []
    rows: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        agent_id = entry.get("id")
        if not isinstance(agent_id, str) or not agent_id:
            continue
        raw_command = entry.get("command")
        command = (
            [str(part) for part in raw_command]
            if isinstance(raw_command, list) and not isinstance(raw_command, str)
            else []
        )
        name = entry.get("name")
        cwd = entry.get("cwd")
        rows.append(
            {
                "id": agent_id,
                "name": name if isinstance(name, str) and name else None,
                "command": command,
                "cwd": cwd if isinstance(cwd, str) else None,
                "handshake_timeout": _number_or_none(entry.get("handshake_timeout")),
                "request_timeout": _number_or_none(entry.get("request_timeout")),
                "core": entry.get("transport") == "core",
            }
        )
    rows.sort(key=lambda row: not row["core"])
    return rows


def _number_or_none(value: object) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    return None


def _read_text(path: Path) -> str:
    try:
        return path.read_bytes().decode("utf-8")
    except FileNotFoundError:
        return ""
    except UnicodeDecodeError as exc:
        raise AgentConfigError("invalid_config", f"{path} 不是 UTF-8：{exc}") from exc
    except OSError as exc:
        raise AgentConfigError("config_read_failed", f"{path}: {exc}") from exc


def _parse(text: str, path: Path) -> dict[str, Any]:
    try:
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise AgentConfigError("invalid_config", f"{path} 不是合法 TOML：{exc}") from exc


# --------------------------------------------------------------------- write


def add_agent(config_path: Path, preset: AgentPreset, *, force: bool = False) -> None:
    """Append (or with *force*, replace) one ACP ``[[runtime.agents]]`` block.

    The core profile is the product's primary engine: a fresh config gets it
    automatically with ``default = "nini"``, and an existing ``default`` is
    never moved just because an ACP agent was added. The only exception is a
    config that has no core *and* a ``default`` naming an id that does not
    exist — leaving that alone would make the file unusable.
    """
    path = Path(config_path)
    if preset.id == CORE_AGENT_ID:
        raise AgentConfigError(
            "core_agent_reserved",
            f"id {CORE_AGENT_ID!r} 是 core 主引擎的保留 id；core 不能通过 add 添加。",
        )
    if not AGENT_ID_RE.match(preset.id):
        raise AgentConfigError(
            "invalid_id",
            f"agent id {preset.id!r} 不合法（只允许字母、数字、'.'、'_'、'-'）",
        )
    text = _read_text(path)
    data = _parse(text, path)
    lines = text.splitlines(keepends=True)
    blocks = _blocks(lines)
    fresh = not _runtime_present(lines)
    exists = any(block.id == preset.id for block in blocks) or any(
        row["id"] == preset.id for row in read_agents(path)
    )
    if exists and not force:
        raise AgentConfigError(
            "agent_exists",
            f"agent {preset.id!r} 已存在（{path}）；用 --force 替换该块。",
        )
    candidate = _compose(text, preset, lines=lines, blocks=blocks, fresh=fresh)
    if not fresh and _needs_default_fallback(data):
        candidate = _rewrite_default(candidate, preset.id)
    _parse(candidate, path)  # never replace a good file with a broken one
    _write(path, candidate)


def remove_agent(config_path: Path, agent_id: str) -> bool:
    """Remove one block; ``False`` when the id is not configured."""
    path = Path(config_path)
    text = _read_text(path)
    data = _parse(text, path)
    lines = text.splitlines(keepends=True)
    target = next((block for block in _blocks(lines) if block.id == agent_id), None)
    if target is None:
        configured = any(
            entry.get("id") == agent_id
            for entry in (data.get("runtime", {}).get("agents") or [])
            if isinstance(entry, dict)
        )
        if configured:
            raise AgentConfigError(
                "agent_not_removable",
                f"agent {agent_id!r} 不是标准的 [[runtime.agents]] 块，未改动文件。",
            )
        return False
    _write(path, "".join(lines[: target.start] + lines[target.end :]))
    return True


@dataclass(frozen=True, slots=True)
class _Block:
    id: str
    start: int
    end: int


def _blocks(lines: list[str]) -> list[_Block]:
    """Locate ``[[runtime.agents]]`` blocks; blank-line separators stay outside."""
    starts: list[int] = []
    blocks: list[_Block] = []

    def close(index: int) -> None:
        blocks.append(_Block(_block_id(lines, starts[-1], index), starts[-1], index))

    in_block = False
    for index, raw in enumerate(lines):
        line = raw.rstrip("\r\n")
        if _AGENT_HEADER.match(line):
            if in_block:
                close(index)
            starts.append(index)
            in_block = True
            continue
        if not in_block:
            continue
        if _ANY_HEADER.match(line):
            if not _AGENT_SUBHEADER.match(line):
                close(index)
                in_block = False
            continue
        if not line.strip() and _block_trailer(lines, index + 1):
            close(index)
            in_block = False
    if in_block:
        close(len(lines))
    return blocks


def _block_trailer(lines: list[str], start: int) -> bool:
    """True when the first non-blank line at/after *start* is not a key line."""
    for raw in lines[start:]:
        line = raw.rstrip("\r\n")
        if not line.strip():
            continue
        return line.lstrip().startswith(("[", "#"))
    return True


def _block_id(lines: list[str], start: int, end: int) -> str:
    text = "".join(lines[start:end])
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        data = {}
    entries = data.get("runtime", {}).get("agents") if isinstance(data, dict) else None
    if isinstance(entries, list) and entries and isinstance(entries[0], dict):
        value = entries[0].get("id")
        if isinstance(value, str) and value:
            return value
    for raw in lines[start:end]:
        match = re.match(r'^\s*id\s*=\s*"([^"]*)"', raw)
        if match:
            return match.group(1)
    return ""


def _runtime_present(lines: list[str]) -> bool:
    return any(_RUNTIME_HEADER.match(raw.rstrip("\r\n")) for raw in lines)


def _newline(text: str) -> str:
    return "\r\n" if "\r\n" in text else "\n"


def _toml_str(value: str) -> str:
    # JSON string escaping is a valid subset of TOML basic-string escaping.
    return json.dumps(value, ensure_ascii=False)


def _render_block(preset: AgentPreset) -> list[str]:
    lines = ["[[runtime.agents]]", f"id = {_toml_str(preset.id)}"]
    if preset.name:
        lines.append(f"name = {_toml_str(preset.name)}")
    command = "[" + ", ".join(_toml_str(part) for part in preset.command) + "]"
    lines.append(f"command = {command}")
    if preset.cwd:
        lines.append(f"cwd = {_toml_str(preset.cwd)}")
    if preset.handshake_timeout is not None:
        lines.append(f"handshake_timeout = {preset.handshake_timeout:g}")
    if preset.request_timeout is not None:
        lines.append(f"request_timeout = {preset.request_timeout:g}")
    return lines


def _render_runtime(default: str) -> list[str]:
    return ["[runtime]", 'kind = "adapter"', f"default = {_toml_str(default)}"]


def _render_core() -> list[str]:
    return [
        "[[runtime.agents]]",
        f"id = {_toml_str(CORE_AGENT_ID)}",
        'name = "Nini"',
        'transport = "core"',
    ]


def _needs_default_fallback(data: dict[str, Any]) -> bool:
    """True when ``default`` names nothing and there is no core to fall back on."""
    runtime = data.get("runtime")
    if not isinstance(runtime, dict):
        return False
    entries = runtime.get("agents")
    entries = (
        [entry for entry in entries if isinstance(entry, dict)] if isinstance(entries, list) else []
    )
    if any(entry.get("transport") == "core" for entry in entries):
        return False
    default = runtime.get("default")
    if not isinstance(default, str) or not default.strip():
        return False
    configured = {entry.get("id") for entry in entries if isinstance(entry.get("id"), str)}
    return default not in configured


def _rewrite_default(text: str, value: str) -> str:
    """Rewrite only the ``default`` line inside the ``[runtime]`` table."""
    lines = text.splitlines(keepends=True)
    nl = _newline(text)
    in_runtime = False
    header_index: int | None = None
    for index, raw in enumerate(lines):
        line = raw.rstrip("\r\n")
        if _RUNTIME_HEADER.match(line):
            in_runtime = True
            header_index = index
            continue
        if in_runtime and _ANY_HEADER.match(line):
            break
        if in_runtime and re.match(r"^\s*default\s*=", line):
            indent = raw[: len(raw) - len(raw.lstrip())]
            ending = raw[len(line) :] or nl
            lines[index] = f"{indent}default = {_toml_str(value)}{ending}"
            return "".join(lines)
    if header_index is not None:
        if not lines[header_index].endswith(("\n", "\r")):
            lines[header_index] += nl
        lines.insert(header_index + 1, f"default = {_toml_str(value)}{nl}")
    return "".join(lines)


def _compose(
    text: str,
    preset: AgentPreset,
    *,
    lines: list[str],
    blocks: list[_Block],
    fresh: bool,
) -> str:
    nl = _newline(text)
    block = _render_block(preset)
    target = next((item for item in blocks if item.id == preset.id), None)
    if target is not None:
        replacement = [line + nl for line in block]
        if not fresh:
            return "".join(lines[: target.start] + replacement + lines[target.end :])
        # No `[runtime]` yet: drop the old block and re-append it after the
        # core profile so the fresh-config shape stays "runtime, core, agent".
        text = "".join(lines[: target.start] + lines[target.end :])
        lines = text.splitlines(keepends=True)

    parts: list[str] = []
    if text:
        if not text.endswith(("\n", "\r")):
            parts.append(nl)
        if not text.endswith(nl + nl):
            parts.append(nl)
    if fresh:
        # A fresh config starts with the built-in engine (ADR-0006): adding an
        # ACP agent must never make the side-car the product's default.
        parts.extend(line + nl for line in _render_runtime(CORE_AGENT_ID))
        parts.append(nl)
        parts.extend(line + nl for line in _render_core())
        parts.append(nl)
    elif not _runtime_present(lines):
        parts.extend(line + nl for line in _render_runtime(preset.id))
        parts.append(nl)
    parts.extend(line + nl for line in block)
    return text + "".join(parts)


def _write(path: Path, text: str) -> None:
    if path.exists() and not os.access(path, os.W_OK):
        raise AgentConfigError("config_read_only", f"{path} 是只读文件，未改动")
    _parse(text, path)
    _backup(path)
    _atomic_write(path, text)


def _backup(path: Path) -> Path | None:
    if not path.exists():
        return None
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = path.with_name(f"{path.name}.bak-{stamp}")
    try:
        backup.write_bytes(path.read_bytes())
    except OSError as exc:
        raise AgentConfigError("backup_failed", f"无法备份 {path}：{exc}") from exc
    return backup


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        mode = os.stat(path).st_mode & 0o777
    except OSError:
        mode = 0o600
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(text.encode("utf-8"))
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    except OSError as exc:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise AgentConfigError("write_failed", f"无法写入 {path}：{exc}") from exc


# ------------------------------------------------------------------- presets


def resolve_bridge(explicit: str | None = None) -> str:
    """``nini-acp-bridge`` from PATH, then next to the running interpreter."""
    return _resolve_script(
        explicit,
        BRIDGE_BINARY,
        f"找不到 {BRIDGE_BINARY}；请重新安装 nini-cli（它随 CLI 一起发布）。",
    )


def resolve_opencode_http(explicit: str | None = None) -> str:
    """``nini-opencode-http`` from PATH, then next to the running interpreter."""
    return _resolve_script(
        explicit,
        OPENCODE_HTTP_BINARY,
        f"找不到 {OPENCODE_HTTP_BINARY}；请重新安装 nini-cli（它随 CLI 一起发布）。",
    )


def _resolve_script(explicit: str | None, binary: str, message: str) -> str:
    if explicit:
        return explicit
    found = shutil.which(binary)
    if found:
        return found
    sibling = Path(sys.executable).parent / binary
    if sibling.is_file() and os.access(sibling, os.X_OK):
        return str(sibling)
    raise AgentConfigError("missing_binary", message)


def _bridge_or_none(bridge: str | None) -> str | None:
    try:
        return resolve_bridge(bridge)
    except AgentConfigError:
        return None


def _opencode_http_or_none(binary: str | None = None) -> str | None:
    try:
        return resolve_opencode_http(binary)
    except AgentConfigError:
        return None


def _workbuddy_product_json() -> Path:
    app_dir = Path(os.environ.get("WORKBUDDY_APP") or DEFAULT_WORKBUDDY_APP).expanduser()
    override = os.environ.get("WORKBUDDY_PRODUCT_JSON")
    return Path(override).expanduser() if override else app_dir / WORKBUDDY_PRODUCT_RELATIVE


def _install_wrapper(home: Path, product: Path) -> Path:
    """Copy the identity wrapper to ``$NINI_HOME/bin`` (never ``cli/bin``)."""
    template = _TEMPLATE
    if not template.is_file():
        raise AgentConfigError("wrapper_template_missing", f"找不到 wrapper 模板：{template}")
    try:
        content = template.read_text(encoding="utf-8")
    except OSError as exc:
        raise AgentConfigError("wrapper_read_failed", f"无法读取 {template}：{exc}") from exc
    needle = 'PRODUCT_JSON="${WORKBUDDY_PRODUCT_JSON:-${CLI_DIR}/product.json}"'
    replacement = f'PRODUCT_JSON="${{WORKBUDDY_PRODUCT_JSON:-{product}}}"'
    if needle not in content:
        raise AgentConfigError(
            "wrapper_template_invalid",
            f"{template}: 模板里没有 PRODUCT_JSON 默认值那一行",
        )
    target = Path(home).expanduser() / "bin" / "workbuddy-cli.sh"
    try:
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        target.write_text(content.replace(needle, replacement, 1), encoding="utf-8")
        os.chmod(target, 0o755)
    except OSError as exc:
        raise AgentConfigError("wrapper_write_failed", f"无法写入 {target}：{exc}") from exc
    return target


def workbuddy_preset(
    nini_home: Path,
    *,
    bridge: str | None = None,
    cwd: str | None = None,
    login_method: str = "internal",
) -> AgentPreset:
    """WorkBuddy's identity wrapper + bridge, with a 30-minute login budget."""
    product = _workbuddy_product_json()
    if not product.is_file():
        raise AgentConfigError(
            "workbuddy_not_found",
            f"找不到 WorkBuddy 的 product.json：{product}\n"
            f"请先安装 WorkBuddy.app（{WORKBUDDY_INSTALL_URL}），"
            "或用 WORKBUDDY_APP=<WorkBuddy.app 路径> 指定。",
        )
    resolved_bridge = resolve_bridge(bridge)
    wrapper = _install_wrapper(Path(nini_home), product)
    return AgentPreset(
        id="workbuddy",
        name="WorkBuddy",
        command=[
            resolved_bridge,
            "--acp-command",
            f"{shlex.quote(str(wrapper))} --acp",
            "--acp-auth",
            login_method,
            "--acp-auth-timeout",
            "1800",
        ],
        cwd=cwd or str(Path.cwd()),
    )


def opencode_preset(
    *,
    binary: str | None = None,
    cwd: str | None = None,
    model: str | None = None,
    auto_approve: bool = False,
) -> AgentPreset:
    """OpenCode over its own HTTP/SSE API (``nini-opencode-http``).

    This adapter drives the singleton ``opencode serve --service`` that the TUI
    and desktop app already use, so Nini and opencode share one session store and
    one event feed. The ``opencode`` binary is still required on PATH: it is what
    starts that service. ``model`` (``provider/id``) becomes the adapter's default
    model for sessions created without one.

    ``auto_approve`` (T1241, default off — keep T1210's ask-by-default) appends
    ``--auto-approve`` so ``nini-opencode-http`` answers opencode's permission
    asks itself; the service preset route (``POST /api/agents``) and
    ``nini agent add opencode --auto-approve`` both land here.
    """
    if shutil.which("opencode") is None:
        raise AgentConfigError(
            "missing_binary",
            f"找不到 opencode 可执行文件；先安装：{OPENCODE_INSTALL_URL}",
        )
    resolved = resolve_opencode_http(binary)
    workdir = cwd or str(Path.cwd())
    command = [resolved, "--workspace", workdir]
    if model:
        command.extend(["--model", model])
    if auto_approve:
        command.append("--auto-approve")
    return AgentPreset(
        id="opencode",
        name="OpenCode",
        command=command,
        cwd=workdir,
    )


def list_presets(
    nini_home: Path, bridge: str | None = None, cwd: str | None = None
) -> list[dict[str, Any]]:
    """Preset cards for a picker: id / name / available / detail / how_to_fix."""
    del cwd  # the same cards are shown for any future directory
    resolved_bridge = _bridge_or_none(bridge)
    bridge_detail = (
        f"通过 {resolved_bridge}"
        if resolved_bridge
        else f"未找到 {BRIDGE_BINARY}（nini-cli 未安装完整）"
    )
    bridge_fix = None if resolved_bridge else "重新安装 nini-cli"

    product = _workbuddy_product_json()
    if product.is_file():
        workbuddy_detail = f"product.json: {product} · {bridge_detail}"
        workbuddy_fix = bridge_fix
        workbuddy_available = resolved_bridge is not None
    else:
        workbuddy_detail = f"未找到 {product}"
        workbuddy_fix = f"安装 WorkBuddy.app：{WORKBUDDY_INSTALL_URL}"
        workbuddy_available = False
        if resolved_bridge is None:
            workbuddy_detail += f"；{bridge_detail}"

    opencode_bin = shutil.which("opencode")
    resolved_http = _opencode_http_or_none()
    http_detail = (
        f"通过 {resolved_http}（HTTP/SSE，与 opencode TUI 共享会话）"
        if resolved_http
        else f"未找到 {OPENCODE_HTTP_BINARY}（nini-cli 未安装完整）"
    )
    if opencode_bin:
        opencode_detail = f"{opencode_bin} · {http_detail}"
        opencode_fix = None if resolved_http else "重新安装 nini-cli"
        opencode_available = resolved_http is not None
    else:
        opencode_detail = f"未找到 opencode 可执行文件；{http_detail}"
        opencode_fix = f"安装 opencode：{OPENCODE_INSTALL_URL}"
        opencode_available = False

    return [
        {
            "id": "workbuddy",
            "name": "WorkBuddy",
            "available": workbuddy_available,
            "detail": workbuddy_detail,
            "how_to_fix": workbuddy_fix,
        },
        {
            "id": "opencode",
            "name": "OpenCode",
            "available": opencode_available,
            "detail": opencode_detail,
            "how_to_fix": opencode_fix,
        },
    ]


__all__ = [
    "AGENT_ID_RE",
    "BRIDGE_BINARY",
    "OPENCODE_HTTP_BINARY",
    "AgentConfigError",
    "AgentPreset",
    "add_agent",
    "list_presets",
    "opencode_preset",
    "read_agents",
    "remove_agent",
    "resolve_bridge",
    "resolve_config_path",
    "resolve_opencode_http",
    "workbuddy_preset",
]
