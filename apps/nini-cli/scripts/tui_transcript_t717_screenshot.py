"""T717: the two transcript fixes, rendered through the real ``NiniTUIApp``.

    uv run python apps/nini-cli/scripts/tui_transcript_t717_screenshot.py [zh|en]

Two stills (real Textual render → SVG, plus a PNG thumbnail when ``qlmanage``
can make one):

* ``t717-prose-error``   — 答到一半失败：正文还在，失败补一行（不是 error 块）；
* ``t717-steer-break``   — steer 不占行，但把工具段切成两个 ``run``。

Same protocol double + width fix-up as the other TUI screenshot scripts.
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
os.environ["NINI_LANG"] = lang
os.environ.setdefault("NINI_THEME", "dark")

OUT = REPO / "apps" / "nini-cli" / "screenshots" / "t717"
OUT.mkdir(parents=True, exist_ok=True)

from test_tui_app import FakeClient, settle, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402

PROSE = (
    "结论：把 `attempt` 计数从闭包里提出来，退避改成指数 + 抖动，"
    "三次都失败就把最后一次错误原样透传。下面是具体改法："
)
PROMPT_A = "把 upload.ts 的重试逻辑重构一下，先给结论。"
PROMPT_B = "跑一下测试，失败的那条顺手修掉。"
ANSWER_B = "测试与 lint 都跑完了：132 条通过，lint 0 问题。"


def save(app, name: str) -> None:
    try:
        app.file_complete.hide()
    except Exception:  # noqa: BLE001 — cosmetic
        pass
    try:
        app.prompt._cursor_visible = True
        app.prompt.refresh()
    except Exception:  # noqa: BLE001 — cosmetic
        pass
    svg = OUT / f"{name}.svg"
    svg.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    print(f"wrote {svg}")
    png = OUT / f"{name}.png"
    try:
        subprocess.run(
            ["qlmanage", "-t", "-s", "1600", "-o", str(png.parent), str(svg)],
            check=True,
            capture_output=True,
        )
        produced = png.parent / f"{svg.name}.png"
        if produced.exists() and produced != png:
            produced.replace(png)
        print(f"wrote {png}")
    except Exception as error:  # noqa: BLE001 — the SVG is the real artefact
        print(f"png conversion skipped: {error}")


def text_part(pid: str, mid: str, text: str) -> dict:
    return {"id": pid, "message_id": mid, "type": "text", "text": text}


def created(fake: FakeClient, mid: str, role: str, **extra) -> dict:
    message = {"id": mid, "session": "ses_1", "role": role, **extra}
    return fake.make("message.created", {"message": message})


def tool(fake: FakeClient, mid: str, pid: str, command: str, output: str) -> list[dict]:
    return [
        fake.make(
            "tool.call",
            {"message_id": mid, "part_id": pid, "tool": "bash", "input": {"command": command}},
        ),
        fake.make(
            "tool.result",
            {
                "message_id": mid,
                "part_id": pid,
                "status": "completed",
                "output": output,
                "duration_ms": 1200,
            },
        ),
    ]


async def main() -> None:
    # -- A. 有正文 + error：正文留着，失败补一行 ---------------------------
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 30)) as (app, pilot):
        app.submit_text(PROMPT_A)
        await settle(pilot, 0.4)
        app.prompt.load_text("")
        fake.push(
            fake.make(
                "turn.started", {"message_id": "m_answer", "started_at": "2026-12-12T10:00:00Z"}
            )
        )
        fake.push(
            created(fake, "m_user", "user"),
            fake.make(
                "part.updated",
                {
                    "message_id": "m_user",
                    "part": text_part("p_user", "m_user", PROMPT_A),
                },
            ),
            created(
                fake,
                "m_answer",
                "assistant",
                status="completed",
                data={
                    "error": "http_error",
                    "provider_id": "deepseek-mainland",
                    "model": "deepseek-flash",
                },
            ),
            fake.make(
                "part.updated",
                {"message_id": "m_answer", "part": text_part("p_answer", "m_answer", PROSE)},
            ),
        )
        fake.push(
            fake.make(
                "turn.finished",
                {
                    "message_id": "m_answer",
                    "reason": "error",
                    "error": "http_error",
                    "duration_ms": 8000,
                    "steps": 1,
                },
            )
        )
        await settle(pilot, 0.3)
        save(app, "t717-prose-error")

    # -- B. steer 不占行，但把工具段切成两个 run ---------------------------
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 30)) as (app, pilot):
        app.submit_text(PROMPT_B)
        await settle(pilot, 0.4)
        app.prompt.load_text("")
        fake.push(
            fake.make(
                "turn.started", {"message_id": "m_answer", "started_at": "2026-12-12T11:00:00Z"}
            )
        )
        fake.push(
            created(fake, "m_user", "user"),
            fake.make(
                "part.updated",
                {
                    "message_id": "m_user",
                    "part": text_part("p_user", "m_user", PROMPT_B),
                },
            ),
            created(fake, "m_tool1", "assistant", status="completed"),
        )
        fake.push(*tool(fake, "m_tool1", "t1", "pnpm test", "Tests  132 passed (132)"))
        # ADR-0007: the steer — a user row belonging to the *running* turn.
        fake.push(
            created(
                fake,
                "m_steer",
                "user",
                status="completed",
                data={"steer_of": "m_user", "steer_state": "consumed", "step": 1},
            ),
            fake.make(
                "part.updated",
                {
                    "message_id": "m_steer",
                    "part": text_part("p_steer", "m_steer", "顺便把 lint 也跑了，快一点。"),
                },
            ),
            created(fake, "m_tool2", "assistant", status="completed"),
        )
        fake.push(*tool(fake, "m_tool2", "t2", "pnpm lint", "✓ 0 problems"))
        fake.push(
            created(fake, "m_answer", "assistant", status="completed"),
            fake.make(
                "part.updated",
                {
                    "message_id": "m_answer",
                    "part": text_part("p_answer", "m_answer", ANSWER_B),
                },
            ),
        )
        fake.push(
            fake.make(
                "turn.finished",
                {
                    "message_id": "m_answer",
                    "reason": "completed",
                    "duration_ms": 40000,
                    "steps": 2,
                },
            )
        )
        await settle(pilot, 0.3)
        save(app, "t717-steer-break")


asyncio.run(main())
