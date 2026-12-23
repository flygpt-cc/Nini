"""The entrypoint's human-facing modes (--version / --info / --doctor)."""

from __future__ import annotations

import json

import pytest
from nini_computer_use import __version__
from nini_computer_use.__main__ import main


def test_version_prints_the_package_version(capsys) -> None:
    assert main(["--version"]) == 0
    assert capsys.readouterr().out.strip() == __version__


def test_info_is_machine_readable_and_lists_tools(capsys, service, fake_helper) -> None:
    assert main(["--info"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["server"]["name"] == "nini-computer-use"
    assert len(payload["tools"]) == 17
    assert payload["helper"]["mock"] is True
    assert payload["permissions"]["granted"] is True


def test_doctor_exits_zero_when_permissions_are_granted(capsys, service, fake_helper) -> None:
    assert main(["--doctor"]) == 0
    out = capsys.readouterr().out
    assert "granted" in out and "MISSING" not in out


def test_doctor_exits_one_and_prints_deeplinks_when_permissions_are_missing(
    capsys, service, fake_helper, monkeypatch
) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "denied")
    assert main(["--doctor"]) == 1
    out = capsys.readouterr().out
    assert "Privacy_Accessibility" in out and "Privacy_ScreenCapture" in out


def test_doctor_names_the_host_app_tcc_will_blame(
    capsys, service, fake_helper, monkeypatch
) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "denied")
    assert main(["--doctor"]) == 1
    out = capsys.readouterr().out
    assert "TCC attributes to" in out and "Terminal" in out


def test_doctor_warns_when_host_has_no_gui_identity(
    capsys, service, fake_helper, monkeypatch
) -> None:
    monkeypatch.setenv("FAKE_HELPER_PERMISSIONS", "denied")
    monkeypatch.setenv("FAKE_HELPER_HOST_NAME", "")
    assert main(["--doctor"]) == 1
    out = capsys.readouterr().out
    assert "no GUI app detected" in out
    assert "authorized Terminal or Nini app" in out


@pytest.mark.parametrize("flag", ["--no-precompile", "--verbose"])
def test_stdin_eof_shuts_down_cleanly(flag, monkeypatch, fake_helper) -> None:
    import io
    import sys
    import types

    monkeypatch.setattr(sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO(b"")))
    assert main([flag]) == 0
