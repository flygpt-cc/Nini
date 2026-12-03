"""``nini mcp`` — connector management through the service's ``/api/mcp`` routes.

Config lives in the service (``~/.nini/mcp.json`` for the daemon), so every
command here is a thin client: read the document, merge one change, ``PUT`` it
back. That keeps ``nini mcp add`` and the desktop connector market editing the
same file with the same semantics.
"""

from __future__ import annotations

import asyncio
import re
import time
from typing import Annotated, Any

import httpx
import typer

from nini_cli import mcp_api, ui
from nini_cli.cli_util import config as load_cli_config
from nini_cli.cli_util import resolve_service
from nini_cli.config import Config

SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
FOLLOW_INTERVAL_S = 2.0

app = typer.Typer(
    help="Manage MCP connectors (via the running nini-service).",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)

STATE_COLOURS = {
    "running": "green",
    "starting": "yellow",
    "stopped": "dim",
    "disabled": "dim",
    "error": "red",
}


def _exit_for(exc: Exception, cfg: Config) -> typer.Exit:
    if isinstance(exc, mcp_api.McpError):
        ui.error(str(exc))
        return typer.Exit(exc.exit_code)
    ui.unreachable(cfg.service_url, exc)
    return typer.Exit(1)


def _call(cfg: Config, call: Any) -> Any:
    """Run one API call, mapping transport errors to a clean exit."""
    try:
        return call()
    except (mcp_api.McpError, httpx.HTTPError) as exc:
        raise _exit_for(exc, cfg) from exc


def _validate_server_name(name: str) -> None:
    if not SERVER_NAME_RE.match(name):
        ui.error(f"invalid server name {name!r}: letters, digits, '.', '_' and '-' only")
        raise typer.Exit(2)


def _load_doc(cfg: Config) -> mcp_api.ConfigDoc:
    """Read the service's raw document and decode the server map."""
    try:
        snapshot = mcp_api.get_config(cfg)
        return mcp_api.parse_config(snapshot.document())
    except (mcp_api.McpError, httpx.HTTPError) as exc:
        raise _exit_for(exc, cfg) from exc


def _save_doc(cfg: Config, doc: mcp_api.ConfigDoc) -> dict[str, Any]:
    try:
        saved = mcp_api.put_config(cfg, mcp_api.dump_raw(doc))
    except (mcp_api.McpError, httpx.HTTPError) as exc:
        raise _exit_for(exc, cfg) from exc
    warnings = saved.get("warnings")
    if isinstance(warnings, list):
        for warning in warnings[:3]:
            ui.warn(str(warning))
    return saved


def _state_cell(state: str) -> str:
    if ui.is_plain():
        return state
    colour = STATE_COLOURS.get(state, "dim")
    return f"[{colour}]{state}[/{colour}]"


def _state_from_payload(payload: dict[str, Any]) -> str | None:
    """Pull a state out of ``{state}`` / ``{server:{state}}`` / ``{ok}``."""
    for key in ("state", "status"):
        value = payload.get(key)
        if isinstance(value, str) and value:
            return value
    server = payload.get("server")
    if isinstance(server, dict):
        for key in ("state", "status"):
            value = server.get(key)
            if isinstance(value, str) and value:
                return value
    return None


# ----------------------------------------------------------------------- ls


@app.command("ls")
def ls() -> None:
    """List connectors: name, state, tool count and last error."""
    cfg = resolve_service(load_cli_config())
    servers = _call(cfg, lambda: mcp_api.list_servers(cfg))
    if not servers:
        ui.line("no MCP connectors configured — add one with `nini mcp add <name> --command ...`")
        return
    rows = [
        [
            server["name"],
            _state_cell(server["state"]),
            str(server["tools"]) if server["tools"] is not None else "-",
            server["error"] or "",
        ]
        for server in servers
    ]
    ui.table(["NAME", "STATE", "TOOLS", "ERROR"], rows)
    ui.line(f"{len(servers)} connector(s)", style="dim")


# ---------------------------------------------------------------------- add


