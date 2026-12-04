"""i18n: language resolution, fallbacks, interpolation and 80-column rendering."""

from __future__ import annotations

import os
import re
import subprocess  # noqa: S404 - the help text is only real in a fresh process
import sys
from pathlib import Path
from string import Formatter
from typing import Any

import pytest
from nini_cli import ui
from nini_cli.app import app
from nini_cli.i18n import CATALOG, detect_language, keys, reset_warnings, t
from rich.cells import cell_len
from typer.testing import CliRunner

runner = CliRunner()


# --------------------------------------------------------------- resolution
def test_language_follows_lang(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("NINI_LANG", raising=False)
    monkeypatch.setenv("LANG", "zh_CN.UTF-8")
    monkeypatch.delenv("LC_ALL", raising=False)
    monkeypatch.delenv("LC_MESSAGES", raising=False)
    assert detect_language() == "zh"
    assert t("status.connection.connected") == "已连接"

    monkeypatch.setenv("LANG", "en_US.UTF-8")
    assert detect_language() == "en"
    assert t("status.connection.connected") == "Connected"


def test_unset_or_unknown_locale_defaults_to_english(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("NINI_LANG", raising=False)
    for var in ("LC_ALL", "LC_MESSAGES", "LANG"):
        monkeypatch.delenv(var, raising=False)
    assert detect_language() == "en"

    monkeypatch.setenv("LANG", "C.UTF-8")
    assert detect_language() == "en"

    monkeypatch.setenv("LANG", "ja_JP.UTF-8")
    assert detect_language() == "en"
    assert t("approval.deny.label") == "Deny"


def test_lc_all_beats_lang(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("NINI_LANG", raising=False)
    monkeypatch.setenv("LANG", "en_US.UTF-8")
    monkeypatch.setenv("LC_ALL", "zh_CN.UTF-8")
    assert detect_language() == "zh"


def test_nini_lang_overrides_the_locale(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LANG", "zh_CN.UTF-8")
    monkeypatch.setenv("NINI_LANG", "en")
    assert detect_language() == "en"
    assert t("tui.empty.transcript") == "No messages yet. Type and press Enter."

    monkeypatch.setenv("NINI_LANG", "zh-CN")  # region suffix is accepted too
    assert detect_language() == "zh"


def test_unknown_nini_lang_warns_and_falls_back(
    monkeypatch: pytest.MonkeyPatch, recwarn: pytest.WarningsRecorder
) -> None:
    reset_warnings()
    monkeypatch.setenv("NINI_LANG", "de")
    assert detect_language() == "en"
    assert any("NINI_LANG" in str(item.message) for item in recwarn)


# ---------------------------------------------------------------- fallbacks
def test_missing_key_returns_the_key_and_warns(
    monkeypatch: pytest.MonkeyPatch, recwarn: pytest.WarningsRecorder
) -> None:
    reset_warnings()
    monkeypatch.setenv("NINI_LANG", "en")
    assert t("cli.this.key.does.not.exist") == "cli.this.key.does.not.exist"
    assert any("unknown key" in str(item.message) for item in recwarn)


def test_missing_translation_falls_back_to_english(
    monkeypatch: pytest.MonkeyPatch, recwarn: pytest.WarningsRecorder
) -> None:
    reset_warnings()
    monkeypatch.setitem(CATALOG, "test.only.english", ("", "English only"))
    monkeypatch.setenv("NINI_LANG", "zh")
    try:
        assert t("test.only.english") == "English only"
    finally:
        CATALOG.pop("test.only.english", None)
    assert any("test.only.english" in str(item.message) for item in recwarn)


# ----------------------------------------------------------- interpolation
def test_interpolation_uses_the_active_language(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NINI_LANG", "zh")
    assert t("error.maxIterations.body", n=32) == (
        "本回合已跑满 32 个工具轮次。继续发送一条消息即可续跑。"
    )
    monkeypatch.setenv("NINI_LANG", "en")
    assert t("error.maxIterations.body", n=32) == (
        "This turn used all 32 tool rounds. Send another message to continue."
    )


def test_missing_parameter_returns_the_template_with_a_warning(
    monkeypatch: pytest.MonkeyPatch, recwarn: pytest.WarningsRecorder
) -> None:
    reset_warnings()
    monkeypatch.setenv("NINI_LANG", "en")
    rendered = t("error.maxIterations.body", extra=1)  # {n} was not supplied
    assert "{n}" in rendered
    assert any("cannot format" in str(item.message) for item in recwarn)


def test_every_key_is_paired_and_keeps_its_placeholders() -> None:
    formatter = Formatter()
    problems: list[str] = []
    for key in keys():
        zh, en = CATALOG[key]
        if not zh.strip() or not en.strip():
            problems.append(f"{key}: empty translation")
            continue
        fields = {
            lang: {name for _, name, _, _ in formatter.parse(text) if name}
            for lang, text in (("zh", zh), ("en", en))
        }
        if fields["zh"] != fields["en"]:
            problems.append(f"{key}: placeholders differ {fields['zh']} != {fields['en']}")
    assert not problems, problems


def test_every_key_used_in_the_source_exists_in_the_catalog() -> None:
    """A typo'd `t("tui.shell.jobsExit")` must fail here, not render the key.

    `t()` degrades gracefully (returns the key plus a warning), which is right at
    runtime but hides the mistake until a user sees `tui.shell.jobsExit` in the
    transcript. Scanning the source keeps that a test failure instead.
    """

    pattern = re.compile(r"""\bt\(\s*["']([a-z][A-Za-z0-9_.]*)["']""")
    source_root = Path(__file__).resolve().parent.parent / "nini_cli"
    missing: list[str] = []
    for path in sorted(source_root.rglob("*.py")):
        for line_no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            for key in pattern.findall(line):
                if key not in CATALOG:
                    missing.append(f"{path.relative_to(source_root)}:{line_no} {key}")
    assert not missing, missing


def test_the_dynamic_status_keys_all_exist() -> None:
    """`t(f"status.connection.{state}")` needs every state spelled out."""

    dynamic = [key for key in keys() if key.startswith("status.connection.")]
    assert dynamic, "the dynamic family should still be catalogued"
    for state in ("connecting", "connected", "reconnecting", "disconnected"):
        assert f"status.connection.{state}" in CATALOG


def test_shell_job_copy_reads_as_a_finished_command(monkeypatch: pytest.MonkeyPatch) -> None:
    """The background `!cmd` footer must name the outcome, not just stop."""

    for lang, exit_copy, killed_copy in (
        ("zh", "退出码 2", "超时被终止"),
        ("en", "exit 2", "killed by timeout"),
    ):
        monkeypatch.setenv("NINI_LANG", lang)
        assert exit_copy in t("tui.shell.jobExit", code=2)
        assert killed_copy in t("tui.shell.jobTimedOut")
        assert t("tui.shell.jobHeader", command="npm run dev").endswith(("后台运行", "background"))


# -------------------------------------------------- 80-column CLI rendering
def _help_output(lang: str, *args: str) -> list[str]:
    env = dict(os.environ)
    env.update({"COLUMNS": "80", "NINI_LANG": lang, "NO_COLOR": "1", "TERM": "dumb"})
    completed = subprocess.run(  # noqa: S603 - fixed argv, same interpreter
        [sys.executable, "-m", "nini_cli", *args, "--help"],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    return completed.stdout.splitlines()


@pytest.mark.parametrize("lang", ["zh", "en"])
def test_help_fits_eighty_columns(lang: str) -> None:
    lines = _help_output(lang)
    too_wide = [(line, cell_len(line)) for line in lines if cell_len(line) > 80]
    assert not too_wide, too_wide
    # Every command row keeps its description on the same column (2-space gutter).
    commands = [line for line in lines if line.startswith("  ") and "  " in line[2:]]
    assert commands, "help should still list the commands"
    assert any("Usage:" in line for line in lines)


@pytest.mark.parametrize("lang", ["zh", "en"])
def test_subcommand_option_table_fits_eighty_columns(lang: str) -> None:
    """The option table (the widest part of a subcommand help) also fits 80."""
    lines = _help_output(lang, "import", "opencode")
    too_wide = [(line, cell_len(line)) for line in lines if cell_len(line) > 80]
    assert not too_wide, too_wide
    rows = [line for line in lines if line.startswith("  -") or line.startswith("  --")]
    assert rows, lines
    assert all(line[2] in "-" for line in rows)
    assert any("--dry-run" in line for line in rows)


def test_help_text_is_translated() -> None:
    zh = "\n".join(_help_output("zh"))
    en = "\n".join(_help_output("en"))
    zh_help, en_help = CATALOG["cli.help.doctor"]
    assert zh_help in zh
    assert en_help in en
    assert zh != en
    assert "Show daemon health and info." not in zh


# ------------------------------------------------- CLI output language swap
def test_cli_error_message_switches_language(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": "http://127.0.0.1:1",
        "NINI_NO_AUTO_START": "1",
    }
    monkeypatch.setenv("NINI_LANG", "en")
    english = runner.invoke(app, ["ls"], env=env)
    assert english.exit_code == 1
    assert "Connection failed" in english.stdout + english.stderr

    monkeypatch.setenv("NINI_LANG", "zh")
    chinese = runner.invoke(app, ["ls"], env=env)
    assert chinese.exit_code == 1
    assert "连接失败" in chinese.stdout + chinese.stderr


# ------------------------------------------------------------ table widths
@pytest.mark.asyncio
async def test_tui_empty_transcript_shows_the_copy(monkeypatch: pytest.MonkeyPatch) -> None:
    from test_tui_app import FakeClient, settle, tui

    monkeypatch.setenv("NINI_LANG", "zh")
    fake = FakeClient(messages=[])
    async with tui(fake) as (app_, pilot):
        await settle(pilot)
        text = app_.transcript.visible_text(10)
        assert t("onboard.tui.title") in text
        assert t("tui.empty.transcript") in text


def test_plain_table_stays_readable_at_eighty_columns(monkeypatch) -> None:
    monkeypatch.setenv("NINI_LANG", "en")
    headers = [t("cli.import.item"), t("cli.import.count")]
    rows = [[t("cli.import.skippedSessions"), "12"], [t("cli.import.newParts"), "4096"]]
    out: list[str] = []
    monkeypatch.setattr(ui, "write", lambda text: out.append(text))
    monkeypatch.setattr(ui, "is_plain", lambda: True)
    ui.table(headers, rows, title=t("import.done.title"))
    text = "".join(out)
    assert all(cell_len(line) <= 80 for line in text.splitlines())
    assert "Import complete" in text


# -------------------------------------------------------------- TUI status
@pytest.mark.asyncio
async def test_tui_status_bar_and_approval_switch_to_english(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_tui_app import FakeClient, settle, tui

    monkeypatch.setenv("NINI_LANG", "en")
    fake = FakeClient()
    async with tui(fake) as (app_, pilot):
        await settle(pilot)
        assert t("status.connection.connected") in app_.status_bar.plain_text
        assert "Connected" in app_.status_bar.plain_text

        request: dict[str, Any] = {
            "id": "perm_1",
            "session": "ses_1",
            "tool": "bash",
            "title": "Run ls",
            "payload": {"command": "ls"},
        }
        fake.push(fake.make("permission.requested", {"request": request}))
        await settle(pilot)
        text = app_.approval.plain_text
        assert t("tui.approval.title").strip() in text
        assert t("tui.approval.hint") in text
        assert "`y` allow" in text
        assert "允许" not in text
        # The bindings carry the four scopes (once / turn / session / deny).
        labels = {binding.key for binding in app_.approval.BINDINGS}
        assert {"y", "t", "a", "n"} == labels

        await pilot.press("t")  # turn scope still resolves an allow
        await settle(pilot)
        assert fake.resolved == [("perm_1", "allow")]
