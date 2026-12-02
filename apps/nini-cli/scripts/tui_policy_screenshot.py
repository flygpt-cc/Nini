"""Render one TUI frame with a folded §23 policy row (PR screenshot).

    uv run python apps/nini-cli/scripts/tui_policy_screenshot.py <zh|en> <out.svg>

Same harness as ``tui_screenshot.py``: a real app instance through Textual's
``run_test`` against the protocol double, then an SVG export with the CJK cell
widths corrected. The frame shows three auto-approved bash calls (one folded
line, ``×3``) plus three more tool kinds, so the fourth folds to ``… +N 类工具``.
"""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "scripts"))

lang, out = sys.argv[1], Path(sys.argv[2])
os.environ["NINI_LANG"] = lang

from test_tui_app import FakeClient, tui  # noqa: E402
from tui_screenshot import fix_widths  # noqa: E402

USER = {
    "id": "m_user",
    "session": "ses_1",
    "role": "user",
    "created_at": "2026-12-03T10:00:00Z",
    "parts": [
        {
            "id": "p_user",
            "message_id": "m_user",
            "type": "text",
            "text": "跑三段 bash",
        }
    ],
}
ASSISTANT = {
    "id": "m_reply",
    "session": "ses_1",
    "role": "assistant",
    "created_at": "2026-12-03T10:00:01Z",
    "parts": [],
}


def events(fake: FakeClient) -> None:
    fake.push(
        fake.make("message.created", {"message": USER}),
        fake.make("part.updated", {"message_id": "m_user", "part": USER["parts"][0]}),
        fake.make("message.created", {"message": ASSISTANT}),
    )
    for step in range(1, 4):
        part = f"p_tool_{step}"
        fake.push(
            fake.make(
                "tool.call",
                {
                    "message_id": "m_reply",
                    "part_id": part,
                    "tool": "bash",
                    "input": {"command": f"echo step-{step}"},
                },
            ),
            fake.make(
                "permission.resolved",
                {
                    "request_id": f"perm_{step}",
                    "decision": "allow",
                    "by": "policy",
                    "scope": "session",
                    "tool": "bash",
                },
            ),
            fake.make(
                "tool.result",
                {
                    "message_id": "m_reply",
                    "part_id": part,
                    "status": "done",
                    "output": f"step-{step}",
                },
            ),
        )
    for tool in ("write", "edit", "grep"):
        fake.push(
            fake.make(
                "permission.resolved",
                {
                    "request_id": f"perm_{tool}",
                    "decision": "allow",
                    "by": "policy",
                    "scope": "session",
                    "tool": tool,
                },
            )
        )
    fake.push(
        fake.make(
            "part.updated",
            {
                "message_id": "m_reply",
                "part": {
                    "id": "p_text",
                    "message_id": "m_reply",
                    "type": "text",
                    "text": "三段 bash 与三个文件工具都已按本会话授权完成。",
                },
            },
        ),
        fake.make(
            "message.completed",
            {"message_id": "m_reply", "usage": {"input_tokens": 120, "output_tokens": 48}},
        ),
    )


async def main() -> None:
    fake = FakeClient(messages=[])
    async with tui(fake, size=(118, 40)) as (app, pilot):
        events(fake)
        for _ in range(6):
            await asyncio.sleep(0.1)
            await pilot.pause()
        out.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
        print(f"wrote {out}")


asyncio.run(main())
