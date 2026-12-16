"""T1138 — adapter topology does not report ``question.requested`` today.

The contract (docs/ADAPTER.md §4.2): ``RemoteRuntime`` has no ``list_questions`` /
``question_row``, so a question card in an adapter topology is host-only and
fail-closed. If an adapter ever starts emitting ``question.requested``, it must
first echo ``prompt.author`` on ``QuestionRequest.author`` (the same shape as
``PermissionRequest.author``, §4.1) and land the protocol/schema change and
service judgement in a follow-up card. These two guards make "someone added it"
loud instead of silent.
"""

from __future__ import annotations

from pathlib import Path

from nini_adapter.remote import RemoteRuntime

BRIDGE = Path(__file__).resolve().parents[1]
ADAPTER = Path(__file__).resolve().parents[2] / "nini-adapter" / "nini_adapter"
DOC = Path(__file__).resolve().parents[3] / "docs" / "ADAPTER.md"


def test_no_adapter_or_bridge_source_emits_question_requested() -> None:
    offenders: list[str] = []
    # T1326: `router.py` is the host-side multi-agent router, not an adapter
    # agent. It only tracks/passes through the **core profile's** question
    # events (``list_questions`` / ``question_row`` / ``resolve_question``
    # delegate to the owning runtime); it never emits one itself and does not
    # give `RemoteRuntime` a question hook. The emitter guard stays on every
    # adapter/bridge agent source.
    router = ADAPTER / "router.py"
    for root in (BRIDGE / "nini_acp_bridge", ADAPTER):
        for path in sorted(root.rglob("*.py")):
            if "__pycache__" in path.parts or path == router:
                continue
            text = path.read_text(encoding="utf-8")
            if "question.requested" in text:
                offenders.append(str(path.relative_to(BRIDGE.parent.parent)))
    assert not offenders, (
        "adapter/bridge emits question.requested before the author contract exists "
        "(docs/ADAPTER.md §4.2 / T1138): " + ", ".join(offenders)
    )


def test_remote_runtime_has_no_question_reader_or_lister() -> None:
    assert not hasattr(RemoteRuntime, "list_questions")
    assert not hasattr(RemoteRuntime, "question_row")


def test_the_contract_is_written_next_to_the_approval_author_section() -> None:
    text = DOC.read_text(encoding="utf-8")
    assert "### 4.2 adapter 拓扑下的 `question.requested`" in text
    assert "QuestionRequest` 带上 `author`" in text
    assert "host-only / fail-closed" in text
