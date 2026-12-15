"""T1158/T1292: the three-ends e2e harness probes `GET /turn`, not force-idle.

`Harness.free()` used to POST `/force-idle` as a read probe (a write endpoint);
the read-only contract §28.7 endpoint replaced it. These tests drive the real
method against a fake `http_json` so the probe URL and its three-state gate stay
pinned.
"""

from __future__ import annotations

import asyncio
import importlib.util
from pathlib import Path
from typing import Any

import pytest


def _load_harness_module():
    script = Path(__file__).resolve().parents[3] / "scripts" / "e2e_three_ends.py"
    spec = importlib.util.spec_from_file_location("e2e_three_ends_t1292", script)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_free_waits_on_the_read_only_turn_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    module = _load_harness_module()
    calls: list[tuple[str, Any, str]] = []
    replies = [
        (200, {"running": True, "closing": True, "since_ms": 5}),
        (200, {"running": False, "closing": False, "since_ms": 0}),
    ]

    def fake_http_json(url: str, data: Any = None, token: str | None = None):
        calls.append((url, data, token or ""))
        return (
            replies.pop(0)
            if replies
            else (200, {"running": False, "closing": False, "since_ms": 0})
        )

    monkeypatch.setattr(module, "http_json", fake_http_json)
    result = asyncio.run(module.Harness(False).free("http://api", "tok", "ses_1"))
    assert result is True
    assert [call[0] for call in calls] == [
        "http://api/api/sessions/ses_1/turn",
        "http://api/api/sessions/ses_1/turn",
    ]
    assert all(call[1] is None for call in calls), "the turn probe must be a GET, not a write"
    assert all(call[2] == "tok" for call in calls)


def test_free_reports_an_unknown_session_instead_of_spinning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _load_harness_module()
    monkeypatch.setattr(
        module, "http_json", lambda url, data=None, token=None: (404, {"code": "not_found"})
    )
    with pytest.raises(AssertionError, match="unknown session"):
        asyncio.run(module.Harness(False).free("http://api", "tok", "ses_missing"))


def test_free_does_not_use_force_idle_anywhere() -> None:
    script = Path(__file__).resolve().parents[3] / "scripts" / "e2e_three_ends.py"
    source = script.read_text(encoding="utf-8")
    assert "'/force-idle'" not in source and "/force-idle" not in source
