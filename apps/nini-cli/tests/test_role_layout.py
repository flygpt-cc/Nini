"""Your message and Nini's must be told apart at a glance.

The user's report (2026-12-07): *"桌面用户发的消息和 Nini 的消息区分不出都在左
侧 … 以及 TUI"*.  Both roles used to render as the same left-aligned paragraph
whose only difference was a one-word role label, so scrolling past a turn
showed two identical blocks of prose.

The rule this file pins — the same semantics as the web/mobile surfaces:

* a **user** message is a *quote block*: ``❯ `` in brand ink (exactly two
  cells) opens the first row, every wrapped continuation is indented by the
  same two cells, and no ``you`` label is printed (the prefix is the identity);
* an **assistant** message is plain prose at column 0, no prefix, ``nini``
  label kept;
* only the prose is quoted — tool cards and file attachments in a user turn
  keep their own gutter, and the quote marker never becomes a second paragraph.
"""

from __future__ import annotations

from nini_cli.tui.models import MessageData, PartData
from nini_cli.tui.palette import BRAND, nini_theme
from nini_cli.tui.render import USER_PREFIX, USER_WIDTH, render_message
from rich.cells import cell_len
from rich.color import Color
from rich.console import Console


def console(width: int = 40) -> Console:
    return Console(width=width, color_system="truecolor", force_terminal=False, theme=nini_theme())


def text_part(text: str, pid: str = "p_text") -> PartData:
    return PartData(id=pid, message_id="m1", type="text", text=text)


def render(parts: list[PartData], *, width: int = 40, role: str = "user") -> list:
    message = MessageData(id="m1", session="s1", role=role, created_at="2026-12-02T10:00:00Z")
    for part in parts:
        part.message_id = message.id
        message.parts.append(part.id)
    strips, _cards = render_message(message, parts, width, console(width))
    return strips


def rows(strips: list) -> list[str]:
    """The painted rows without the viewport's trailing pad."""

    return [strip.text.rstrip() for strip in strips]


def body(strips: list) -> list[str]:
    """Rows that carry prose / cards — everything but the rule header and blanks."""

    return [row for row in rows(strips) if row and "─" not in row]


def gutter(row: str) -> int:
    """Cells the row spends before its content (the quote gutter)."""

    if row.startswith(USER_PREFIX):
        return cell_len(USER_PREFIX)
    return cell_len(row) - cell_len(row.lstrip(" "))


# --------------------------------------------------------------------- user
def test_a_user_message_opens_with_the_quote_prefix() -> None:
    strips = render([text_part("跑一下测试")])
    prose = [row for row in body(strips) if "跑一下测试" in row]
    assert len(prose) == 1
    assert prose[0].startswith(USER_PREFIX)
    # exactly two cells before the text: one brand glyph + one gap
    assert gutter(prose[0]) == USER_WIDTH

    prose_strip = next(strip for strip in strips if "跑一下测试" in strip.text)
    marker = next(segment.style for segment in prose_strip if "❯" in segment.text)
    assert marker.color == Color.parse(BRAND), "the prefix carries the brand ink"


def test_wrapped_user_lines_keep_the_two_cell_gutter() -> None:
    """The easy bug: only the first line indented ⇒ the paragraph reads as a list."""

    text = "这是一段需要折行的用户消息，" * 6
    width = 30
    strips = render([text_part(text)], width=width)
    wrapped = body(strips)
    assert len(wrapped) >= 3, wrapped
    for row in wrapped:
        assert row[:2] in {USER_PREFIX, "  "}, row
        assert gutter(row) == USER_WIDTH, row
        assert cell_len(row) <= width, row
    # The marker opens the block once; continuations are gutter only.
    assert sum(row.startswith("❯") for row in wrapped) == 1, wrapped


def test_the_assistant_still_starts_at_column_zero() -> None:
    strips = render([text_part("markdown 现在按块渲染。")], role="assistant")
    assert rows(strips)[0].startswith("▏nini"), "the assistant keeps its label"
    prose = [row for row in body(strips) if "markdown" in row]
    assert len(prose) == 1
    assert prose[0].startswith("markdown"), "no prefix, no indent"
    assert gutter(prose[0]) == 0


def test_a_user_message_no_longer_prints_a_you_label() -> None:
    strips = render([text_part("hi")])
    page = "\n".join(rows(strips))
    assert "you" not in page
    assert "▏you" not in page
    # The header keeps the clock and the rule, but its marker matches the body.
    assert rows(strips)[0].startswith("❯")


# -------------------------------------------------------------------- width
def test_no_row_ever_overflows_the_viewport() -> None:
    width = 32
    long_token = "https://example.com/" + "a" * 300
    for role in ("user", "assistant"):
        for row in rows(render([text_part(long_token)], width=width, role=role)):
            assert cell_len(row) <= width, (role, row)
    # CJK glyphs are two cells wide: the budget must be counted in cells.
    cjk = "很长的中文段落" * 20
    for row in rows(render([text_part(cjk)], width=width)):
        assert cell_len(row) <= width, row


# ---------------------------------------------------------------- non-prose
def test_only_the_prose_is_quoted_never_the_tools_or_files() -> None:
    parts = [
        text_part("跑一下测试"),
        PartData(
            id="p_tool",
            message_id="m1",
            type="tool",
            tool_name="shell",
            status="completed",
            tool_input={"command": "pnpm test"},
            output="ok",
        ),
        PartData(id="p_file", message_id="m1", type="file", meta={"name": "notes.md"}),
    ]
    painted = rows(render(parts))
    tool_row = next(row for row in painted if "shell" in row)
    assert not tool_row.startswith("❯")
    assert "▸ shell" in tool_row
    file_row = next(row for row in painted if "notes.md" in row)
    assert not file_row.startswith("❯")
    prose = next(row for row in painted if "跑一下测试" in row)
    assert prose.startswith(USER_PREFIX)
