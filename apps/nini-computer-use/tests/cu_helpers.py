"""Shared assertions for computer-use tests."""

from __future__ import annotations

import stat
from pathlib import Path


def assert_private_file(path: Path) -> None:
    mode = stat.S_IMODE(path.stat().st_mode)
    assert mode == 0o600, f"{path} must be 0600, got {oct(mode)}"


def png_size(data: bytes) -> tuple[int, int]:
    """Read width/height straight from the PNG IHDR chunk."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    width, height = int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    return width, height
