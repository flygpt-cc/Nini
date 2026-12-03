"""Machine identity: formula, cache, privacy, overrides and concurrency."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest
from nini_core import identity


def _use_overrides(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    platform_id: str = "TEST-PLATFORM-UUID-9f3a",
    username: str = "alice-test-user",
) -> Path:
    target = tmp_path / "home" / "identity.json"
    monkeypatch.setenv("NINI_PLATFORM_ID", platform_id)
    monkeypatch.setenv("NINI_USERNAME", username)
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(target))
    return target


def test_user_id_is_stable_across_calls_and_cache_reset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = _use_overrides(monkeypatch, tmp_path)

    first = identity.load_identity()
    second = identity.load_identity()
    assert first.user_id == second.user_id
    assert first.changed is False and second.changed is False
    assert first.created_at == second.created_at, "created_at is created once"

    target.unlink()
    recreated = identity.load_identity()
    assert recreated.user_id == first.user_id
    assert recreated.changed is False, "a first run is not a change event"


def test_platform_or_username_change_yields_new_id_and_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_overrides(monkeypatch, tmp_path)
    original = identity.load_identity()

    monkeypatch.setenv("NINI_PLATFORM_ID", "TEST-PLATFORM-UUID-other")
    changed_platform = identity.load_identity()
    assert changed_platform.user_id != original.user_id
    assert changed_platform.changed is True
    assert changed_platform.previous == original.user_id

    monkeypatch.setenv("NINI_USERNAME", "bob-test-user")
    changed_user = identity.load_identity()
    assert changed_user.user_id != changed_platform.user_id
    assert changed_user.changed is True
    assert changed_user.previous == changed_platform.user_id

    assert identity.load_identity().changed is False, "a stable identity stops changing"


def test_identity_file_is_0600_and_never_stores_raw_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = _use_overrides(
        monkeypatch,
        tmp_path,
        platform_id="RAW-UUID-MUST-NOT-LEAK-123456",
        username="raw-username-must-not-leak",
    )
    result = identity.load_identity()

    if os.name == "posix":
        assert stat.S_IMODE(target.stat().st_mode) == 0o600

    body = target.read_text(encoding="utf-8")
    assert "RAW-UUID-MUST-NOT-LEAK-123456" not in body
    assert "raw-username-must-not-leak" not in body

    payload = json.loads(body)
    assert set(payload) == {"version", "user_id", "platform", "platform_source", "created_at"}
    assert payload["version"] == 1
    assert payload["user_id"] == result.user_id
    assert payload["platform"] is not None


def test_cache_mode_is_tightened_back_to_0600(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = _use_overrides(monkeypatch, tmp_path)
    original = identity.load_identity()
    if os.name != "posix":
        pytest.skip("POSIX file modes only")
    os.chmod(target, 0o644)
    again = identity.load_identity()
    assert again.user_id == original.user_id
    assert stat.S_IMODE(target.stat().st_mode) == 0o600


def test_user_id_shape_matches_the_documented_formula() -> None:
    platform_value, username = "some-platform-id", "some-user"
    expected_digest = hashlib.sha256(
        b"nini-user-v1\0" + platform_value.encode() + b"\0" + username.encode()
    ).digest()
    expected = "u_" + base64.b32encode(expected_digest).decode().lower()[:26]

    computed = identity.compute_user_id(platform_value, username)
    assert computed == expected
    assert computed.startswith("u_")
    assert len(computed) == 28
    assert identity.compute_user_id(platform_value, username) == computed
    assert identity.compute_user_id(platform_value, "other-user") != computed
    # base32 lower-case alphabet, no padding, no base64url '-'/'_'.
    assert set(computed[2:]) <= set("abcdefghijklmnopqrstuvwxyz234567")


def test_platform_command_failure_falls_back_and_stays_stable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("NINI_PLATFORM_ID", raising=False)
    monkeypatch.setenv("NINI_USERNAME", "fallback-user")
    target = tmp_path / "identity.json"
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(target))
    monkeypatch.setattr(identity, "_raw_platform_id", lambda: (None, "unavailable"))

    value, source = identity.platform_fingerprint()
    assert source == identity.SOURCE_FALLBACK
    assert value
    assert identity.platform_fingerprint() == (value, source)

    first = identity.load_identity()
    second = identity.load_identity()
    assert first.platform_source == identity.SOURCE_FALLBACK
    assert first.user_id == second.user_id


def test_cache_is_replaced_when_it_is_not_valid_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = _use_overrides(monkeypatch, tmp_path)
    target.parent.mkdir(parents=True)
    target.write_text("{not json", encoding="utf-8")

    result = identity.load_identity()
    payload = json.loads(target.read_text(encoding="utf-8"))
    assert payload["user_id"] == result.user_id
    assert result.changed is False


def test_an_unwritable_cache_does_not_block_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    blocker = tmp_path / "blocker"
    blocker.write_text("not a directory", encoding="utf-8")
    monkeypatch.setenv("NINI_PLATFORM_ID", "unwritable-platform")
    monkeypatch.setenv("NINI_USERNAME", "unwritable-user")
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(blocker / "identity.json"))

    result = identity.load_identity()
    assert result.user_id.startswith("u_")
    assert result.cache_error
    assert result.user_id == identity.compute_user_id("unwritable-platform", "unwritable-user")


def test_two_processes_writing_concurrently_leave_one_valid_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = _use_overrides(monkeypatch, tmp_path)
    env = os.environ.copy()
    script = "from nini_core.identity import load_identity; print(load_identity().user_id)"
    processes = [
        subprocess.Popen(
            [sys.executable, "-c", script],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for _ in range(2)
    ]
    outputs = [process.communicate(timeout=30) for process in processes]
    expected = identity.compute_user_id("TEST-PLATFORM-UUID-9f3a", "alice-test-user")
    for process, (stdout, stderr) in zip(processes, outputs, strict=True):
        assert process.returncode == 0, stderr
        assert stdout.strip() == expected

    payload = json.loads(target.read_text(encoding="utf-8"))
    assert payload["user_id"] == expected
    if os.name == "posix":
        assert stat.S_IMODE(target.stat().st_mode) == 0o600