@app.command("add")
def add(
    name: Annotated[str, typer.Argument(help="Connector name (letters, digits, . _ -).")],
    command: Annotated[str, typer.Option("--command", "-c", help="Executable to launch.")],
    args: Annotated[
        list[str],
        typer.Option("--args", "-a", help="One argument per flag; repeat as needed."),
    ] = [],  # noqa: B006 - typer needs a literal default
    env: Annotated[
        list[str],
        typer.Option("--env", "-e", help="Environment override K=V; repeat as needed."),
    ] = [],  # noqa: B006
    force: Annotated[
        bool, typer.Option("--force", help="Overwrite an existing connector.")
    ] = False,
) -> None:
    """Add a stdio connector: read config → merge → PUT."""
    cfg = resolve_service(load_cli_config())
    _validate_server_name(name)
    environment = _parse_env(env)
    if not command.strip():
        ui.error("--command cannot be empty")
        raise typer.Exit(2)

    doc = _load_doc(cfg)
    if name in doc.servers and not force:
        ui.error(f"connector {name} already exists — use `--force` or `nini mcp rm {name}`")
        raise typer.Exit(1)

    entry: dict[str, Any] = dict(doc.servers.get(name, {}))
    entry["command"] = command
    entry["args"] = list(args)
    entry.pop("env", None)
    if environment:
        entry["env"] = environment
    entry.setdefault("disabled", False)
    doc.servers[name] = entry

    _save_doc(cfg, doc)
    ui.ok(f"connector {name} saved")
    ui.line(f"  command: {command} {' '.join(args)}".rstrip(), style="dim")
    ui.line(f"  next: nini mcp start {name}", style="dim")


def _parse_env(values: list[str]) -> dict[str, str]:
    parsed: dict[str, str] = {}
    for raw in values:
        key, _, value = raw.partition("=")
        key = key.strip()
        if not key or "=" not in raw:
            ui.error(f"--env expects K=V, got {raw!r}")
            raise typer.Exit(2)
        parsed[key] = value
    return parsed


# --------------------------------------------------------------- rm / toggle


@app.command("rm")
def rm(
    name: Annotated[str, typer.Argument(help="Connector to remove.")],
) -> None:
    """Stop (best effort) and delete a connector from the config."""
    cfg = resolve_service(load_cli_config())
    _validate_server_name(name)
    doc = _load_doc(cfg)
    if name not in doc.servers:
        ui.error(f"connector {name} is not in the config")
        raise typer.Exit(1)

    try:
        mcp_api.server_action(cfg, name, "stop")
    except (mcp_api.McpError, httpx.HTTPError):
        pass  # not running, or an older service — deleting the config still works
    del doc.servers[name]
    _save_doc(cfg, doc)
    ui.ok(f"connector {name} removed")


@app.command("enable")
def enable(name: Annotated[str, typer.Argument(help="Connector to enable.")]) -> None:
    """Mark a connector enabled (``disabled: false``) in the config."""
    _set_disabled(name, disabled=False)


@app.command("disable")
def disable(name: Annotated[str, typer.Argument(help="Connector to disable.")]) -> None:
    """Mark a connector disabled (``disabled: true``) in the config."""
    _set_disabled(name, disabled=True)


def _set_disabled(name: str, *, disabled: bool) -> None:
    cfg = resolve_service(load_cli_config())
    _validate_server_name(name)
    doc = _load_doc(cfg)
    entry = doc.servers.get(name)
    if entry is None:
        ui.error(f"connector {name} is not in the config")
        raise typer.Exit(1)
    entry["disabled"] = disabled
    doc.servers[name] = entry
    _save_doc(cfg, doc)
    ui.ok(f"connector {name} {'disabled' if disabled else 'enabled'}")


# ------------------------------------------------------------------ lifecycle


def _lifecycle(name: str, action: str) -> None:
    cfg = resolve_service(load_cli_config())
    _validate_server_name(name)
    payload = _call(cfg, lambda: mcp_api.server_action(cfg, name, action))
    state = _state_from_payload(payload)
    message = payload.get("message") or payload.get("detail")
    suffix = f" — {message}" if isinstance(message, str) and message.strip() else ""
    ui.ok(f"{name}: {action} ok" + suffix)
    if state:
        ui.line(f"  state: {state}", style="dim")


@app.command("start")
def start(name: Annotated[str, typer.Argument(help="Connector to start.")]) -> None:
    """Start a connector's process."""
    _lifecycle(name, "start")


@app.command("stop")
def stop(name: Annotated[str, typer.Argument(help="Connector to stop.")]) -> None:
    """Stop a connector's process."""
    _lifecycle(name, "stop")


