"""``nini agent`` — add, list, remove and check ACP agents (``[[runtime.agents]]``).

This module is deliberately thin: every read and write of ``config.toml`` lives
in :mod:`nini_adapter.agents_config`, which the desktop API calls too. Here we
only parse flags, render tables/JSON, probe the local daemon and map failures to
the documented exit codes (``0`` ok, ``1`` runtime failure, ``2`` usage).

``add`` does not restart anything by default; it prints ``nini restart``. Pass
``--restart`` to call the existing restart path after the write.
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
from pathlib import Path
from typing import Annotated, Any

import httpx
import typer
from nini_adapter.agents_config import (
    OPENCODE_HTTP_BINARY,
    OPENCODE_INSTALL_URL,
    AgentConfigError,
    AgentPreset,
    add_agent,
    opencode_preset,
    read_agents,
    remove_agent,
    resolve_bridge,
    resolve_config_path,
    workbuddy_preset,
)

from nini_cli import ui
from nini_cli.config import ConfigError, load_config, nini_home
from nini_cli.i18n import t

app = typer.Typer(
    help="Add, list, remove and check ACP agents ([[runtime.agents]]).",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)

PRESETS = ("workbuddy", "opencode")
USAGE_CODES = frozenset({"usage", "invalid_id", "unknown_preset"})


class AgentError(Exception):
    """A CLI failure with a stable code and an exit code."""

    def __init__(self, code: str, message: str, *, exit_code: int = 1) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.exit_code = exit_code


def _from_shared(exc: AgentConfigError) -> AgentError:
    return AgentError(
        exc.code,
        exc.message,
        exit_code=2 if exc.code in USAGE_CODES else 1,
    )


def _emit_json(payload: dict[str, Any]) -> None:
    ui.write(json.dumps(payload, indent=2, ensure_ascii=False) + "\n")


def _fail(exc: AgentError, *, json_out: bool) -> None:
    if json_out:
        _emit_json({"ok": False, "error": exc.code, "message": exc.message})
    else:
        ui.error(f"{exc.code}: {exc.message}")
    raise typer.Exit(exc.exit_code)


def _path(config: str | None) -> Path:
    return resolve_config_path(nini_home(), config)


def _rows(config: str | None) -> tuple[Path, list[dict[str, Any]]]:
    path = _path(config)
    try:
        return path, read_agents(path)
    except AgentConfigError as exc:
        raise _from_shared(exc) from exc


# ------------------------------------------------------------------- commands


@app.command("list")
def list_agents(
    config: Annotated[
        str | None, typer.Option("--config", help="config.toml 路径（默认按 daemon 的解析顺序）。")
    ] = None,
    json_out: Annotated[bool, typer.Option("--json", help="以 JSON 输出。")] = False,
) -> None:
    """列出已配置的 ``[[runtime.agents]]``。"""
    try:
        path, agents = _rows(config)
    except AgentError as exc:
        _fail(exc, json_out=json_out)
    if json_out:
        _emit_json({"config": str(path), "agents": agents})
        return
    if not agents:
        ui.line(f"（没有配置 agent；文件：{path}）", style="dim")
        ui.hint("nini agent add workbuddy|opencode")
        return
    rows = []
    for row in agents:
        name = row.get("name") or "-"
        if row.get("core"):
            name = f"{name}（主引擎）"
        rows.append([row["id"], name, " ".join(row.get("command") or []) or "-"])
    ui.table(["id", "name", "command"], rows)
    ui.line(f"file: {path}", style="dim")
    if not any(row.get("core") for row in agents):
        ui.warn('未配置 core 引擎（[[runtime.agents]] 里没有 transport = "core" 的 nini）')


@app.command("add")
def add(
    preset: Annotated[
        str | None,
        typer.Argument(help="预设：workbuddy | opencode（或改用 --id/--command）。"),
    ] = None,
    agent_id: Annotated[
        str | None, typer.Option("--id", help="agent id（自定义配置时必填）。")
    ] = None,
    name: Annotated[str | None, typer.Option("--name", help="显示名称（默认同 id）。")] = None,
    command: Annotated[
        str | None, typer.Option("--command", help="ACP agent 命令行，例如 `my-agent --acp`。")
    ] = None,
    acp_auth: Annotated[
        str | None, typer.Option("--acp-auth", help="initialize 后自动调用的 auth method id。")
    ] = None,
    cwd: Annotated[
        str | None, typer.Option("--cwd", help="agent 的工作目录（默认当前目录）。")
    ] = None,
    model: Annotated[str | None, typer.Option("--model", help="传给 agent 的模型 id。")] = None,
    auto_approve: Annotated[
        bool,
        typer.Option(
            "--auto-approve",
            help="仅 opencode 预设：透传 --auto-approve 给 nini-opencode-http（默认关闭）。",
        ),
    ] = False,
    force: Annotated[bool, typer.Option("--force", help="同 id 已存在时替换该块。")] = False,
    restart: Annotated[bool, typer.Option("--restart", help="写完后重启 daemon。")] = False,
    config: Annotated[
        str | None, typer.Option("--config", help="config.toml 路径（默认按 daemon 的解析顺序）。")
    ] = None,
    json_out: Annotated[bool, typer.Option("--json", help="以 JSON 输出。")] = False,
) -> None:
    """新增一个 agent（预设或完全自定义）。"""
    try:
        agent = _build_preset(preset, agent_id, name, command, acp_auth, cwd, model, auto_approve)
        path = _path(config)
        add_agent(path, agent, force=force)
    except AgentError as exc:
        _fail(exc, json_out=json_out)
    except AgentConfigError as exc:
        _fail(_from_shared(exc), json_out=json_out)

    restarted = _restart(json_out=json_out) if restart else False
    if json_out:
        _emit_json(
            {
                "ok": True,
                "action": "replace" if force else "add",
                "id": agent.id,
                "path": str(path),
                "restarted": restarted,
                "agent": agent.as_dict(),
            }
        )
        return

    ui.ok(
        t(
            "cli.agent.added",
            action="替换" if force else "添加",
            id=agent.id,
            path=path,
        )
    )
    if preset == "workbuddy":
        wrapper = nini_home() / "bin" / "workbuddy-cli.sh"
        ui.hint(t("cli.agent.workbuddyLogin", wrapper=wrapper))
    if not restarted:
        ui.hint(t("cli.agent.nextRestart"))


def _build_preset(
    preset: str | None,
    agent_id: str | None,
    name: str | None,
    command: str | None,
    acp_auth: str | None,
    cwd: str | None,
    model: str | None,
    auto_approve: bool = False,
) -> AgentPreset:
    workdir = str(Path(cwd).expanduser().resolve()) if cwd else str(Path.cwd())
    if preset is not None:
        if preset not in PRESETS:
            raise AgentError(
                "unknown_preset",
                f"未知预设 {preset!r}（可选：{', '.join(PRESETS)}）",
                exit_code=2,
            )
        if auto_approve and preset != "opencode":
            # T1241: only the opencode HTTP adapter defines `--auto-approve`; a
            # silent no-op (or a flag another adapter rejects) is worse than a
            # usage error, mirroring the service's 422.
            raise AgentError(
                "usage",
                "--auto-approve 仅支持 opencode 预设（nini-opencode-http）。",
                exit_code=2,
            )
        if preset == "workbuddy":
            return workbuddy_preset(nini_home(), cwd=workdir, login_method=acp_auth or "internal")
        return opencode_preset(cwd=workdir, model=model, auto_approve=auto_approve)
    if not agent_id or not command:
        raise AgentError(
            "usage",
            "需要预设（workbuddy|opencode），或同时给 --id 与 --command。",
            exit_code=2,
        )
    if auto_approve:
        raise AgentError(
            "usage",
            "--auto-approve 仅支持 opencode 预设（自定义 command 请自行写入 flag）。",
            exit_code=2,
        )
    bridge = resolve_bridge()
    parts = [bridge, "--acp-command", command]
    if acp_auth:
        parts.extend(["--acp-auth", acp_auth])
    if model:
        parts.extend(["--model", model])
    return AgentPreset(id=agent_id, name=name or agent_id, command=parts, cwd=workdir)


def _restart(*, json_out: bool) -> bool:
    from nini_cli.commands.restart import RestartError, restart_service

    try:
        result = restart_service()
    except RestartError as exc:
        if json_out:
            _emit_json({"ok": False, "error": exc.code, "message": str(exc)})
        else:
            ui.error(str(exc))
        raise typer.Exit(exc.exit_code) from exc
    if not json_out:
        ui.ok(t("cli.agent.restarted", url=result.url if result else "?"))
    return True


@app.command("remove")
def remove(
    agent_id: Annotated[str, typer.Argument(help="要删除的 agent id。")],
    config: Annotated[
        str | None, typer.Option("--config", help="config.toml 路径（默认按 daemon 的解析顺序）。")
    ] = None,
    json_out: Annotated[bool, typer.Option("--json", help="以 JSON 输出。")] = False,
) -> None:
    """删除一个 ``[[runtime.agents]]`` 块（其余内容逐字节保留）。"""
    path = _path(config)
    try:
        removed = remove_agent(path, agent_id)
    except AgentConfigError as exc:
        _fail(_from_shared(exc), json_out=json_out)
    if not removed:
        _fail(
            AgentError("agent_not_found", f"agent {agent_id!r} 不存在（{path}）"),
            json_out=json_out,
        )
    if json_out:
        _emit_json({"ok": True, "action": "remove", "id": agent_id, "path": str(path)})
        return
    ui.ok(f"已删除 agent {agent_id}（{path}）")
    ui.hint(t("cli.agent.nextRestart"))


# ---------------------------------------------------------------------- doctor


def _executable(token: str) -> bool:
    expanded = Path(token).expanduser()
    if "/" in token or token.startswith("~"):
        return expanded.is_file() and os.access(expanded, os.X_OK)
    return shutil.which(token) is not None


def _command_shape(command: list[str]) -> str:
    """``acp`` / ``opencode_http`` / ``other`` — doctor validates by shape.

    ACP is anything carrying ``--acp-command`` (WorkBuddy, custom ACP agents).
    The HTTP adapter is ``nini-opencode-http`` itself, or — for a renamed copy —
    any command that takes ``--workspace`` and no ``--acp-command``.
    """
    if "--acp-command" in command:
        return "acp"
    if not command:
        return "other"
    if Path(command[0]).name == OPENCODE_HTTP_BINARY:
        return "opencode_http"
    if "--workspace" in command:
        return "opencode_http"
    return "other"


def _flag_value(command: list[str], flag: str) -> str | None:
    try:
        index = command.index(flag)
    except ValueError:
        return None
    return command[index + 1] if index + 1 < len(command) else ""


def _opencode_service() -> str:
    """``available`` / ``missing`` — the ``opencode serve --service`` singleton.

    The adapter only discovers it at startup, so a stopped service is a warning
    here, never a failure: the config is still correct and the adapter will
    connect as soon as the TUI (or `opencode serve --service`) is up.
    """
    from nini_acp_bridge.live import discover

    return "available" if discover() is not None else "missing"


def _check_opencode_http(command: list[str], problems: list[str], notes: list[str]) -> None:
    """Validations for the default OpenCode path (`nini-opencode-http`)."""
    head = command[0]
    if not _executable(head):
        problems.append(f"找不到 {OPENCODE_HTTP_BINARY}（{head}）；重装 nini-cli")
    if shutil.which("opencode") is None:
        problems.append(
            "找不到 opencode 可执行文件（HTTP adapter 需要它启动 serve --service）；"
            f"先安装：{OPENCODE_INSTALL_URL}"
        )
    if _opencode_service() == "available":
        notes.append("opencode 服务：可发现")
    else:
        notes.append(
            "⚠ opencode 服务未运行：打开 opencode TUI 或 `opencode serve --service` "
            "后再试（现在建会话会失败）"
        )
    model = _flag_value(command, "--model")
    if model is not None and (not model or "/" not in model):
        notes.append(f"⚠ --model {model or '(空)'} 不是 provider/id 形态，模型不会被设置")


def _acp_executable(command: list[str]) -> str | None:
    """The first token after ``--acp-command``, or ``None`` when unusable."""
    try:
        index = command.index("--acp-command")
    except ValueError:
        return None
    if index + 1 >= len(command):
        return None
    try:
        parts = shlex.split(command[index + 1])
    except ValueError:
        return ""
    return parts[0] if parts else ""


def _read_token() -> str | None:
    value = os.environ.get("NINI_TOKEN")
    if value:
        return value.strip() or None
    home = nini_home()
    candidates = [home / "token"]
    try:
        active = (home / "active").read_text(encoding="utf-8").strip()
    except OSError:
        active = ""
    if active:
        candidates.insert(0, home / "workspaces" / active / "token")
    for path in candidates:
        try:
            token = path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if token:
            return token
    return None


def _probe_daemon() -> tuple[str, set[str]]:
    """``(state, ids)``; state is ``ok`` / ``down`` / ``unsupported`` / ``error``."""
    try:
        cfg = load_config()
    except ConfigError:
        return "error", set()
    headers = {}
    token = _read_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        response = httpx.get(
            f"{cfg.service_url.rstrip('/')}/api/agents",
            headers=headers,
            timeout=1.5,
            trust_env=False,
        )
    except (httpx.HTTPError, OSError, ValueError):
        return "down", set()
    if response.status_code == 404:
        return "unsupported", set()
    if response.status_code != 200:
        return "error", set()
    try:
        payload = response.json()
    except ValueError:
        return "error", set()
    items = payload.get("items") if isinstance(payload, dict) else None
    if not isinstance(items, list):
        return "error", set()
    return "ok", {str(row.get("id")) for row in items if isinstance(row, dict) and row.get("id")}


def _doctor_agent(agent: dict[str, Any], state: str, daemon_ids: set[str]) -> tuple[bool, str]:
    problems: list[str] = []
    notes: list[str] = []
    command = agent.get("command") or []
    shape = _command_shape(command)
    if not command:
        # A core profile is the daemon's built-in engine: it has no process and
        # therefore no command. Flagging it would fail every stock config.
        if not agent.get("core"):
            problems.append("command 为空或不是数组")
    elif shape == "opencode_http":
        _check_opencode_http(command, problems, notes)
    else:
        head = command[0]
        if not _executable(head):
            problems.append(f"command[0] {head} 不可执行")
        acp = _acp_executable(command)
        if acp is None:
            problems.append("缺少 --acp-command")
        elif acp == "":
            problems.append("--acp-command 为空或无法解析")
        elif not _executable(acp):
            problems.append(f"--acp-command 第一段 {acp} 不可执行")

    if state == "ok":
        if agent["id"] not in daemon_ids:
            problems.append("daemon 未列出该 agent（未重启或启动失败）")
            daemon_cell = "daemon: missing"
        else:
            daemon_cell = "daemon: ok"
    elif state == "down":
        daemon_cell = "daemon: down（未校验）"
    elif state == "unsupported":
        daemon_cell = "daemon: single-agent（无目录）"
    else:
        daemon_cell = "daemon: error（未校验）"
    return (not problems, "；".join([*problems, *notes, daemon_cell]))


@app.command("doctor")
def doctor(
    agent_id: Annotated[str | None, typer.Argument(help="只检查某个 agent。")] = None,
    config: Annotated[
        str | None, typer.Option("--config", help="config.toml 路径（默认按 daemon 的解析顺序）。")
    ] = None,
    json_out: Annotated[bool, typer.Option("--json", help="以 JSON 输出。")] = False,
) -> None:
    """检查命令可执行、配置可解析、daemon 是否认到。"""
    try:
        path, agents = _rows(config)
    except AgentError as exc:
        _fail(exc, json_out=json_out)
    if agent_id is not None:
        agents = [row for row in agents if row["id"] == agent_id]
        if not agents:
            _fail(
                AgentError("agent_not_found", f"agent {agent_id!r} 不存在（{path}）"),
                json_out=json_out,
            )
    state, daemon_ids = _probe_daemon()
    results = [(row, *_doctor_agent(row, state, daemon_ids)) for row in agents]
    failed = [row for row, ok, _ in results if not ok]
    if json_out:
        _emit_json(
            {
                "ok": not failed,
                "config": str(path),
                "daemon": state,
                "agents": [
                    {"id": row["id"], "ok": ok, "detail": detail} for row, ok, detail in results
                ],
            }
        )
        raise typer.Exit(1 if failed else 0)
    rows = [["✓" if ok else "✗", row["id"], detail] for row, ok, detail in results]
    ui.table(["", "agent", "detail"], rows)
    ui.line(f"file: {path}", style="dim")
    if failed:
        ui.error(f"{len(failed)} 个 agent 检查未通过")
        raise typer.Exit(1)
    ui.line(f"{len(results)} 个 agent 全部通过", style="green")


__all__ = ["AgentError", "add", "app", "doctor", "list_agents", "remove"]
