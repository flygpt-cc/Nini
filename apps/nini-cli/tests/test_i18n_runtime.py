"""Runtime language switching: ``/lang`` in the TUI, ``--lang`` on the CLI.

Every case starts from an explicit environment (``NINI_LANG``) so the result
does not depend on the developer's locale or on the suite-wide default pinned in
``tests/conftest.py``. The module-level state of :mod:`nini_cli.i18n` is put back
after each test — the switcher is process-global by design.
"""

from __future__ import annotations

import tomllib
from pathlib import Path
from typing import Any

import pytest
from nini_cli import i18n
from nini_cli.app import app
from nini_cli.config import Config, load_config
from nini_cli.i18n import t
from nini_cli.startup import apply_config_language
from nini_cli.tui.widgets import ACTIONS, COMMANDS
from support import (
    CLI_SESSION as SESSION,
)
from support import (
    env_for,
    fake_client,
    mock_relay_status,
    mock_status,
    settle,
    tui,
)
from typer.testing import CliRunner

runner = CliRunner()


@pytest.fixture(autouse=True)
def _isolated_language(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Any:
    """A fresh runtime/config language per case, and ``$NINI_HOME`` off the real home."""

    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.delenv("LC_ALL", raising=False)
    monkeypatch.delenv("LC_MESSAGES", raising=False)
    i18n.clear_language()
    i18n.set_config_preference(None)
    yield
    i18n.clear_language()
    i18n.set_config_preference(None)


def _heading(app: Any) -> str:
    from textual.widgets import Static

    return str(app.sidebar.query_one(".panel-title", Static).render())


async def _run_command(app: Any, pilot: Any, line: str) -> None:
    app.prompt.focus()
    app.prompt.load_text(line)
    await pilot.press("enter")
    await settle(pilot, 0.2)
    await pilot.pause()


# ------------------------------------------------------------------ /lang zh
@pytest.mark.asyncio
async def test_lang_switches_every_visible_surface_to_chinese(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NINI_LANG", "en")
    fake = fake_client(messages=[])
    async with tui(fake) as (app_, pilot):
        assert "Connected" in app_.status_bar.plain_text
        assert app_.prompt.placeholder == t("tui.prompt.placeholder")
        assert "No messages yet" in app_.transcript.visible_text(10)
        assert _heading(app_) == "sessions"

        await _run_command(app_, pilot, "/lang zh")

        assert i18n.language() == "zh"
        assert t("status.connection.connected") == "已连接"
        # Chrome that captured its copy at build time has been repainted…
        assert "已连接" in app_.status_bar.plain_text
        assert "Connected" not in app_.status_bar.plain_text
        assert app_.prompt.placeholder == t("tui.prompt.placeholder")
        assert _heading(app_) == "会话"
        # …and so does the empty state of a session created after the switch.
        await _run_command(app_, pilot, "/new")
        assert "还没有消息" in app_.transcript.visible_text(20)
        # The switch is persisted under [appearance].
        data = tomllib.loads((tmp_path / "config.toml").read_text(encoding="utf-8"))
        assert data["appearance"]["language"] == "zh"


# ------------------------------------------------------------------ /lang en
@pytest.mark.asyncio
async def test_lang_switches_back_to_english(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NINI_LANG", "zh")
    fake = fake_client(messages=[])
    async with tui(fake) as (app_, pilot):
        assert "已连接" in app_.status_bar.plain_text

        await _run_command(app_, pilot, "/lang en")

        assert i18n.language() == "en"
        assert "Connected" in app_.status_bar.plain_text
        assert "已连接" not in app_.status_bar.plain_text
        await _run_command(app_, pilot, "/new")
        assert "No messages yet" in app_.transcript.visible_text(20)
        assert _heading(app_) == "sessions"


# --------------------------------------------------------------- /lang auto
@pytest.mark.asyncio
async def test_lang_auto_returns_to_the_environment(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NINI_LANG", "en")
    fake = fake_client(messages=[])
    async with tui(fake) as (app_, pilot):
        await _run_command(app_, pilot, "/lang zh")
        assert i18n.language() == "zh"

        await _run_command(app_, pilot, "/lang auto")

        # NINI_LANG=en again: the override is gone, not just flipped to a copy.
        assert i18n.runtime_language() is None
        assert i18n.language() == "en"
        assert "Connected" in app_.status_bar.plain_text
        data = tomllib.loads((tmp_path / "config.toml").read_text(encoding="utf-8"))
        assert data["appearance"]["language"] == "auto"


@pytest.mark.asyncio
async def test_lang_without_argument_explains_itself(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NINI_LANG", "en")
    fake = fake_client(messages=[])
    async with tui(fake) as (app_, pilot):
        await _run_command(app_, pilot, "/lang")
        text = app_.transcript.visible_text(30)
        assert "/lang zh" in text and "/lang auto" in text
        assert "en (NINI_LANG)" in text


# ------------------------------------------------------------- /lang <bad>
@pytest.mark.asyncio
async def test_lang_rejects_an_unknown_value_without_touching_the_config(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NINI_LANG", "en")
    (tmp_path / "config.toml").write_text('[appearance]\nlanguage = "en"\n', encoding="utf-8")
    fake = fake_client(messages=[])
    async with tui(fake) as (app_, pilot):
        await _run_command(app_, pilot, "/lang fr")

        assert i18n.language() == "en"
        assert app_.prompt_notice.visible
        assert "未知语言" in str(app_.prompt_notice.render()) or "Unknown language" in str(
            app_.prompt_notice.render()
        )
        # The error is one red line above the input, never a crash.
        assert app_.prompt_notice.visible
    assert (tmp_path / "config.toml").read_text(encoding="utf-8") == (
        '[appearance]\nlanguage = "en"\n'
    )


# ------------------------------------------------------- command menu / help
@pytest.mark.asyncio
async def test_command_menu_and_help_overlay_follow_the_language(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from textual.widgets import Static

    monkeypatch.setenv("NINI_LANG", "en")
    fake = fake_client()
    async with tui(fake) as (app_, pilot):
        english = {command.name: command.description for command in COMMANDS}
        assert english["lang"] == "Switch the interface language (zh / en / auto)"
        assert [action.description for action in ACTIONS if action.id == "app.exit"] == [
            "Exit Nini"
        ]

        await _run_command(app_, pilot, "/lang zh")
        chinese = {command.name: command.description for command in COMMANDS}
        assert chinese["lang"] == "切换界面语言（zh / en / auto）"

        app_.prompt.focus()
        app_.prompt.load_text("/help")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        rows = " ".join(str(widget.render()) for widget in app_.screen.query(Static))
        assert "快捷键帮助" in rows
        assert "退出 Nini" in rows
        assert "Keyboard shortcuts" not in rows
        await pilot.press("escape")
        await pilot.pause()


# ----------------------------------------------------------- config plumbing
def test_config_reads_language_tolerantly(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text('[appearance]\nlanguage = "light"\n', encoding="utf-8")
    config = load_config(path)
    assert config.appearance_language == "auto"
    assert any("appearance.language" in warning for warning in config.warnings)

    path.write_text('[appearance]\nlanguage = "zh"\n', encoding="utf-8")
    assert load_config(path).appearance_language == "zh"


def test_language_defaults_to_auto(tmp_path: Path) -> None:
    assert Config().appearance_language == "auto"


def test_resolution_priority(monkeypatch: pytest.MonkeyPatch) -> None:
    environ = {"LC_ALL": "en_US.UTF-8"}

    # 4. locale, when nothing else has an opinion.
    assert i18n.resolve(environ) == i18n.ActiveLanguage("en", "LC_ALL")

    # 3. the config file beats the locale…
    i18n.set_config_preference("zh")
    assert i18n.resolve(environ) == i18n.ActiveLanguage("zh", "config")

    # 2. …an explicit NINI_LANG beats the config file…
    environ["NINI_LANG"] = "en"
    assert i18n.resolve(environ) == i18n.ActiveLanguage("en", "NINI_LANG")

    # 1. …and a runtime switch beats everything.
    i18n.set_language("zh", source=i18n.SOURCE_FLAG)
    assert i18n.resolve(environ) == i18n.ActiveLanguage("zh", i18n.SOURCE_FLAG)

    # 5. nothing at all → English.
    i18n.set_config_preference(None)
    i18n.clear_language()
    assert i18n.resolve({}) == i18n.ActiveLanguage("en", "default")


def test_apply_config_language_ignores_auto_and_bad_values() -> None:
    assert apply_config_language(Config(appearance_language="zh")) == "zh"
    assert i18n.resolve({}) == i18n.ActiveLanguage("zh", "config")

    assert apply_config_language(Config(appearance_language="auto")) is None
    assert i18n.resolve({}) == i18n.ActiveLanguage("en", "default")

    assert apply_config_language(None) is None


def test_tui_startup_honours_the_config_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """What ``tui_main.run_tui`` does: load the file, apply it, then render."""

    monkeypatch.delenv("NINI_LANG", raising=False)
    (tmp_path / "config.toml").write_text('[appearance]\nlanguage = "zh"\n', encoding="utf-8")

    assert apply_config_language(load_config()) == "zh"
    assert t("status.connection.connected") == "已连接"
    assert i18n.describe_active() == "zh (config)"


def test_write_keeps_other_keys_comments_and_order(tmp_path: Path) -> None:
    import stat

    from nini_cli.config import set_appearance_language

    path = tmp_path / "config.toml"
    original = (
        "# my machine\n"
        'service_url = "http://10.0.0.2:4096"\n'
        "\n"
        "[appearance]\n"
        "# palette stays dark\n"
        'theme = "dark"\n'
        'scrollbar = "thin"\n'
    )
    path.write_text(original, encoding="utf-8")
    path.chmod(0o600)

    set_appearance_language("zh", path)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600  # the temp file does not loosen it

    text = path.read_text(encoding="utf-8")
    assert text == (
        "# my machine\n"
        'service_url = "http://10.0.0.2:4096"\n'
        "\n"
        "[appearance]\n"
        'language = "zh"\n'
        "# palette stays dark\n"
        'theme = "dark"\n'
        'scrollbar = "thin"\n'
    )
    config = load_config(path)
    assert config.appearance_language == "zh"
    # Other keys and the comments around them survive the round trip.
    assert config.appearance_theme == "dark"
    assert config.appearance_scrollbar == "thin"
    assert config.service_url == "http://10.0.0.2:4096"

    # A second write replaces the line in place instead of appending a duplicate.
    set_appearance_language("en", path)
    text = path.read_text(encoding="utf-8")
    assert text.count("language =") == 1
    assert 'language = "en"' in text


# ------------------------------------------------------------------ CLI flag
def test_cli_lang_flag_switches_output_and_does_not_write_config(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NINI_LANG", "zh")
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": "http://127.0.0.1:1",
        "NINI_NO_AUTO_START": "1",
    }
    english = runner.invoke(app, ["--lang", "en", "status"], env=env)
    assert english.exit_code == 1
    assert "Connection failed" in english.stdout + english.stderr

    chinese = runner.invoke(app, ["--lang", "zh", "status"], env=env)
    assert chinese.exit_code == 1
    assert "连接失败" in chinese.stdout + chinese.stderr

    # A flag is process-scoped: nothing was persisted.
    assert not (tmp_path / "config.toml").exists()
    # …and the process-wide language is back to the environment afterwards.
    assert i18n.runtime_language() is None


def test_status_and_doctor_report_the_language_source(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NINI_LANG", "zh")
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": "http://127.0.0.1:1",
        "NINI_NO_AUTO_START": "1",
    }
    doctor = runner.invoke(app, ["--lang", "en", "doctor"], env=env)
    assert "language" in doctor.stdout
    assert "en (--lang)" in doctor.stdout


def test_status_prints_language_and_cfg_source(
    respx_mock: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import httpx

    monkeypatch.setenv("NINI_LANG", "zh")
    base = "https://svc.test"
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": [SESSION]})
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 1})
    )
    mock_relay_status(respx_mock, base, enabled=False)

    result = runner.invoke(app, ["--lang", "en", "status"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "language" in result.stdout
    assert "en (--lang)" in result.stdout
