"""``bash`` — run a shell command inside the workspace with timeout + truncation."""

from __future__ import annotations

import asyncio
import os
import signal
from typing import Any

from .base import (
    Tool,
    ToolContext,
    ToolError,
    ToolResult,
    relative,
    require_str,
    resolve_path,
    truncate,
)


def _kill_tree(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError):  # pragma: no cover - already gone
        try:
            proc.kill()
        except ProcessLookupError:
            pass


class BashTool(Tool):
    name = "bash"
    description = (
        "Run a shell command in the workspace (optional cwd, timeout_s; default 30s). "
        "Output: combined stdout/stderr; meta has exit_code/cwd. Fails timeout (killed, "
        "output so far kept) or exit_code on non-zero exit; read output before retrying."
    )
    # The tool already owns a deadline (`timeout_s`, handed to the process and
    # enforced by killing the process group); a second, coarser one on top would
    # silently cap a `timeout_s=600` the caller explicitly asked for.
    deadline_s = None
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "command": {"type": "string", "description": "Shell command to execute."},
            "cwd": {"type": "string", "description": "Working directory inside workspace."},
            "timeout_s": {"type": "number", "description": "Timeout in seconds (default 30)."},
        },
        "required": ["command"],
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        command = require_str(args, "command")
        cwd = await resolve_path(ctx, args.get("cwd") or ".", must_exist=True)
        if not cwd.is_dir():
            raise ToolError(
                f"cwd is not a directory: {relative(ctx.workspace, cwd)}", code="not_a_directory"
            )
        try:
            timeout = float(args.get("timeout_s") or ctx.bash_timeout)
        except (TypeError, ValueError):
            raise ToolError("timeout_s must be a number", code="bad_arguments") from None
        if timeout <= 0:
            raise ToolError("timeout_s must be positive", code="bad_arguments")

        env = dict(os.environ)
        env.update(ctx.env or {})
        env.setdefault("PAGER", "cat")
        env.setdefault("GIT_PAGER", "cat")
        env.setdefault("GIT_TERMINAL_PROMPT", "0")
        if ctx.scratch_dir is not None:
            # Temporary scripts default to the nini data dir (`<NINI_HOME>/tmp`):
            # create it private and point TMPDIR/TMP/TEMP there. An explicit
            # `ctx.env` value still wins; a TMPDIR inherited from the daemon's
            # own environment is replaced so scratch files land in the data dir.
            try:
                ctx.scratch_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                os.chmod(ctx.scratch_dir, 0o700)
            except OSError:
                pass
            else:
                explicit = ctx.env or {}
                for key in ("TMPDIR", "TMP", "TEMP"):
                    if key not in explicit:
                        env[key] = str(ctx.scratch_dir)

        proc = await asyncio.create_subprocess_shell(
            command,
            cwd=str(cwd),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            start_new_session=True,
            env=env,
        )
        assert proc.stdout is not None
        reader = asyncio.create_task(proc.stdout.read())
        timed_out = False
        try:
            try:
                exit_code = await asyncio.wait_for(proc.wait(), timeout=timeout)
            except TimeoutError:
                timed_out = True
                _kill_tree(proc)
                try:
                    exit_code = await asyncio.wait_for(proc.wait(), timeout=5)
                except TimeoutError:  # pragma: no cover - unkillable process
                    exit_code = -9
            try:
                raw = await asyncio.wait_for(reader, timeout=5)
            except TimeoutError:  # pragma: no cover - defensive
                reader.cancel()
                raw = b""
        except asyncio.CancelledError:
            # The turn was aborted: never leave a shell process running.
            _kill_tree(proc)
            reader.cancel()
            raise
        finally:
            if not reader.done():
                reader.cancel()

        output = raw.decode("utf-8", "replace")
        output, dropped = truncate(output, ctx.max_output)
        if dropped:
            output += f"\n... [truncated {dropped} bytes]"

        meta = {
            "exit_code": exit_code,
            "timed_out": timed_out,
            "cwd": relative(ctx.workspace, cwd),
            "command": command,
        }
        if timed_out:
            return ToolResult(
                ok=False,
                output=output,
                error=f"command timed out after {timeout:g}s",
                code="timeout",
                meta=meta,
            )
        if exit_code != 0:
            return ToolResult(
                ok=False,
                output=output,
                error=f"exit code {exit_code}",
                code="exit_code",
                meta=meta,
            )
        return ToolResult(ok=True, output=output, meta=meta)


__all__ = ["BashTool"]
