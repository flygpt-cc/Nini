"""P1-5 capability tools: UI tree, window targeting, OCR, clipboard, wait, act."""

from __future__ import annotations

import pytest
from nini_computer_use.errors import BadArguments


def payload_of(result: dict) -> dict:
    assert result["isError"] is False
    return result["structuredContent"]


def error_of(result: dict) -> dict:
    assert result["isError"] is True
    return result["structuredContent"]["error"]


# -- window targeting ------------------------------------------------------


def test_screenshot_window_forwards_window_and_no_display(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("screenshot", {"window": 101}))
    assert meta["window"] == 101
    argv = fake_helper.argv_for("screenshot")
    assert argv[argv.index("--window") + 1] == "101"
    assert "--display" not in argv


def test_screenshot_window_rejects_region_and_other_display(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("screenshot", {"window": 101, "region": {"x": 0, "y": 0, "w": 5, "h": 5}})
    with pytest.raises(BadArguments):
        service.call_tool("screenshot", {"window": 101, "display": 1})


def test_screenshot_window_missing_is_a_helper_error(service) -> None:
    assert error_of(service.call_tool("screenshot", {"window": 999}))["code"] == "window_not_found"


def test_list_windows_exposes_window_ids(service) -> None:
    meta = payload_of(service.call_tool("list_windows", {}))
    assert [w["id"] for w in meta["windows"]] == [101, 102]


# -- accessibility tree ----------------------------------------------------


def test_read_ui_returns_nodes_with_refs(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("read_ui", {"app": "Terminal"}))
    assert meta["app"]["name"] == "Terminal"
    assert meta["count"] == 4 and meta["truncated"] is False
    save = next(node for node in meta["nodes"] if node["title"] == "Save")
    assert save["ref"] == "4242:0.0.0" and save["role"] == "AXButton"
    argv = fake_helper.argv_for("ax")
    assert argv[argv.index("--app") + 1] == "Terminal"


def test_read_ui_rejects_app_and_pid_together(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("read_ui", {"app": "Terminal", "pid": 4242})


def test_read_ui_needs_accessibility(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "screen")
    assert error_of(service.call_tool("read_ui", {}))["code"] == "permission_denied"


def test_click_with_ref_uses_the_element_centre(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("click", {"ref": "4242:0.0.0"}))
    assert meta == {"x": 130, "y": 92, "button": "left", "count": 1, "ref": "4242:0.0.0"}
    argv = fake_helper.argv_for("click")
    assert argv[argv.index("--x") + 1] == "130"
    assert argv[argv.index("--y") + 1] == "92"


def test_double_click_with_ref_reports_count_two(service) -> None:
    meta = payload_of(service.call_tool("double_click", {"ref": "4242:0.0.1"}))
    assert meta["count"] == 2 and meta["ref"] == "4242:0.0.1"


def test_click_with_ref_without_bounds_is_bad_arguments(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("click", {"ref": "4242:0"})


def test_click_with_malformed_ref_is_bad_arguments(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("click", {"ref": "nonsense"})


def test_ax_action_presses_by_ref(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("ax_action", {"ref": "4242:0.0.0"}))
    assert meta["action"] == "press" and meta["ref"] == "4242:0.0.0"
    assert meta["element"]["title"] == "Save"
    argv = fake_helper.argv_for("ax_action")
    assert argv[argv.index("--pid") + 1] == "4242"
    assert argv[argv.index("--path") + 1] == "0.0.0"


def test_ax_action_refuses_a_protected_app(service, monkeypatch, fake_helper) -> None:
    monkeypatch.setenv("FAKE_HELPER_APP_BUNDLE", "com.apple.systempreferences")
    error = error_of(service.call_tool("ax_action", {"ref": "4242:0.0.0"}))
    assert error["code"] == "dangerous_target"
    assert "ax_action" not in fake_helper.commands()


# -- window actions --------------------------------------------------------


def test_window_action_by_id_calls_helper_with_id(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("window_action", {"action": "minimize", "window": 101}))
    assert meta["action"] == "minimize" and meta["window_id"] == 101
    argv = fake_helper.argv_for("window")
    assert argv[argv.index("--id") + 1] == "101"


def test_window_action_by_app_resolves_the_app(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("window_action", {"action": "focus", "app": "Safari"}))
    assert meta["action"] == "focus"
    argv = fake_helper.argv_for("window")
    assert argv[argv.index("--app") + 1] == "Safari"
    assert "app_info" in fake_helper.commands()


def test_window_action_needs_window_or_app(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("window_action", {"action": "focus"})
    with pytest.raises(BadArguments):
        service.call_tool("window_action", {"action": "focus", "window": 101, "app": "Safari"})


def test_window_action_rejects_unknown_action(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("window_action", {"action": "explode", "window": 101})


def test_window_action_refuses_a_protected_window(service, monkeypatch, fake_helper) -> None:
    monkeypatch.setenv("FAKE_HELPER_WINDOW_APP", "System Settings")
    monkeypatch.setenv("FAKE_HELPER_WINDOW_BUNDLE", "com.apple.systempreferences")
    error = error_of(service.call_tool("window_action", {"action": "focus", "window": 101}))
    assert error["code"] == "dangerous_target"
    assert "window" not in fake_helper.commands()


# -- ocr -------------------------------------------------------------------


def test_ocr_returns_lines_and_forwards_display(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("ocr", {}))
    assert meta["count"] == 2 and meta["lines"][0]["text"] == "Hello"
    assert meta["window"] is None and meta["display"] == 0
    argv = fake_helper.argv_for("ocr")
    assert argv[argv.index("--display") + 1] == "0"


def test_ocr_window_region_and_languages(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("ocr", {"window": 101, "languages": ["zh-Hans", "en-US"]}))
    assert meta["window"] == 101 and meta["languages"] == ["zh-Hans", "en-US"]
    argv = fake_helper.argv_for("ocr")
    assert argv[argv.index("--window") + 1] == "101"
    assert argv[argv.index("--languages") + 1] == "zh-Hans,en-US"
    assert "--display" not in argv


def test_ocr_rejects_window_with_region_or_display(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("ocr", {"window": 101, "display": 1})
    with pytest.raises(BadArguments):
        service.call_tool("ocr", {"window": 101, "region": {"x": 0, "y": 0, "w": 5, "h": 5}})


def test_ocr_empty_screen_is_not_an_error(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_OCR_EMPTY", "1")
    meta = payload_of(service.call_tool("ocr", {}))
    assert meta["count"] == 0 and meta["lines"] == []


def test_ocr_needs_screen_recording(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "accessibility")
    assert error_of(service.call_tool("ocr", {}))["code"] == "permission_denied"


# -- clipboard -------------------------------------------------------------


def test_clipboard_get_reports_text_and_types(service) -> None:
    meta = payload_of(service.call_tool("clipboard_get", {}))
    assert meta == {
        "text": "copied text",
        "chars": 11,
        "types": ["public.utf8-plain-text"],
        "has_image": False,
    }


def test_clipboard_get_truncates_a_huge_pasteboard(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_CLIPBOARD_TEXT", "x" * 100_001)
    meta = payload_of(service.call_tool("clipboard_get", {}))
    assert meta["chars"] == 100_001 and meta["truncated"] is True
    assert len(meta["text"]) == 100_000


def test_clipboard_set_forwards_text(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("clipboard_set", {"text": "hello"}))
    assert meta == {"chars": 5}
    argv = fake_helper.argv_for("clipboard_set")
    assert argv[argv.index("--text") + 1] == "hello"


def test_clipboard_set_rejects_empty_text(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("clipboard_set", {"text": ""})


# -- wait ------------------------------------------------------------------


def test_wait_sleep_returns_after_the_delay(service) -> None:
    meta = payload_of(service.call_tool("wait", {"ms": 30}))
    assert meta["for"] == "sleep" and meta["satisfied"] is True
    assert meta["waited_ms"] >= 25


def test_wait_frontmost_matches_app_or_bundle(service) -> None:
    meta = payload_of(service.call_tool("wait", {"for": "frontmost", "app": "terminal"}))
    assert meta["satisfied"] and meta["frontmost"]["app"] == "Terminal"
    meta = payload_of(service.call_tool("wait", {"for": "frontmost", "app": "com.apple.terminal"}))
    assert meta["satisfied"] is True


def test_wait_frontmost_times_out_without_raising(service) -> None:
    meta = payload_of(
        service.call_tool(
            "wait",
            {"for": "frontmost", "app": "Safari", "timeout_ms": 500, "interval_ms": 50},
        )
    )
    assert meta["satisfied"] is False and meta["attempts"] >= 2
    assert meta["waited_ms"] >= 300


def test_wait_window_matches_title_and_app(service) -> None:
    meta = payload_of(service.call_tool("wait", {"for": "window", "text": "nini"}))
    assert meta["satisfied"] is True
    assert meta["window"]["app"] == "Terminal"
    meta = payload_of(service.call_tool("wait", {"for": "window", "app": "Safari", "text": "NINI"}))
    assert meta["satisfied"] is True and meta["window"]["id"] == 102


def test_wait_window_times_out_when_no_title_matches(service) -> None:
    meta = payload_of(
        service.call_tool(
            "wait", {"for": "window", "text": "no such window", "timeout_ms": 40, "interval_ms": 20}
        )
    )
    assert meta["satisfied"] is False


def test_wait_element_matches_role_and_text(service) -> None:
    meta = payload_of(
        service.call_tool(
            "wait", {"for": "element", "app": "Terminal", "role": "AXButton", "text": "save"}
        )
    )
    assert meta["satisfied"] is True
    assert meta["element"]["ref"] == "4242:0.0.0"


def test_wait_element_times_out_when_tree_is_empty(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_AX_EMPTY", "1")
    meta = payload_of(
        service.call_tool(
            "wait",
            {
                "for": "element",
                "app": "Terminal",
                "text": "save",
                "timeout_ms": 40,
                "interval_ms": 20,
            },
        )
    )
    assert meta["satisfied"] is False


def test_wait_validates_its_arguments(service) -> None:
    bad = [
        {"for": "sleep"},
        {"for": "sleep", "ms": 0},
        {"for": "frontmost"},
        {"for": "window"},
        {"for": "element", "text": "x"},
        {"for": "element", "app": "Terminal"},
        {"for": "teleport", "ms": 1},
    ]
    for args in bad:
        with pytest.raises(BadArguments):
            service.call_tool("wait", args)


# -- act -------------------------------------------------------------------


def test_act_runs_steps_in_order(service, fake_helper) -> None:
    meta = payload_of(
        service.call_tool(
            "act",
            {
                "steps": [
                    {"tool": "click", "args": {"x": 10, "y": 20}},
                    {"tool": "type_text", "args": {"text": "hi"}},
                    {"tool": "key", "args": {"combo": "enter"}},
                ]
            },
        )
    )
    assert meta["ok"] is True and meta["count"] == 3
    assert [step["tool"] for step in meta["steps"]] == ["click", "type_text", "key"]
    assert all(step["ok"] for step in meta["steps"])
    commands = fake_helper.commands()
    assert commands.index("click") < commands.index("type") < commands.index("key")


def test_act_stops_at_the_first_failing_step(service, fake_helper) -> None:
    result = service.call_tool(
        "act",
        {
            "steps": [
                {"tool": "mouse_move", "args": {"x": 10, "y": 20}},
                {"tool": "type_text", "args": {"text": ""}},
                {"tool": "key", "args": {"combo": "enter"}},
            ]
        },
    )
    assert result["isError"] is True
    meta = result["structuredContent"]
    assert meta["ok"] is False and meta["count"] == 2
    assert meta["failed"]["index"] == 1 and meta["failed"]["tool"] == "type_text"
    assert meta["failed"]["error"]["code"] == "bad_arguments"
    assert meta["steps"][0]["ok"] is True and meta["steps"][1]["ok"] is False
    assert "key" not in fake_helper.commands()


def test_act_keeps_an_error_status_in_the_audit_log(service, nini_home) -> None:
    service.call_tool("act", {"steps": [{"tool": "type_text", "args": {"text": ""}}]})
    lines = (nini_home / "computer-use" / "audit.jsonl").read_text().splitlines()
    assert '"ok":false' in lines[-1] and '"code":"step_failed"' in lines[-1]


def test_act_rejects_nested_act_and_screenshot(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("act", {"steps": [{"tool": "act", "args": {"steps": []}}]})
    with pytest.raises(BadArguments):
        service.call_tool("act", {"steps": [{"tool": "screenshot"}]})


def test_act_validates_step_list_shape(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("act", {"steps": []})
    with pytest.raises(BadArguments):
        service.call_tool("act", {"steps": [{"tool": "nope"}]})
    with pytest.raises(BadArguments):
        service.call_tool("act", {"steps": [{"tool": "key", "args": {"combo": "enter"}}] * 21})
