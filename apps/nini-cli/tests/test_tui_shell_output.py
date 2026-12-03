"""`!cmd` output cleaning (pure): sentinel vs echoed command, prompts, ANSI."""

from __future__ import annotations

from nini_cli.tui.client import _clean_shell_output, _has_marker

MARKER = "NINI_DONE_abc123"


def test_echoed_command_is_not_mistaken_for_the_sentinel() -> None:
    echo = f"echo hi; printf '\\n{MARKER}%s\\n' $?\r\n"
    assert not _has_marker(echo, MARKER)
    assert _has_marker(echo + f"hi\r\n{MARKER}0\r\n", MARKER)


def test_clean_output_drops_echo_ansi_and_shell_prompts() -> None:
    raw = (
        f"\x1b[1mecho hi; printf '\\n{MARKER}%s\\n' $?\x1b[0m\r\n"
        "hi\r\n"
        f"\r\n{MARKER}0\r\n"
        "jerry@mac % \r\n"
        "$ "
    )
    assert _clean_shell_output(raw, MARKER, "echo hi") == "hi"


def test_output_that_happens_to_end_with_a_percent_survives() -> None:
    raw = f"100%\r\n{MARKER}0\r\n"
    assert _clean_shell_output(raw, MARKER, "echo hi") == "100%"
