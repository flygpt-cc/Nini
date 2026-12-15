#!/usr/bin/env python3
"""Unresolved merge-conflict marker guard for the whole tree (T1060, T1068).

Usage::

    python3 scripts/check_conflict_markers.py [ROOT]
    python3 scripts/check_conflict_markers.py --selftest

A marker in ``main`` means a merge was committed unread (docs/ACP-BRIDGE.md and
packages/nini-acp-bridge/README.md shipped one in Dec 2026); in a ``.py`` or
``.ts`` file it is a syntax error released to users.

What matches: git's own markers at column 0 with their trailing space —
``<<<<<<< <ref>``, ``>>>>>>> <ref>``, and diff3's ``||||||| <base>``.

**A bare ``=======`` is deliberately NOT matched.** It is valid Markdown setext
underlining (a heading underline), so matching it would fire on ordinary
documentation and turn the guard into noise. Do not "fix" this by adding it.

Exemption (hardened by T1068 — the old version was a social constraint, not a
technical one): a matching line is exempt only when

  * the file is under ``docs/``;
  * the line ends with the literal sentinel ``conflict-marker-example``; and
  * it sits inside a **closed** fenced code block whose info string is ``diff``
    (`````` ```diff `````` or ``~~~diff``).

An unclosed fence is not an exemption (the rest of the file would otherwise be
silently swallowed); a marker example in a non-diff fence or in code is a real
finding. Every exempted line is still printed, so a reviewer sees it.
"""

from __future__ import annotations

import os
import re
import sys
import tempfile
from pathlib import Path

EXCLUDED_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "target",
    "dist",
    "build",
    ".next",
    ".turbo",
    "coverage",
    "__pycache__",
    ".pytest_cache",
    ".ruff_cache",
    ".expo",
    ".mypy_cache",
}
# A bare `=======` is intentionally absent; see the module docstring.
MARKER_RE = re.compile(r"^(<<<<<<<|\|\|\|\|\|\|\||>>>>>>>) ")
SENTINEL = "conflict-marker-example"
FENCE_OPEN_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
FENCE_CLOSE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})\s*$")


def _fence_states(lines: list[str]) -> dict[int, tuple[str, bool]]:
    """Map 0-based line index -> (language, closed) for lines inside a fence."""
    states: dict[int, tuple[str, bool]] = {}
    i = 0
    n = len(lines)
    while i < n:
        match = FENCE_OPEN_RE.match(lines[i])
        if not match:
            i += 1
            continue
        fence = match.group(1)
        info = match.group(2).strip()
        language = info.split()[0].lower() if info else ""
        j = i + 1
        closed = False
        while j < n:
            close = FENCE_CLOSE_RE.match(lines[j])
            if close and close.group(1)[0] == fence[0] and len(close.group(1)) >= len(fence):
                closed = True
                break
            j += 1
        end = j if closed else n
        for k in range(i + 1, end):
            states[k] = (language, closed)
        i = j + 1 if closed else n
    return states


def scan_text(rel_path: str, text: str) -> tuple[list[tuple[int, str]], list[tuple[int, str]]]:
    """Return (findings, exemptions) as (1-based line, line) pairs."""
    lines = text.splitlines()
    fences = _fence_states(lines)
    findings: list[tuple[int, str]] = []
    exemptions: list[tuple[int, str]] = []
    is_doc = rel_path.startswith("docs/")
    for index, line in enumerate(lines):
        if not MARKER_RE.match(line):
            continue
        language, closed = fences.get(index, ("", False))
        exempt = is_doc and line.rstrip().endswith(SENTINEL) and closed and language == "diff"
        if exempt:
            exemptions.append((index + 1, line))
        else:
            findings.append((index + 1, line))
    return findings, exemptions


def scan_root(root: Path) -> tuple[list[str], list[str]]:
    findings: list[str] = []
    exemptions: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDED_DIRS)
        for name in sorted(filenames):
            path = Path(dirpath) / name
            try:
                raw = path.read_bytes()
            except OSError:
                continue
            if b"\0" in raw:  # binary (images, sqlite, .pyc): not a text merge
                continue
            text = raw.decode("utf-8", errors="ignore")
            if SENTINEL not in text and "<<" not in text and "||" not in text and ">>" not in text:
                continue
            rel = path.relative_to(root).as_posix()
            found, exempt = scan_text(rel, text)
            for line_no, line in found:
                findings.append(f"{rel}:{line_no}: {line}")
            for line_no, line in exempt:
                exemptions.append(f"{rel}:{line_no}: {line}")
    return findings, exemptions


