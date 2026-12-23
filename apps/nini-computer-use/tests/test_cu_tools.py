"""End-to-end tool behaviour against the fake helper (no screen, no TCC)."""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path

import pytest
from cu_helpers import assert_private_file, png_size
from nini_computer_use.errors import BadArguments


def payload_of(result: dict) -> dict:
    assert result["isError"] is False
    return result["structuredContent"]


def test_screenshot_returns_image_content_saves_last_png_and_reports_size(
    service, nini_home
) -> None:
    result = service.call_tool("screenshot", {})
    assert result["isError"] is False
    meta = result["structuredContent"]
    last = nini_home / "computer-use" / "last.png"
    shot = nini_home / "computer-use" / "shots"
    path = Path(meta["path"])
    assert path.parent == shot and path.is_file()
    assert meta["last_path"] == str(last)
    assert last.is_file()
    assert last.read_bytes() == path.read_bytes()
    data = path.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    assert png_size(data) == (320, 200)
    assert meta["width"] == 320 and meta["height"] == 200
    assert meta["bytes"] == len(data)
    assert meta["sha256"] == hashlib.sha256(data).hexdigest()
    assert meta["mimeType"] == "image/png"

    image, text = result["content"]
    assert image["type"] == "image"
    assert image["mimeType"] == "image/png"
    assert base64.b64decode(image["data"]) == data
    assert json.loads(text["text"])["sha256"] == meta["sha256"]


def test_screenshot_region_is_forwarded_and_changes_dimensions(service, fake_helper) -> None:
    result = service.call_tool("screenshot", {"region": {"x": 10, "y": 20, "w": 120, "h": 80}})
    meta = result["structuredContent"]
    assert meta["width"] == 120 and meta["height"] == 80
    assert meta["region"] == [10, 20, 120, 80]
    argv = fake_helper.argv_for("screenshot")
    assert argv[argv.index("--region") + 1] == "10,20,120,80"


def test_screenshot_rejects_out_of_range_display(service) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("screenshot", {"display": 99})


def test_list_windows_reports_frontmost_and_bounds(service) -> None:
    meta = payload_of(service.call_tool("list_windows", {}))
    assert meta["count"] == 2
    assert meta["frontmost"] == "Terminal"
    first = meta["windows"][0]
    assert first["app"] == "Terminal"
    assert first["bounds"] == {"x": 0, "y": 0, "w": 1200, "h": 800}
    assert isinstance(first["pid"], int)
    assert meta["truncated"] is False


def test_mouse_move_forwards_coordinates_and_echoes_position(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("mouse_move", {"x": 640, "y": 480}))
    assert meta == {"requested": {"x": 640, "y": 480}, "position": {"x": 640, "y": 480}}
    argv = fake_helper.argv_for("move")
    assert argv[1:] == ["--x", "640", "--y", "480"]


def test_click_and_double_click_differ_only_in_count(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("click", {"x": 10, "y": 20, "button": "right"}))
    assert meta == {"x": 10, "y": 20, "button": "right", "count": 1}
    double = payload_of(service.call_tool("double_click", {"x": 30, "y": 40}))
    assert double["count"] == 2
    ck_argv = fake_helper.argv_for("click")
    assert ck_argv.index("--button") and ck_argv[ck_argv.index("--button") + 1] == "right"


def test_drag_maps_from_and_to_objects_to_helper_flags(service, fake_helper) -> None:
    meta = payload_of(
        service.call_tool(
            "drag",
            {
                "from": {"x": 1, "y": 2},
                "to": {"x": 300, "y": 400},
                "duration_ms": 500,
            },
        )
    )
    assert meta == {
        "from": {"x": 1, "y": 2},
        "to": {"x": 300, "y": 400},
        "button": "left",
        "duration_ms": 500,
    }
    argv = fake_helper.argv_for("drag")
    assert argv[1:] == [
        "--from-x",
        "1",
        "--from-y",
        "2",
        "--to-x",
        "300",
        "--to-y",
        "400",
        "--button",
        "left",
        "--duration-ms",
        "500",
    ]


def test_type_text_uses_unicode_events_for_ascii(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("type_text", {"text": "hello"}))
    assert meta["mode"] == "unicode"
    assert meta["chars"] == 5
    argv = fake_helper.argv_for("type")
    assert "--paste" not in argv
    assert argv[argv.index("--text") + 1] == "hello"


def test_type_text_uses_clipboard_paste_for_chinese(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("type_text", {"text": "你好，Nini"}))
    assert meta["mode"] == "paste"
    argv = fake_helper.argv_for("type")
    assert "--paste" in argv


def test_key_normalises_combo_and_forwards_it(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("key", {"combo": "CMD + Shift + 4"}))
    assert meta == {"combo": "cmd+shift+4", "modifiers": ["cmd", "shift"], "key": "4"}
    assert fake_helper.argv_for("key")[1:] == ["--combo", "cmd+shift+4"]


def test_key_rejects_unknown_key_before_touching_the_helper(service, fake_helper) -> None:
    with pytest.raises(BadArguments):
        service.call_tool("key", {"combo": "cmd+nosuchkey"})
    assert "key" not in fake_helper.commands()


def test_scroll_forwards_both_axes(service, fake_helper) -> None:
    meta = payload_of(service.call_tool("scroll", {"dx": -3, "dy": -120}))
    assert meta == {"dx": -3, "dy": -120}
    assert fake_helper.argv_for("scroll")[1:] == ["--dx", "-3", "--dy", "-120"]


def test_screenshot_creates_private_state_directory(service, nini_home) -> None:
    service.call_tool("screenshot", {})
    assert_private_file(nini_home / "computer-use" / "audit.jsonl")


def test_two_screenshots_do_not_overwrite_each_other(service, nini_home) -> None:
    first = payload_of(service.call_tool("screenshot", {}))
    second = payload_of(service.call_tool("screenshot", {}))
    assert first["path"] != second["path"]
    assert Path(first["path"]).is_file() and Path(second["path"]).is_file()
    last = nini_home / "computer-use" / "last.png"
    assert last.read_bytes() == Path(second["path"]).read_bytes()


def test_screenshot_asks_helper_to_downscale_instead_of_failing(service, fake_helper) -> None:
    service.call_tool("screenshot", {})
    argv = fake_helper.argv_for("screenshot")
    assert int(argv[argv.index("--max-bytes") + 1]) == 5 * 1024 * 1024
