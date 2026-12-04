"""Render the §34 checkpoint stills (marker + exhausted status) to SVG/PNG.

Two stills, both driven through the real ``NiniTUIApp`` + pilot with a protocol
double (same width fix-up as the other TUI screenshot scripts):

* ``checkpoint-marker``   — a long turn with `↳ 已自动继续 ×2` under the answer;
* ``checkpoint-exhausted`` — the turn paused at the cap, status line offering
  ``enter 继续``.

    uv run python apps/nini-cli/scripts/tui_checkpoint_screenshot.py [zh|en]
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

OUT = REPO / "apps" / "nini-cli" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)

from test_tui_app import FakeClient, settle, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402

ANSWER = (
    "按检查点继续执行：前 32 步已经把 `src/upload.ts` 的重试逻辑改完，"
    "接下来跑 lint 与单元测试。"
)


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


def story(fake: FakeClient) -> list[dict]:
    """One user message + one long assistant turn with two tool steps."""

    def text_part(pid: str, mid: str, text: str) -> dict:
        return {"id": pid, "message_id": mid, "type": "text", "text": text}

    events = [
        fake.make(
            "message.created",
            {"message": {"id": "m_user", "session": "ses_1", "role": "user"}},
        ),
        fake.make(
            "part.updated",
            {
                "message_id": "m_user",
                "part": text_part("p_user", "m_user", "给 upload() 加重试，然后跑测试"),
            },
        ),
        fake.make(
            "message.created",
            {"message": {"id": "m_answer", "session": "ses_1", "role": "assistant"}},
        ),
        fake.make(
            "part.updated",
            {"message_id": "m_answer", "part": text_part("p_answer", "m_answer", ANSWER)},
        ),
    ]
    for index in (1, 2):
        events.append(
            fake.make(
                "tool.call",
                {
                    "message_id": "m_answer",
                    "part_id": f"t{index}",
                    "tool": "bash",
                    "input": {
                        "command": (
                            "uv run pytest -q" if index == 2 else "pnpm -C apps/web lint"
                        )
                    },
                },
            )
        )
        if index == 1:
            events.append(
                fake.make(
                    "tool.result",
                    {
                        "message_id": "m_answer",
                        "part_id": f"t{index}",
                        "status": "completed",
                        "output": "ok",
                        "duration_ms": 900,
                    },
                )
            )
    return events


def checkpoint_event(fake: FakeClient, attempt: int) -> dict:
    return fake.make(
        "turn.checkpoint",
        {
            "message_id": "m_answer",
            "step": 32 * attempt,
            "attempt": attempt,
            "max_auto_continues": 3,
            "auto": True,
            "tokens_used": 82000 * attempt,
            "elapsed_ms": 540000,
        },
    )


async def main() -> None:
    # -- marker: the turn auto-continued twice and is still going -----------
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text("给 upload() 加重试，然后跑测试")
        await settle(pilot, 0.4)
        app.prompt.load_text("")
        fake.push(
            fake.make(
                "turn.started", {"message_id": "m_answer", "started_at": "2026-12-04T10:00:00Z"}
            )
        )
        fake.push(*story(fake))
        fake.push(checkpoint_event(fake, 1), checkpoint_event(fake, 2))
        await settle(pilot, 0.3)
        save(app, "checkpoint-marker")

    # -- exhausted: paused at the cap, Enter offers 继续 --------------------
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text("给 upload() 加重试，然后跑测试")
        await settle(pilot, 0.4)
        app.prompt.load_text("")
        fake.push(
            fake.make(
                "turn.started", {"message_id": "m_answer", "started_at": "2026-12-04T10:00:00Z"}
            )
        )
        fake.push(*story(fake))
        fake.push(*(checkpoint_event(fake, attempt) for attempt in (1, 2, 3)))
        # Close the last tool before the turn ends, else the still shows a
        # running card under a finished turn.
        fake.push(
            fake.make(
                "tool.result",
                {
                    "message_id": "m_answer",
                    "part_id": "t2",
                    "status": "completed",
                    "output": "5 passed",
                    "duration_ms": 2100,
                },
            )
        )
        fake.push(
            fake.make(
                "turn.finished",
                {
                    "message_id": "m_answer",
                    "reason": "checkpoint_exhausted",
                    "duration_ms": 1620000,
                    "steps": 96,
                    "checkpoints": 3,
                },
            )
        )
        await settle(pilot, 0.3)
        app.prompt.focus()
        await pilot.pause()
        save(app, "checkpoint-exhausted")


asyncio.run(main())