def _selftest() -> int:
    marker = "<" * 7 + " HEAD"
    other = ">" * 7 + " branch"
    base = "|" * 7 + " base"
    cases: list[tuple[str, str, list[tuple[str, int]]]] = [
        (
            "docs/diff-fence.md",
            "\n".join(
                [
                    "# example",
                    "```diff",
                    f"{marker} {SENTINEL}",
                    f"{base} {SENTINEL}",
                    f"{other} {SENTINEL}",
                    "```",
                ]
            )
            + "\n",
            [],
        ),
        (
            "docs/outside-fence.md",
            f"# example\n{marker} {SENTINEL}\n",
            [("docs/outside-fence.md", 2)],
        ),
        (
            "docs/unclosed-fence.md",
            f"```diff\n{marker} {SENTINEL}\n",
            [("docs/unclosed-fence.md", 2)],
        ),
        (
            "docs/no-sentinel.md",
            f"```diff\n{marker}\n```\n",
            [("docs/no-sentinel.md", 2)],
        ),
        (
            "docs/non-diff-fence.md",
            f"```python\n{marker} {SENTINEL}\n```\n",
            [("docs/non-diff-fence.md", 2)],
        ),
        (
            "apps/web/src/app.ts",
            f"```diff\n{marker} {SENTINEL}\n```\n",
            [("apps/web/src/app.ts", 2)],
        ),
        (
            "docs/setext.md",
            "Heading\n" + "=" * 7 + "\n",
            [],
        ),
    ]
    failed = 0
    with tempfile.TemporaryDirectory(prefix="nini-marker-selftest-") as tmp:
        root = Path(tmp)
        for rel, content, _ in cases:
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        findings, exemptions = scan_root(root)
        got = sorted((item.split(":", 2)[0], int(item.split(":", 2)[1])) for item in findings)
        want = sorted(item for _, _, lines in cases for item in lines)
        if got != want:
            print(f"FAIL marker selftest: findings={got} expected={want}", file=sys.stderr)
            for item in findings:
                print(f"  {item}", file=sys.stderr)
            failed = 1
        if len(exemptions) != 3:
            print(
                "FAIL marker selftest: expected 3 exempt lines in "
                f"docs/diff-fence.md, got {len(exemptions)}",
                file=sys.stderr,
            )
            failed = 1

        # End-to-end scan: a clean docs diff fence passes; a real marker makes
        # it fail (so CI's step fails closed).
        clean = root / "clean"
        (clean / "docs").mkdir(parents=True)
        (clean / "docs" / "ok.md").write_text(
            f"```diff\n{marker} {SENTINEL}\n```\n", encoding="utf-8"
        )
        (clean / "apps").mkdir()
        (clean / "apps" / "bad.ts").write_text(f"{marker} HEAD\n", encoding="utf-8")
        found_clean, _ = scan_root(clean)
        if not found_clean:
            print("FAIL marker selftest: real marker in apps/bad.ts not found", file=sys.stderr)
            failed = 1
        else:
            (clean / "apps" / "bad.ts").unlink()
            found_fixed, _ = scan_root(clean)
            if found_fixed:
                print("FAIL marker selftest: clean tree still finds markers", file=sys.stderr)
                failed = 1
    if failed:
        print("conflict-marker selftest: FAILED", file=sys.stderr)
        return 1
    print("conflict-marker selftest: all passed")
    return 0


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--selftest" in args:
        return _selftest()
    root = Path(args[0] if args else ".").resolve()
    findings, exemptions = scan_root(root)
    for item in exemptions:
        print(f"exempt (T1068 docs/** + closed ```diff fence): {item}")
    if findings:
        print("::error::unresolved merge conflict markers found:", file=sys.stderr)
        for item in findings:
            print(item, file=sys.stderr)
        print(
            "A marker in main means a merge was committed unread. Resolve it by "
            "merging both sides (not by picking one), never by deleting the line "
            "silently. A documentation example must be under docs/ inside a closed "
            "```diff fence and end with conflict-marker-example (T1068).",
            file=sys.stderr,
        )
        return 1
    print("no conflict markers")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
