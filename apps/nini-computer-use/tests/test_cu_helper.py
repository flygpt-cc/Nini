"""Helper lifecycle: compile-once, staleness, failure translation.

The Swift toolchain is faked with a shell script that writes the expected binary,
so these tests stay fast and machine-independent; ``scripts/smoke.py`` is what
compiles the real thing.
"""

from __future__ import annotations

import os
import stat
from pathlib import Path

import pytest
from nini_computer_use.errors import HelperFailed, HelperUnavailable, PermissionDenied
from nini_computer_use.helper import HelperClient, parse_payload, translate_error
from nini_computer_use.paths import DEFAULT_SWIFT_SOURCE

FAKE_SWIFTC = """#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
printf '#!/bin/sh\\\\nexit 0\\\\n' > "$out"
exit 0
"""


def make_env(tmp_path: Path, sources: Path, compiler: Path | None = None) -> dict[str, str]:
    env = {
        "NINI_CU_DIR": str(tmp_path / "cu"),
        "NINI_CU_SWIFT_SRC": str(sources),
        "PATH": str(tmp_path / "empty-bin"),
    }
    if compiler is not None:
        env["NINI_CU_SWIFTC"] = str(compiler)
    return env


def write_script(path: Path, body: str) -> Path:
    path.write_text(body, encoding="utf-8")
    path.chmod(0o755)
    return path


def test_parse_payload_takes_the_last_json_line_and_ignores_noise() -> None:
    assert parse_payload('{"ok": true}\nwarning: hi\n') == {"ok": True}
    assert parse_payload('{"a": 1}\n{"b": 2}\n') == {"b": 2}
    assert parse_payload("not json\n") is None
    assert parse_payload("") is None


def test_translate_error_maps_permission_denied_to_deeplinks() -> None:
    error = translate_error(
        {"ok": False, "error": {"code": "permission_denied", "message": "nope"}}, exit_code=3
    )
    assert isinstance(error, PermissionDenied)
    assert len(error.deeplinks) == 2
    assert error.payload()["data"]["exit_code"] == 3


def test_translate_error_keeps_unknown_codes_as_helper_failed() -> None:
    error = translate_error({"ok": False, "error": {"code": "capture_failed", "message": "boom"}})
    assert isinstance(error, HelperFailed)
    assert error.code == "capture_failed"


def test_builds_once_then_reuses_the_binary(tmp_path) -> None:
    source = tmp_path / "main.swift"
    source.write_text("// fake", encoding="utf-8")
    compiler = write_script(tmp_path / "swiftc", FAKE_SWIFTC)
    client = HelperClient(environ=make_env(tmp_path, source, compiler))

    binary = client.ensure()
    assert binary == tmp_path / "cu" / "bin" / "nini-cu"
    assert binary.is_file()
    assert stat.S_IMODE(binary.stat().st_mode) == 0o755
    assert client.build_count == 1

    client.ensure()
    assert client.build_count == 1, "a second ensure must not rebuild"


def test_rebuilds_when_the_source_is_newer(tmp_path) -> None:
    source = tmp_path / "main.swift"
    source.write_text("// fake", encoding="utf-8")
    compiler = write_script(tmp_path / "swiftc", FAKE_SWIFTC)
    client = HelperClient(environ=make_env(tmp_path, source, compiler))
    client.ensure()
    future = source.stat().st_mtime + 60
    os.utime(source, (future, future))
    client.ensure()
    assert client.build_count == 2


def test_missing_swiftc_explains_the_xcode_requirement(tmp_path) -> None:
    source = tmp_path / "main.swift"
    source.write_text("// fake", encoding="utf-8")
    client = HelperClient(environ=make_env(tmp_path, source))
    with pytest.raises(HelperUnavailable) as excinfo:
        client.ensure()
    assert "xcode" in str(excinfo.value).lower()


def test_failed_compile_surfaces_the_compiler_output(tmp_path) -> None:
    source = tmp_path / "main.swift"
    source.write_text("// fake", encoding="utf-8")
    compiler = write_script(
        tmp_path / "swiftc", "#!/bin/sh\necho 'main.swift:1: error: bad' >&2\nexit 1\n"
    )
    client = HelperClient(environ=make_env(tmp_path, source, compiler))
    with pytest.raises(HelperUnavailable) as excinfo:
        client.ensure()
    assert "swiftc failed" in str(excinfo.value)
    assert "error: bad" in excinfo.value.data["stderr"]


def test_missing_source_is_helper_unavailable(tmp_path) -> None:
    compiler = write_script(tmp_path / "swiftc", FAKE_SWIFTC)
    client = HelperClient(environ=make_env(tmp_path, tmp_path / "absent.swift", compiler))
    with pytest.raises(HelperUnavailable):
        client.ensure()


def test_helper_without_json_is_a_helper_failure(tmp_path, monkeypatch) -> None:
    helper = write_script(tmp_path / "cu", "#!/bin/sh\necho 'no json here' >&2\nexit 2\n")
    monkeypatch.setenv("NINI_CU_HELPER", str(helper))
    client = HelperClient()
    with pytest.raises(HelperFailed, match="no JSON"):
        client.call("permissions")


def test_helper_error_payload_is_translated(tmp_path, monkeypatch) -> None:
    helper = write_script(
        tmp_path / "cu",
        "#!/bin/sh\n"
        'echo \'{"ok": false, "error": {"code": "permission_denied", "message": "denied"}}\'\n'
        "exit 3\n",
    )
    monkeypatch.setenv("NINI_CU_HELPER", str(helper))
    with pytest.raises(PermissionDenied):
        HelperClient().call("permissions")


def test_default_source_path_points_at_the_bundled_swift_file() -> None:
    assert DEFAULT_SWIFT_SOURCE.is_file(), f"missing native helper source: {DEFAULT_SWIFT_SOURCE}"
    assert DEFAULT_SWIFT_SOURCE.name == "main.swift"


def test_real_swift_source_is_not_trivially_broken() -> None:
    """Cheap guard: the file we ship must still look like the CGEvent helper."""
    text = DEFAULT_SWIFT_SOURCE.read_text(encoding="utf-8")
    for anchor in (
        "AXIsProcessTrusted",
        "CGPreflightScreenCaptureAccess",
        "screencapture",
        "CGEvent",
    ):
        assert anchor in text, f"native/main.swift lost {anchor}"
