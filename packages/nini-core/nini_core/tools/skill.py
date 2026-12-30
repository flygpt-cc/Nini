"""``skill`` — load one skill's full body on demand (ADR-0004, T1287).

The always-on skill index (name / description / triggers / source / permission)
lives in the system prompt; the body is *not* injected until the model asks for
it here. This is the single execution path for skill bodies::

    skill(name="release-notes")
      allow → load body (≤4096 bytes, capped with a resume note) → ToolResult ok
      ask   → PermissionManager approval (unattended cannot bypass) → load/deny
      deny  → ToolResult{ok: false, code: "skill_denied"} (no body)

Loading a local skill also adds its own directory to ``ctx.readable_roots`` and
(when the trusted-root exemption is active) to ``ctx.trusted_roots`` for the rest
of this turn: the body names ``scripts/…`` and a ``read offset=…`` hint outside
the workspace, and following those instructions must work. The trust dies with
the turn's ToolContext.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from ..errors import SkillNotFound
from ..skills import MAX_SKILL_BYTES, SKILL_FILE, skill_readable_root
from ..tokens import tokens_est_hi
from .base import Tool, ToolContext, ToolResult, require_str

log = logging.getLogger("nini_core.tools.skill")

SKILL_DENIED_CODE = "skill_denied"
SKILL_UNAVAILABLE_CODE = "skill_unavailable"

#: Compact schema (≤400 characters when serialized) — one argument only.
SKILL_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "name": {"type": "string", "description": "Skill name from the skill index."},
    },
    "required": ["name"],
}


class SkillTool(Tool):
    name = "skill"
    description = (
        "Load a skill's full instructions by name from the Skills index in the system "
        "prompt. Output: skill body plus base dir. Fails skill_not_found, "
        "skill_unavailable, or skill_denied when permission refuses."
    )
    schema: dict[str, Any] = SKILL_SCHEMA

    async def _publish(self, ctx: ToolContext, kind: str, payload: dict[str, Any]) -> None:
        publisher = ctx.publish_event
        if publisher is None:
            return
        try:
            await publisher(kind, payload)
        except Exception:  # noqa: BLE001 - observability must not fail the tool
            log.debug("could not publish %s", kind, exc_info=True)

    def approval_label(self, args: dict[str, Any] | None = None) -> str | None:
        name = str((args or {}).get("name") or "").strip()
        return f"load skill: {name}" if name else None

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        name = require_str(args, "name").strip()
        skills = ctx.skills
        if skills is None:
            return ToolResult(
                ok=False,
                error="skills are not available in this session",
                code=SKILL_UNAVAILABLE_CODE,
            )
        skill = skills.find(name)
        if skill is None:
            await self._publish(
                ctx,
                "skill.denied",
                {"name": name, "reason": "skill_not_found", "source": None, "permission": None},
            )
            return ToolResult(
                ok=False,
                error=f"unknown skill: {name}",
                code="skill_not_found",
            )

        permission = skill.permission
        if permission == "deny":
            await self._publish(
                ctx,
                "skill.denied",
                {
                    "name": name,
                    "source": skill.source,
                    "permission": permission,
                    "reason": "policy",
                },
            )
            return ToolResult(
                ok=False,
                error=f"skill {name!r} is denied (permission: deny)",
                code=SKILL_DENIED_CODE,
            )

        if permission == "ask":
            requester = ctx.request_skill_permission
            if requester is None:
                await self._publish(
                    ctx,
                    "skill.denied",
                    {
                        "name": name,
                        "source": skill.source,
                        "permission": permission,
                        "reason": "no_approval_channel",
                    },
                )
                return ToolResult(
                    ok=False,
                    error=f"skill {name!r} requires approval and no approval channel is available",
                    code=SKILL_DENIED_CODE,
                )
            outcome = await requester(name, skill)
            if not getattr(outcome, "allowed", False):
                reason = str(getattr(outcome, "reason", None) or "permission_denied")
                await self._publish(
                    ctx,
                    "skill.denied",
                    {
                        "name": name,
                        "source": skill.source,
                        "permission": permission,
                        "reason": reason,
                    },
                )
                return ToolResult(
                    ok=False,
                    error=f"skill {name!r} was not approved ({reason})",
                    code=SKILL_DENIED_CODE,
                )

        try:
            body, loaded = await skills.load_body(name, max_bytes=MAX_SKILL_BYTES)
        except SkillNotFound as exc:
            await self._publish(
                ctx,
                "skill.denied",
                {
                    "name": name,
                    "source": skill.source,
                    "permission": permission,
                    "reason": "skill_not_found",
                },
            )
            return ToolResult(ok=False, error=str(exc), code="skill_not_found")

        root: Path | None = skill_readable_root(loaded)
        if root is not None:
            if root not in ctx.readable_roots:
                # Read exemption for the rest of this turn's ToolContext; the
                # next turn builds a fresh context, so it dies with the turn.
                ctx.readable_roots = (*ctx.readable_roots, root)
            if (
                ctx.trusted_roots_auto
                and loaded.source != "remote"
                and root not in ctx.trusted_roots
            ):
                # A local skill's real directory is trusted (read/write/exec)
                # for the rest of this turn, same lifecycle as readable_roots.
                ctx.trusted_roots = (*ctx.trusted_roots, root)
        recorder = getattr(skills, "record_use", None)
        if callable(recorder):
            recorder(name)

        encoded_bytes = len(body.encode("utf-8"))
        payload = {
            "name": name,
            "source": loaded.source,
            "permission": permission,
            "bytes": encoded_bytes,
            "tokens_est": round(tokens_est_hi(body), 3),
            "truncated": "已截断" in body,
        }
        await self._publish(ctx, "skill.body.loaded", payload)
        path = Path(loaded.path)
        if path.name == SKILL_FILE:
            attrs = f' name="{name}" source="{loaded.source}" dir="{path.parent}"'
        else:
            attrs = f' name="{name}" source="{loaded.source}"'
        output = f"<skill{attrs}>\n{body}\n</skill>"
        return ToolResult(ok=True, output=output, meta=dict(payload))


__all__ = ["SKILL_DENIED_CODE", "SKILL_SCHEMA", "SKILL_UNAVAILABLE_CODE", "SkillTool"]
