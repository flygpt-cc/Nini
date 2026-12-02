"""Audit log: every call, private permissions, truncation, never fatal."""

from __future__ import annotations

import json
import stat

import pytest
from nini_computer_use.audit import SUMMARY_LIMIT, AuditLog, summarize_arguments
from nini_computer_use.errors import BadArguments


def read_records(path) -> list[dict]:
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def test_audit_file_is_0600_in_a_0700_directory(service, nini_home) -> None:
    service.call_tool("screenshot", {})
    log = nini_home / "computer-use" / "audit.jsonl"
    assert stat.S_IMODE(log.stat().st_mode) == 0o600
    assert stat.S_IMODE(log.parent.stat().st_mode) == 0o700


def test_success_and_failure_records_carry_code_and_duration(service, nini_home) -> None:
    service.call_tool("mouse_move", {"x": 1, "y": 2})
    with pytest.raises(BadArguments):
        service.call_tool("mouse_move", {"x": "bad", "y": 2})
    records = read_records(nini_home / "computer-use" / "audit.jsonl")
    assert len(records) == 2
    ok, bad = records
    assert ok["tool"] == "mouse_move" and ok["ok"] is True
    assert ok["ts"].endswith("Z") and isinstance(ok["duration_ms"], int)
    assert bad["ok"] is False and bad["code"] == "bad_arguments"


def test_records_are_ndjson_one_line_per_call(service, nini_home) -> None:
    for _ in range(5):
        service.call_tool("scroll", {"dy": 10})
    text = (nini_home / "computer-use" / "audit.jsonl").read_text()
    assert len(text.strip().splitlines()) == 5


def test_text_is_truncated_to_200_chars_with_size_kept(service, nini_home) -> None:
    text = "あ" * 350
    service.call_tool("type_text", {"text": text})
    record = read_records(nini_home / "computer-use" / "audit.jsonl")[0]
    entry = record["args"]["text"]
    assert len(entry["text"]) == SUMMARY_LIMIT
    assert entry["chars"] == 350
    assert entry["truncated"] is True
    assert text not in json.dumps(record)


def test_summarize_arguments_handles_nested_and_long_strings() -> None:
    summary = summarize_arguments(
        {"from": {"x": 1, "y": 2}, "combo": "c" * 500, "n": 3, "flag": True}
    )
    assert summary["from"] == {"x": 1, "y": 2}
    assert summary["combo"].endswith("…")
    assert summary["n"] == 3 and summary["flag"] is True


def test_unwritable_audit_path_does_not_break_the_call(service_factory, tmp_path) -> None:
    blocker = tmp_path / "blocker"
    blocker.write_text("not a directory")
    log = AuditLog(blocker / "audit.jsonl")
    service = service_factory(audit=log)
    result = service.call_tool("mouse_move", {"x": 1, "y": 1})
    assert result["isError"] is False
    assert log.tail() == []


def test_tail_skips_malformed_lines(tmp_path) -> None:
    path = tmp_path / "audit.jsonl"
    path.write_text('{"ok": true}\nnot json\n{"ok": false}\n')
    assert len(AuditLog(path).tail(10)) == 2
    assert AuditLog(tmp_path / "absent.jsonl").tail() == []
