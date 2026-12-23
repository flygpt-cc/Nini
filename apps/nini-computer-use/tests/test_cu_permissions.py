"""Permission handling: tools/list stays usable, tools/call fails with structure."""

from __future__ import annotations

import io
import json

from nini_computer_use.errors import ACCESSIBILITY_DEEPLINK, SCREEN_RECORDING_DEEPLINK
from nini_computer_use.helper import HelperClient
from nini_computer_use.permissions import PermissionProbe
from nini_computer_use.server import McpServer
from nini_computer_use.tools import ComputerUseService


def error_of(result: dict) -> dict:
    assert result["isError"] is True
    return result["structuredContent"]["error"]


def test_tools_list_works_without_any_permission(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "denied")
    names = [tool["name"] for tool in service.list_tools()]
    assert "screenshot" in names and len(names) == 17

    stdin = io.BytesIO(
        (json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}) + "\n").encode()
    )
    stdout = io.BytesIO()
    McpServer(service, stdin=stdin, stdout=stdout).serve_forever()
    response = json.loads(stdout.getvalue().decode())
    assert len(response["result"]["tools"]) == 17


def test_click_without_accessibility_returns_permission_denied_with_deeplink(
    service, monkeypatch
) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "denied")
    error = error_of(service.call_tool("click", {"x": 1, "y": 2}))
    assert error["code"] == "permission_denied"
    # Only what `click` actually needs — not "Screen Recording is also off".
    assert error["data"]["missing"] == ["accessibility"]
    assert ACCESSIBILITY_DEEPLINK in error["deeplinks"]
    assert "deeplink" in error["hint"]


def test_permission_denied_hint_names_the_host_app(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "denied")
    error = error_of(service.call_tool("click", {"x": 1, "y": 2}))
    # The fake helper reports Terminal as the GUI host TCC will blame.
    assert "Terminal" in error["hint"]
    assert error["data"]["host"]["name"] == "Terminal"


def test_permission_denied_hint_without_gui_host(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "denied")
    monkeypatch.setenv("FAKE_HELPER_HOST_NAME", "")
    error = error_of(service.call_tool("click", {"x": 1, "y": 2}))
    assert "no GUI" in error["hint"]
    assert "Terminal or Nini app" in error["hint"]


def test_screenshot_without_screen_recording_names_that_permission(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "accessibility")
    error = error_of(service.call_tool("screenshot", {}))
    assert error["code"] == "permission_denied"
    assert error["data"]["missing"] == ["screen_recording"]
    assert error["deeplinks"] == [SCREEN_RECORDING_DEEPLINK]


def test_input_tools_do_not_require_screen_recording(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "accessibility")
    result = service.call_tool("key", {"combo": "esc"})
    assert result["isError"] is False


def test_probe_is_cached_between_calls(service, fake_helper) -> None:
    service.call_tool("click", {"x": 1, "y": 1})
    service.call_tool("click", {"x": 2, "y": 2})
    assert fake_helper.commands().count("permissions") == 1


def test_probe_bypass_turns_preflight_into_a_hint(service, monkeypatch) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "denied")
    monkeypatch.setenv("NINI_CU_SKIP_PERMISSION_PRECHECK", "1")
    result = service.call_tool("click", {"x": 5, "y": 6})
    assert result["isError"] is False
    assert result["structuredContent"]["x"] == 5


def test_missing_helper_reports_helper_unavailable_not_permission_denied(
    nini_home, monkeypatch
) -> None:
    monkeypatch.setenv("NINI_CU_HELPER", str(nini_home / "nope" / "nini-cu"))
    service = ComputerUseService()
    error = error_of(service.call_tool("click", {"x": 1, "y": 1}))
    assert error["code"] == "helper_unavailable"


def test_unbuildable_helper_reports_helper_unavailable(nini_home, monkeypatch) -> None:
    monkeypatch.delenv("NINI_CU_HELPER", raising=False)
    monkeypatch.setenv("NINI_CU_SWIFTC", str(nini_home / "no-swiftc"))
    service = ComputerUseService()
    error = error_of(service.call_tool("mouse_move", {"x": 1, "y": 1}))
    assert error["code"] == "helper_unavailable"
    assert "xcode" in json.dumps(error).lower() or "swiftc" in json.dumps(error).lower()


def test_permission_snapshot_payload_is_stable(service) -> None:
    payload = service.probe.snapshot(refresh=True).to_payload()
    assert payload["granted"] is True
    assert payload["missing"] == []
    assert "deeplinks" not in payload


def test_permission_snapshot_payload_includes_host_identity(service) -> None:
    payload = service.probe.snapshot(refresh=True).to_payload()
    assert payload["host"]["name"] == "Terminal"
    assert payload["host"]["bundle_id"] == "com.apple.Terminal"
    assert payload["chain"] == [payload["host"]]


def test_probe_returns_unavailable_snapshot_instead_of_raising(nini_home, monkeypatch) -> None:
    monkeypatch.setenv("NINI_CU_HELPER", str(nini_home / "missing-binary"))
    probe = PermissionProbe(HelperClient())
    snapshot = probe.snapshot()
    assert snapshot.available is False
    assert snapshot.error
    assert snapshot.to_payload()["available"] is False
