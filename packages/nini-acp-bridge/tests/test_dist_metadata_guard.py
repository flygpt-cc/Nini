"""T1070 — the built-artifact guard: a README conflict marker cannot ship.

``README.md`` becomes the wheel's ``METADATA`` ``Description`` and the sdist's
``PKG-INFO``. The source-tree CI guard cannot catch a bad artifact built before
the tree was fixed, so this script scans the distributions themselves.
"""

from __future__ import annotations

import io
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

GUARD = Path(__file__).resolve().parents[1] / "scripts" / "check_dist_metadata.py"


def _run(*targets: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(GUARD), *(str(target) for target in targets)],
        capture_output=True,
        text=True,
        check=False,
    )


def _wheel(path: Path, description: str) -> Path:
    metadata = "Metadata-Version: 2.1\nName: demo\nVersion: 0.1.0\n\n" + description
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("demo-0.1.0.dist-info/METADATA", metadata)
    return path


def _sdist(path: Path, description: str) -> Path:
    payload = ("Metadata-Version: 2.1\nName: demo\nVersion: 0.1.0\n\n" + description).encode()
    info = tarfile.TarInfo("demo-0.1.0/PKG-INFO")
    info.size = len(payload)
    with tarfile.open(path, "w:gz") as archive:
        archive.addfile(info, io.BytesIO(payload))
    return path


def test_clean_wheel_and_sdist_pass(tmp_path: Path) -> None:
    wheel = _wheel(tmp_path / "demo-0.1.0-py3-none-any.whl", "# demo\n\nSetext\n=======\n")
    sdist = _sdist(tmp_path / "demo-0.1.0.tar.gz", "# demo\n\nA bare ==== is not a marker.\n")

    result = _run(wheel, sdist)

    assert result.returncode == 0, result.stderr
    assert "checked 2 distributions (2 metadata files): no conflict markers" in result.stdout


def test_a_marker_in_wheel_metadata_fails(tmp_path: Path) -> None:
    wheel = _wheel(
        tmp_path / "demo-0.1.0-py3-none-any.whl",
        "# demo\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat/x\n",
    )

    result = _run(wheel)

    assert result.returncode == 1
    assert "unresolved merge conflict markers" in result.stderr
    assert "METADATA" in result.stderr
    assert "<<<<<<< HEAD" in result.stderr
    assert ">>>>>>> feat/x" in result.stderr


def test_a_marker_in_sdist_pkg_info_fails(tmp_path: Path) -> None:
    sdist = _sdist(tmp_path / "demo-0.1.0.tar.gz", "# demo\n>>>>>>> feat/agent-no-local-store\n")

    result = _run(sdist)

    assert result.returncode == 1
    assert "PKG-INFO" in result.stderr
    assert ">>>>>>> feat/agent-no-local-store" in result.stderr


def test_an_empty_directory_is_not_a_silent_pass(tmp_path: Path) -> None:
    result = _run(tmp_path)

    assert result.returncode == 1
    assert "no .whl/.tar.gz distributions" in result.stderr