@app.command("restart")
def restart(name: Annotated[str, typer.Argument(help="Connector to restart.")]) -> None:
    """Restart a connector's process."""
    _lifecycle(name, "restart")


@app.command("reload")
def reload() -> None:
    """Re-read the config on the service and resync every connector."""
    cfg = resolve_service(load_cli_config())
    payload = _call(cfg, lambda: mcp_api.reload(cfg))
    items = payload.get("items")
    suffix = f" — {len(items)} connector(s)" if isinstance(items, list) else ""
    message = payload.get("message") or payload.get("detail")
    if isinstance(message, str) and message.strip():
        suffix = f" — {message}"
    ui.ok("mcp config reloaded" + suffix)


# ------------------------------------------------------------------- inspect


@app.command("tools")
def tools(
    name: Annotated[str, typer.Argument(help="Connector to inspect.")],
) -> None:
    """List the tools a connector exposes."""
    cfg = resolve_service(load_cli_config())
    _validate_server_name(name)
    entries = _call(cfg, lambda: mcp_api.server_tools(cfg, name))
    if not entries:
        ui.line(f"{name} exposes no tools (is it running?)")
        return
    rows = [[entry["name"], _ellipsis(entry["description"], 72)] for entry in entries]
    ui.table(["TOOL", "DESCRIPTION"], rows)
    ui.line(f"{len(entries)} tool(s) from {name}", style="dim")


@app.command("logs")
def logs(
    name: Annotated[str, typer.Argument(help="Connector whose log to read.")],
    limit: Annotated[
        int, typer.Option("--limit", "-n", min=1, max=500, help="Lines to request (max 500).")
    ] = 200,
    follow: Annotated[
        bool, typer.Option("--follow", "-f", help="Keep polling for new lines.")
    ] = False,
) -> None:
    """Print a connector's stderr/stdout log; ``-f`` follows it."""
    cfg = resolve_service(load_cli_config())
    _validate_server_name(name)
    if not follow:
        text = _call(cfg, lambda: mcp_api.server_logs(cfg, name, limit))
        if not text.strip():
            ui.line(f"{name} has no log output yet")
            return
        ui.write(text if text.endswith("\n") else text + "\n")
        return
    try:
        asyncio.run(_follow(cfg, name, limit))
    except KeyboardInterrupt:
        raise typer.Exit(0) from None
    except (mcp_api.McpError, httpx.HTTPError) as exc:
        raise _exit_for(exc, cfg) from exc


async def _follow(cfg: Config, name: str, limit: int) -> None:
    seen = 0
    while True:
        text = await mcp_api.fetch_logs_async(cfg, name, limit)
        lines = text.splitlines()
        if len(lines) < seen:  # the window rolled over; reprint what we have
            seen = 0
        for line in lines[seen:]:
            ui.write(line + "\n")
        seen = len(lines)
        await asyncio.sleep(FOLLOW_INTERVAL_S)


@app.command("test")
def test(
    name: Annotated[str, typer.Argument(help="Connector to smoke-test.")],
) -> None:
    """Start → list tools → stop, and report how long the round trip took."""
    cfg = resolve_service(load_cli_config())
    _validate_server_name(name)
    try:
        entries, elapsed = asyncio.run(_round_trip(cfg, name))
    except (mcp_api.McpError, httpx.HTTPError) as exc:
        raise _exit_for(exc, cfg) from exc
    if entries:
        ui.table(
            ["TOOL", "DESCRIPTION"],
            [[entry["name"], _ellipsis(entry["description"], 72)] for entry in entries],
        )
    ui.ok(f"{name}: {len(entries)} tool(s) in {elapsed:.2f}s (start → tools → stop)")


async def _round_trip(cfg: Config, name: str) -> tuple[list[dict[str, Any]], float]:
    started = time.monotonic()
    started_ok = False
    try:
        await mcp_api.server_action_async(cfg, name, "start")
        started_ok = True
        entries = await mcp_api.server_tools_async(cfg, name)
    finally:
        if started_ok:
            try:
                await mcp_api.server_action_async(cfg, name, "stop")
            except (mcp_api.McpError, httpx.HTTPError):
                pass
    return entries, time.monotonic() - started


def _ellipsis(value: str, width: int) -> str:
    value = " ".join(value.split())
    return value if len(value) <= width else value[: width - 1] + "…"


__all__ = ["app"]
