"""Contract capability counts stay in sync with `guest_policy.CAPABILITIES` (T1216).

`docs/protocol/contract-v1.md` states how many guest capability bits §43.3
defines in several prose places: the §43.3 heading (`N 位 = M 功能位 +
guest.policy`), the §43.3 enumeration sum, and three §48 statements about
`effective.capabilities` (two in prose plus the `[N 位]` JSONC example comment).
Every declared number must equal the value computed from
`guest_policy.CAPABILITIES` — nothing here hard-codes 36 — and the §43.3 matrix
row order must equal the tuple order. Adding or removing a capability bit now
fails here with the exact stale declaration (file, line, snippet) so the
contract cannot ship a count that disagrees with the server.

T1141 fixed the §48 35→36 numbers; this test is the guard against a repeat.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from nini_service.guest_policy import CAPABILITIES

REPO = Path(__file__).resolve().parents[3]
CONTRACT = REPO / "docs" / "protocol" / "contract-v1.md"
POLICY_BIT = "guest.policy"

# Lines that talk about the capability matrix and may carry a count.
_CONTEXT_RE = re.compile(r"能力位|功能位|§43\.3|guest\.policy|capabilities")
# Forms the contract actually uses. `§43.3 的 N 位` and `[N 位]` are named
# separately so a reworded sentence still trips them; the generic patterns are
# the catch-all for any new "N 位" statement added on a capability line.
_HEADING_RE = re.compile(r"^###\s+43\.3\s+能力位（\s*(\d+)\s*位\s*=\s*(\d+)\s*功能位")
_SECTION_REF_RE = re.compile(r"§43\.3\s*的?\s*(\d+)\s*位")
_BRACKET_EXAMPLE_RE = re.compile(r"\[\s*(\d+)\s*位\s*\]")
_FUNCTIONAL_COUNT_RE = re.compile(r"(\d+)\s*功能位")
_TOTAL_COUNT_RE = re.compile(r"(\d+)\s*(?<!功能)位")
_SUM_RE = re.compile(r"(\d+(?:\s*\+\s*\d+)+)\s*=\s*(\d+)")
_ROW_RE = re.compile(r"^\|\s*`([a-z][a-z0-9_.]*)`\s*\|")


@dataclass(frozen=True)
class Declaration:
    line_no: int
    form: str
    declared: int
    expected: int
    snippet: str

    def failure(self) -> str:
        total = len(CAPABILITIES)
        functional = len([cap for cap in CAPABILITIES if cap != POLICY_BIT])
        return (
            f"{CONTRACT.name}:{self.line_no} [{self.form}] declares {self.declared} 位, "
            f"but guest_policy.CAPABILITIES computes {self.expected} "
            f"(total={total}, functional={functional}); line: {self.snippet}"
        )


def _contract_lines() -> list[str]:
    return CONTRACT.read_text(encoding="utf-8").splitlines()


def _matrix_rows(lines: list[str]) -> list[str]:
    """Capability names in document order from the §43.3 matrix table."""
    in_section = False
    names: list[str] = []
    for line in lines:
        if line.startswith("### 43.3 "):
            in_section = True
            continue
        if in_section and (line.startswith("### 43.4 ") or line.startswith("## 44.")):
            break
        if not in_section:
            continue
        match = _ROW_RE.match(line)
        if match:
            names.append(match.group(1))
    return names


def _declarations(lines: list[str]) -> list[Declaration]:
    """Every capability-count declaration in the contract, with where it came from."""
    total = len(CAPABILITIES)
    functional = len([cap for cap in CAPABILITIES if cap != POLICY_BIT])
    found: list[Declaration] = []
    seen: set[tuple[int, int]] = set()

    def add(line_no: int, start: int, form: str, declared: int, expected: int, line: str) -> None:
        key = (line_no, start)
        if key in seen:
            return
        seen.add(key)
        found.append(Declaration(line_no, form, declared, expected, line.strip()))

    in_43_3 = False
    for line_no, line in enumerate(lines, 1):
        if line.startswith("### 43.3 "):
            in_43_3 = True
        elif line.startswith("### 43.4 ") or line.startswith("## 44."):
            in_43_3 = False

        heading = _HEADING_RE.match(line)
        if heading:
            add(
                line_no, heading.start(1), "§43.3 heading total", int(heading.group(1)), total, line
            )
            add(
                line_no,
                heading.start(2),
                "§43.3 heading functional",
                int(heading.group(2)),
                functional,
                line,
            )

        if _CONTEXT_RE.search(line):
            for match in _SECTION_REF_RE.finditer(line):
                add(
                    line_no,
                    match.start(1),
                    "§43.3 reference (N 位)",
                    int(match.group(1)),
                    total,
                    line,
                )
            for match in _BRACKET_EXAMPLE_RE.finditer(line):
                add(
                    line_no,
                    match.start(1),
                    "example comment [N 位]",
                    int(match.group(1)),
                    total,
                    line,
                )
            for match in _FUNCTIONAL_COUNT_RE.finditer(line):
                add(
                    line_no,
                    match.start(1),
                    "functional-bit count (N 功能位)",
                    int(match.group(1)),
                    functional,
                    line,
                )
            for match in _TOTAL_COUNT_RE.finditer(line):
                add(
                    line_no,
                    match.start(1),
                    "capability-bit count (N 位)",
                    int(match.group(1)),
                    total,
                    line,
                )

        if in_43_3:
            for match in _SUM_RE.finditer(line):
                addends = [int(part) for part in match.group(1).split("+")]
                right = int(match.group(2))
                add(line_no, match.start(2), "§43.3 enumeration sum", right, total, line)
                if sum(addends) != right:
                    found.append(
                        Declaration(
                            line_no,
                            "§43.3 enumeration addends",
                            sum(addends),
                            total,
                            line.strip(),
                        )
                    )

    return found


def _sequence_mismatch(rows: tuple[str, ...]) -> str:
    parts = [
        f"contract-v1.md §43.3 matrix has {len(rows)} row(s), "
        f"guest_policy.CAPABILITIES has {len(CAPABILITIES)} bit(s)"
    ]
    missing = [cap for cap in CAPABILITIES if cap not in rows]
    extra = [cap for cap in rows if cap not in CAPABILITIES]
    if missing:
        parts.append(f"missing from contract: {missing}")
    if extra:
        parts.append(f"in contract but not in code: {extra}")
    for index, (in_contract, in_code) in enumerate(zip(rows, CAPABILITIES, strict=False)):
        if in_contract != in_code:
            parts.append(
                f"first order mismatch at index {index}: contract={in_contract!r} code={in_code!r}"
            )
            break
    return "; ".join(parts)


def test_contract_43_3_matrix_matches_capabilities_sequence() -> None:
    rows = tuple(_matrix_rows(_contract_lines()))
    assert rows == CAPABILITIES, _sequence_mismatch(rows)


def test_contract_capability_count_declarations_match_code() -> None:
    declarations = _declarations(_contract_lines())
    total = len(CAPABILITIES)
    functional = len([cap for cap in CAPABILITIES if cap != POLICY_BIT])

    # A regex that stops matching must not turn this into a silent pass.
    forms = {declaration.form for declaration in declarations}
    required = {
        "§43.3 heading total",
        "§43.3 heading functional",
        "§43.3 reference (N 位)",
        "example comment [N 位]",
        "§43.3 enumeration sum",
    }
    missing_forms = sorted(required - forms)
    assert not missing_forms, (
        f"contract-v1.md: expected capability-count declarations not found for form(s) "
        f"{missing_forms}; found {sorted(forms)} — the contract was reworded and the "
        f"extractors in {Path(__file__).name} need updating (do not drop the assertion)"
    )
    assert len([d for d in declarations if d.form == "§43.3 reference (N 位)"]) >= 2, (
        "contract-v1.md: §48 must still carry its two §43.3 reference counts "
        "(§48.1 effective.capabilities and §48.2 host=full); found "
        f"{[d.line_no for d in declarations if d.form == '§43.3 reference (N 位)']}"
    )

    failures = [
        declaration.failure()
        for declaration in declarations
        if declaration.declared != declaration.expected
    ]
    assert not failures, (
        f"{len(failures)} capability-count declaration(s) disagree with "
        f"guest_policy.CAPABILITIES (total={total}, functional={functional}):\n- "
        + "\n- ".join(failures)
    )
