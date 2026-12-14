#!/usr/bin/env python3
"""Fail if a built distribution's metadata carries an unresolved conflict marker.

T1070. ``README.md`` is not "just docs" for a Python package: hatchling copies
it verbatim into the wheel's ``METADATA`` ``Description`` field (and the
sdist's ``PKG-INFO``), so a committed merge conflict becomes the package's
public description. The source-tree CI guard (``.github/workflows/ci.yml``) only
protects the tree; this scans what is actually published.

Usage::

    python check_dist_metadata.py <dist-dir-or-file> [...]

Matches the same markers as the CI source scan: ``<<<<<<< ``, ``||||||| `` and
``>>>>>>> `` at column 0 with a trailing space. A bare ``=======`` is not
matched (it is a valid Markdown setext underline).

Exit codes: 0 clean, 1 a marker was found (or no distribution was given).
"""

from __future__ import annotations

import re
import sys
import tarfile
import zipfile
from collections.abc import Iterator
from pathlib import Path

MARKER_RE = re.compile(r"^(<<<<<<<|\|\|\|\|\|\|\||>>>>>>>) ", re.MULTILINE)
METADATA_NAME = "METADATA"
PKG_INFO_NAME = "PKG-INFO"


def _distributions(targets: list[str]) -> Iterator[Path]:
    for raw in targets:
        path = Path(raw)
        if path.is_dir():
            for candidate in sorted(path.iterdir()):
                name = candidate.name
                if not candidate.is_file():
                    continue
                if name.endswith("-bundle.tar.gz"):
                    continue  # installer bundle, not a Python distribution
                if name.endswith(".whl") or name.endswith(".tar.gz"):
                    yield candidate
        elif path.is_file():
            yield path
        else:
            raise FileNotFoundError(path)


def _scan_text(label: str, text: str) -> list[str]:
    hits: list[str] = []
    for number, line in enumerate(text.splitlines(), start=1):
        if MARKER_RE.match(line):
            hits.append(f"{label}:{number}:{line}")
    return hits


def _scan_wheel(path: Path) -> tuple[int, list[str]]:
    hits: list[str] = []
    scanned = 0
    with zipfile.ZipFile(path) as archive:
        for member in archive.namelist():
            if member.rsplit("/", 1)[-1] != METADATA_NAME:
                continue
            scanned += 1
            text = archive.read(member).decode("utf-8", "replace")
            hits.extend(_scan_text(f"{path.name}:{member}", text))
    return scanned, hits


def _scan_sdist(path: Path) -> tuple[int, list[str]]:
    hits: list[str] = []
    scanned = 0
    with tarfile.open(path, "r:*") as archive:
        for member in archive.getmembers():
            if not member.isfile() or member.name.rsplit("/", 1)[-1] != PKG_INFO_NAME:
                continue
            extracted = archive.extractfile(member)
            if extracted is None:
                continue
            scanned += 1
            text = extracted.read().decode("utf-8", "replace")
            hits.extend(_scan_text(f"{path.name}:{member.name}", text))
    return scanned, hits


def scan(paths: list[Path]) -> tuple[int, list[str]]:
    scanned = 0
    hits: list[str] = []
    for path in paths:
        if path.name.endswith(".whl"):
            count, found = _scan_wheel(path)
        else:
            count, found = _scan_sdist(path)
        scanned += count
        hits.extend(found)
    return scanned, hits


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: check_dist_metadata.py <dist-dir-or-file> [...]", file=sys.stderr)
        return 1
    try:
        dists = list(_distributions(argv))
    except FileNotFoundError as exc:
        print(f"check_dist_metadata: no such path: {exc}", file=sys.stderr)
        return 1
    if not dists:
        print(f"check_dist_metadata: no .whl/.tar.gz distributions in {argv}", file=sys.stderr)
        return 1
    scanned, hits = scan(dists)
    if hits:
        print("unresolved merge conflict markers found in distribution metadata:", file=sys.stderr)
        for hit in hits:
            print(f"  {hit}", file=sys.stderr)
        print(
            "Resolve README.md (metadata Description is copied from it), then rebuild.",
            file=sys.stderr,
        )
        return 1
    print(f"checked {len(dists)} distributions ({scanned} metadata files): no conflict markers")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
