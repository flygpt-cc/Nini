"""Benchmark `GET /api/files/search` on a synthetic (or real) workspace.

    uv run python apps/nini-service/scripts/bench_files_search.py
    uv run python apps/nini-service/scripts/bench_files_search.py --root <repo> --files 0

Default: build a temp tree of 100_000 files spread over 2_000 directories with a
realistic extension mix, then time the first search (cold: walk + index) and the
following ones (warm: cache hit) for a handful of queries — the same call the
web/mobile composer makes 150 ms after the user types `@`.

Exit code 0 only if the cold query stays under the 200 ms budget.
"""

from __future__ import annotations

import argparse
import shutil
import statistics
import sys
import tempfile
import time
from pathlib import Path

from nini_service.files import FileService

BUDGET_MS = 200.0
QUERIES = ("composer", "src/ind", "mkr", "Button.t", "z", "zzz_no_such_file")
EXTENSIONS = (".ts", ".tsx", ".py", ".md", ".json", ".rs", ".css")


def build_tree(root: Path, total: int, dirs: int) -> None:
    per_dir = max(1, total // dirs)
    for index in range(dirs):
        directory = root / f"pkg{index // 20}" / f"mod{index % 20}" / f"dir{index}"
        directory.mkdir(parents=True, exist_ok=True)
        for number in range(per_dir):
            name = f"file{number}{EXTENSIONS[(index + number) % len(EXTENSIONS)]}"
            (directory / name).write_text("x", encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=None, help="measure an existing tree instead")
    parser.add_argument("--files", type=int, default=100_000)
    parser.add_argument("--dirs", type=int, default=2_000)
    args = parser.parse_args(argv)

    temp: Path | None = None
    if args.root:
        root = Path(args.root).expanduser().resolve()
    else:
        temp = Path(tempfile.mkdtemp(prefix="nini-search-bench-"))
        root = temp / "workspace"
        root.mkdir()
        started = time.perf_counter()
        build_tree(root, args.files, args.dirs)
        print(f"built {args.files} files under {root} in {time.perf_counter() - started:.1f}s")

    try:
        service = FileService(root)
        walk_started = time.perf_counter()
        index = service._search_index()
        walk_ms = (time.perf_counter() - walk_started) * 1000
        print(f"index: {len(index)} entries, walk {walk_ms:.1f} ms")

        worst = 0.0
        for query in QUERIES:
            service._index_at = 0.0  # force the cold path (walk + rank)
            cold = []
            for _ in range(3):
                started = time.perf_counter()
                items = service.search(query, limit=20)["items"]
                cold.append((time.perf_counter() - started) * 1000)
            hot = []
            for _ in range(20):
                started = time.perf_counter()
                service.search(query, limit=20)
                hot.append((time.perf_counter() - started) * 1000)
            worst = max(worst, statistics.median(cold))
            print(
                f"q={query!r:<18} cold={statistics.median(cold):7.1f} ms "
                f"(max {max(cold):7.1f})  warm={statistics.median(hot):5.2f} ms  "
                f"results={len(items)}"
            )
        print(f"\nworst cold median {worst:.1f} ms (budget {BUDGET_MS:.0f} ms)")
        return 0 if worst < BUDGET_MS else 1
    finally:
        if temp is not None:
            shutil.rmtree(temp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
