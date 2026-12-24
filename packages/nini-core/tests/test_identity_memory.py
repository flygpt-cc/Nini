"""``MEMORY.md`` housekeeping: parse entries, report, compact duplicates.

The contract is deliberately narrow: only *exact* duplicates (same text after
collapsing whitespace) are removed; semantic rewrites stay with the model or the
user. See ``docs/IDENTITY-FILES.md``.
"""

from __future__ import annotations

from nini_core.identity_memory import (
    compact_memory,
    parse_entries,
    report_memory,
)
from nini_core.identity_prompt import MAX_FILE_BYTES

# ------------------------------------------------------------------- parse


def test_parse_single_line_indented_and_wrapped_items() -> None:
    text = "## 红线\n\n- 第一条 (2026-12-01)\n- 多行开头\n  缩进续行\n\n## 现状\n\n- 另一条\n"
    entries, sections = parse_entries(text)

    assert sections == ["红线", "现状"]
    assert [entry.section for entry in entries] == ["红线", "红线", "现状"]
    assert "缩进续行" in entries[1].text
    assert entries[0].date == "2026-12-01"
    assert entries[2].date is None


def test_comment_body_and_fenced_lines_are_never_entries() -> None:
    text = "<!--\n  - 注释里的条目\n  裁剪说明\n-->\n\n```\n- 代码块里的条目\n```\n\n- 真条目\n"
    entries, _ = parse_entries(text)

    assert [entry.text for entry in entries] == ["- 真条目"]


def test_full_width_date_tag_is_recognised() -> None:
    entries, _ = parse_entries("- 结论（2026-11-30）\n")

    assert entries[0].date == "2026-11-30"


# ------------------------------------------------------------------ report


def test_report_counts_duplicates_and_the_bytes_they_would_free() -> None:
    duplicated = "- **甲** 一条 (2026-12-01)"
    text = f"## 红线\n\n{duplicated}\n{duplicated}\n\n## 现状\n\n- 另一条\n"

    report = report_memory(text)

    assert len(report.entries) == 3
    assert len(report.duplicate_groups) == 1
    assert report.duplicate_bytes == len(duplicated.encode("utf-8"))
    assert report.remaining_bytes == MAX_FILE_BYTES - report.bytes + report.duplicate_bytes
    assert report.over_limit is (report.bytes > MAX_FILE_BYTES)


def test_report_says_over_limit_only_past_the_cap() -> None:
    under = report_memory("- short\n")
    over = report_memory("- " + "x" * MAX_FILE_BYTES + "\n")

    assert not under.over_limit
    assert over.over_limit
    assert over.limit == MAX_FILE_BYTES


# ----------------------------------------------------------------- compact


def test_compact_removes_only_the_repeat_and_keeps_everything_else() -> None:
    text = (
        "<!-- header -->\n"
        "\n"
        "## 红线\n"
        "\n"
        "- **甲** 一条 (2026-12-01)\n"
        "- **甲** 一条 (2026-12-01)\n"
        "\n"
        "## 现状\n"
        "\n"
        "- 另一条\n"
    )
    compacted, removed = compact_memory(text)

    assert removed == 1
    assert compacted.count("**甲** 一条") == 1
    # The section separator blank line survives and nothing else changes.
    assert "## 红线\n\n- **甲** 一条 (2026-12-01)\n\n## 现状\n" in compacted
    assert compacted.endswith("- 另一条\n")
    assert "<!-- header -->" in compacted


def test_compact_is_a_no_op_without_duplicates() -> None:
    text = "## A\n\n- one\n- two\n"

    compacted, removed = compact_memory(text)

    assert removed == 0
    assert compacted == text


def test_compact_is_idempotent_and_does_not_leave_trailing_blanks() -> None:
    text = "## A\n\n- one\n- two\n- one\n"

    once, first = compact_memory(text)
    twice, second = compact_memory(once)

    assert first == 1
    assert second == 0
    assert twice == once
    assert once.endswith("- two\n")


def test_compact_keeps_adjacent_and_indented_duplicates_correct() -> None:
    text = "- a\n- a\n- b\n\n- c\n  续行\n- c\n  续行\n"

    compacted, removed = compact_memory(text)

    assert removed == 2
    assert compacted == "- a\n- b\n\n- c\n  续行\n"
