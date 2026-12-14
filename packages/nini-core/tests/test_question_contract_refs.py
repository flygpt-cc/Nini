"""Single-authority checks for the unknown-id prose (T902).

The rule "resolve unknown id → 404 unknown_question; expire unknown id → an
outcome" has one authority: ``contract-v1.md`` §40.4「两种未知 id」. §40.5 and
the two docstrings are pointers, and every section they cite must actually
exist in the contract — otherwise a renumbered or renamed section drifts
silently.
"""

from __future__ import annotations

import ast
import inspect
import re
from pathlib import Path

from nini_core.runtime import RuntimeBase

REPO = Path(__file__).resolve().parents[3]
CONTRACT = REPO / "docs" / "protocol" / "contract-v1.md"
RUNTIME_SOURCE = REPO / "packages" / "nini-core" / "nini_core" / "runtime.py"
PER_CARD_TEST = REPO / "packages" / "nini-core" / "tests" / "test_question_per_card.py"

_SECTION_HEADING_RE = re.compile(r"^#{2,4}\s+(\d+(?:\.\d+)*)\b", re.MULTILINE)
_SECTION_REF_RE = re.compile(r"§(\d+(?:\.\d+)*)")
_TEST_FN = "test_unknown_id_is_404_for_resolve_and_an_outcome_for_expire"


def _contract_text() -> str:
    return CONTRACT.read_text(encoding="utf-8")


def _heading_sections(text: str) -> set[str]:
    return set(_SECTION_HEADING_RE.findall(text))


def _function_docstring(source: str, name: str) -> str:
    tree = ast.parse(source)
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            return ast.get_docstring(node) or ""
    raise AssertionError(f"{name} not found in source")


def test_contract_40_4_is_the_single_authority() -> None:
    text = _contract_text()
    assert "### 40.4 REST" in text
    section = text[text.index("### 40.4 REST") : text.index("### 40.5")]
    assert "#### 两种未知 id：回答是「点名」，收口是「扫尾」" in section
    assert "**唯一权威（T902）**" in section
    assert "test_question_contract_refs.py" in section
    # The table still states both unknown-id outcomes.
    assert "`404 code=unknown_question`（抛异常）" in section
    assert "`applied=false`、`known=false`、`status=null`（绝不抛）" in section


def test_contract_40_5_points_to_40_4() -> None:
    text = _contract_text()
    section = text[text.index("### 40.5") : text.index("### 40.6")]
    assert "§40.4" in section
    assert "两种未知" in section
    assert "机制理由见 §40.4" in section


def test_resolve_question_docstring_points_to_40_4() -> None:
    doc = inspect.cleandoc(RuntimeBase.resolve_question.__doc__ or "")
    source_doc = _function_docstring(RUNTIME_SOURCE.read_text(encoding="utf-8"), "resolve_question")
    assert doc == source_doc
    assert "contract-v1.md" in doc and "§40.4" in doc
    assert "两种未知 id" in doc
    refs = set(_SECTION_REF_RE.findall(doc))
    assert refs <= _heading_sections(_contract_text()), f"stale section refs: {refs}"


def test_404_test_docstring_points_to_40_4() -> None:
    source = PER_CARD_TEST.read_text(encoding="utf-8")
    doc = _function_docstring(source, _TEST_FN)
    assert "contract-v1.md" in doc and "§40.4" in doc
    assert "两种未知 id" in doc
    assert "§40.3" not in doc
    refs = set(_SECTION_REF_RE.findall(doc))
    assert refs <= _heading_sections(_contract_text()), f"stale section refs: {refs}"
