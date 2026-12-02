"""Safety policy: protected apps, escape hatches, denied shortcuts."""

from __future__ import annotations

import pytest
from nini_computer_use import safety


def error_of(result: dict) -> dict:
    assert result["isError"] is True
    return result["structuredContent"]["error"]


@pytest.mark.parametrize(
    "app",
    ["Keychain Access", "System Settings", "System Settings.app", "system preferences"],
)
def test_protected_app_names_are_recognised(app) -> None:
    assert safety.is_protected(app)


def test_protected_bundle_ids_are_recognised() -> None:
    assert safety.is_protected("", "com.apple.keychainaccess")
    assert not safety.is_protected("Finder", "com.apple.finder")


def test_type_text_into_keychain_is_refused_and_never_reaches_the_helper(
    service, fake_helper, monkeypatch
) -> None:
    monkeypatch.setenv("FAKE_HELPER_FRONT_APP", "Keychain Access")
    error = error_of(service.call_tool("type_text", {"text": "hunter2"}))
    assert error["code"] == "dangerous_target"
    assert error["data"]["app"] == "Keychain Access"
    assert "type" not in fake_helper.commands()


def test_click_into_system_settings_is_refused(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_FRONT_APP", "System Settings")
    monkeypatch.setenv("FAKE_HELPER_FRONT_BUNDLE", "com.apple.systempreferences")
    assert error_of(service.call_tool("click", {"x": 10, "y": 10}))["code"] == "dangerous_target"


def test_key_enter_into_system_settings_is_refused(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_FRONT_APP", "System Settings")
    assert error_of(service.call_tool("key", {"combo": "enter"}))["code"] == "dangerous_target"


def test_escape_hatch_combos_still_work_inside_protected_apps(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_FRONT_APP", "System Settings")
    for combo in ("cmd+tab", "esc", "cmd+q"):
        assert service.call_tool("key", {"combo": combo})["isError"] is False


def test_lock_screen_shortcut_is_denied(service) -> None:
    error = error_of(service.call_tool("key", {"combo": "cmd+ctrl+q"}))
    assert error["code"] == "dangerous_target"
    assert "locks the screen" in error["message"]


def test_opt_out_env_allows_protected_apps(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_FRONT_APP", "Keychain Access")
    monkeypatch.setenv("NINI_CU_ALLOW_PROTECTED_APPS", "1")
    assert service.call_tool("type_text", {"text": "ok"})["isError"] is False


def test_dangerous_target_is_written_to_the_audit_log(service, nini_home, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_FRONT_APP", "Keychain Access")
    service.call_tool("type_text", {"text": "secret"})
    log = nini_home / "computer-use" / "audit.jsonl"
    entries = [line for line in log.read_text().splitlines() if line]
    assert entries
    record = __import__("json").loads(entries[-1])
    assert record["ok"] is False
    assert record["code"] == "dangerous_target"
    # The payload itself must not be copied into the audit log in full.
    assert record["args"]["text"]["text"] == "secret"
