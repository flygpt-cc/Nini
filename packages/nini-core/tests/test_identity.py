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


def _fake_os_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    """Point ``Path.home()`` at a temp dir without touching the real ~/.nini."""
    home = tmp_path / "os-user-home"
    home.mkdir()
    monkeypatch.setattr(identity.Path, "home", classmethod(lambda cls: home))
    return home


def _write_legacy_identity(path: Path, user_id: str, created_at: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "user_id": user_id,
                "platform": "test-platform",
                "platform_source": "env",
                "created_at": created_at,
            }
        ),
        encoding="utf-8",
    )


def test_two_nini_homes_share_one_global_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    os_home = _fake_os_home(monkeypatch, tmp_path)
    monkeypatch.delenv("NINI_IDENTITY_FILE", raising=False)
    monkeypatch.setenv("NINI_PLATFORM_ID", "global-platform")
    monkeypatch.setenv("NINI_USERNAME", "global-user")

    monkeypatch.setenv("NINI_HOME", str(tmp_path / "a"))
    first = identity.load_identity()
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "b"))
    second = identity.load_identity()

    expected_path = os_home / ".nini" / "identity.json"
    assert first.cache_path == expected_path
    assert second.cache_path == expected_path
    assert (
        first.user_id
        == second.user_id
        == identity.compute_user_id("global-platform", "global-user")
    )
    expected_path.unlink()
    assert identity.load_identity().user_id == first.user_id


def test_legacy_per_home_identity_is_migrated_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    os_home = _fake_os_home(monkeypatch, tmp_path)
    monkeypatch.delenv("NINI_IDENTITY_FILE", raising=False)
    monkeypatch.setenv("NINI_PLATFORM_ID", "migrate-platform")
    monkeypatch.setenv("NINI_USERNAME", "migrate-user")
    expected = identity.compute_user_id("migrate-platform", "migrate-user")
    global_path = os_home / ".nini" / "identity.json"
    legacy_a = tmp_path / "a" / "identity.json"
    _write_legacy_identity(legacy_a, expected, "2020-01-01T00:00:00+00:00")

    monkeypatch.setenv("NINI_HOME", str(tmp_path / "a"))
    migrated = identity.load_identity()
    assert migrated.user_id == expected
    assert migrated.migrated_from == legacy_a
    assert migrated.created_at == "2020-01-01T00:00:00+00:00", "the old document is copied"
    assert global_path.is_file()
    assert legacy_a.is_file(), "migration copies, never deletes the old file"

    monkeypatch.setenv("NINI_HOME", str(tmp_path / "b"))
    other_home = identity.load_identity()
    assert other_home.user_id == expected
    assert other_home.migrated_from is None, "only one migration happens"


def test_existing_global_identity_wins_over_legacy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    os_home = _fake_os_home(monkeypatch, tmp_path)
    monkeypatch.delenv("NINI_IDENTITY_FILE", raising=False)
    monkeypatch.setenv("NINI_PLATFORM_ID", "global-wins-platform")
    monkeypatch.setenv("NINI_USERNAME", "global-wins-user")
    expected = identity.compute_user_id("global-wins-platform", "global-wins-user")
    global_path = os_home / ".nini" / "identity.json"
    _write_legacy_identity(global_path, expected, "2019-01-01T00:00:00+00:00")

    legacy = tmp_path / "workspace" / "identity.json"
    _write_legacy_identity(legacy, "u_legacyoldid", "2018-01-01T00:00:00+00:00")
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "workspace"))

    loaded = identity.load_identity()
    assert loaded.user_id == expected
    assert loaded.migrated_from is None
    assert json.loads(legacy.read_text(encoding="utf-8"))["user_id"] == "u_legacyoldid"


def test_identity_file_override_still_wins_and_skips_migration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fake_os_home(monkeypatch, tmp_path)
    monkeypatch.setenv("NINI_PLATFORM_ID", "override-platform")
    monkeypatch.setenv("NINI_USERNAME", "override-user")
    override = tmp_path / "explicit" / "identity.json"
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(override))
    legacy = tmp_path / "workspace" / "identity.json"
    expected = identity.compute_user_id("override-platform", "override-user")
    _write_legacy_identity(legacy, expected, "2018-01-01T00:00:00+00:00")
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "workspace"))

    loaded = identity.load_identity()
    assert loaded.cache_path == override
    assert loaded.user_id == expected
    assert loaded.migrated_from is None
    assert override.is_file()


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
