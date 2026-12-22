"""T1361 — adapter decision cards are now a real, attribution-carrying contract.

T1138/T1326 made adapter-emitted ``question.requested`` loudly unsupported until
the protocol carried ``QuestionRequest.author``. T1361 lands that contract for
the OpenCode HTTP adapter (its ``question`` tool is implemented via forms) and
keeps the guard rails honest:

* ``QuestionRequest.author`` is optional, omitted when unknown, and present in
  the exported schema;
* ``RemoteRuntime`` exposes ``list_questions`` / ``question_row`` /
  ``resolve_question`` only when the live handshake declared ``questions`` —
  an adapter without the bit stays hidden (fail-closed host-only);
* the OpenCode adapter is the one agent source allowed to emit
  ``question.requested``, and it must echo ``_turn_author`` there (omitting the
  key when unknown, never inventing ``unknown``);
* docs/ADAPTER.md §4.2 documents the contract.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from nini_adapter.config import AgentSpec
from nini_adapter.remote import RemoteRuntime
from nini_protocol import QuestionOption, QuestionPrompt, QuestionRequest

BRIDGE = Path(__file__).resolve().parents[1]
ADAPTER = Path(__file__).resolve().parents[2] / "nini-adapter" / "nini_adapter"
DOC = Path(__file__).resolve().parents[3] / "docs" / "ADAPTER.md"
OPENCODE = BRIDGE / "nini_acp_bridge" / "opencode_http.py"

_EMIT_QUESTION = re.compile(r"""emit\(\s*["']question\.requested["']""")


def test_question_request_author_is_optional_and_omitted_when_unknown() -> None:
    request = QuestionRequest(
        id="qst_1",
        session="ses_1",
        questions=[
            QuestionPrompt(
                question="Which?",
                header="pick",
                options=[QuestionOption(label="A", description="")],
            )
        ],
    )
    wire = request.model_dump(mode="json")
    assert "author" not in wire
    assert request.author is None
    assert "author" in QuestionRequest.model_json_schema(mode="serialization")["properties"]

    guest = {"kind": "guest", "id": "pair-1", "label": "甲"}
    attributed = QuestionRequest.model_validate({**wire, "author": guest}).model_dump(mode="json")
    assert attributed["author"] == guest


def test_remote_runtime_exposes_question_hooks_only_when_declared() -> None:
    spec = AgentSpec(command=[sys.executable, "-c", "pass"], id="fake", restart=False)
    hidden = RemoteRuntime(spec, capabilities={})
    for name in ("list_questions", "question_row", "resolve_question"):
        assert getattr(hidden, name, None) is None, name

    shown = RemoteRuntime(spec, capabilities={"questions": True})
    for name in ("list_questions", "question_row", "resolve_question"):
        assert callable(getattr(shown, name, None)), name


def test_only_the_opencode_adapter_emits_question_requested() -> None:
    """The T1138 blanket ban is lifted for the one adapter that landed the contract."""
    router = ADAPTER / "router.py"
    emitters: list[str] = []
    for root in (BRIDGE / "nini_acp_bridge", ADAPTER):
        for path in sorted(root.rglob("*.py")):
            if "__pycache__" in path.parts or path == router:
                continue
            text = path.read_text(encoding="utf-8")
            if _EMIT_QUESTION.search(text):
                emitters.append(path.name)
    assert emitters == [OPENCODE.name], (
        "only the OpenCode adapter may emit question.requested (it echoes "
        "QuestionRequest.author, docs/ADAPTER.md §4.2 / T1361): " + ", ".join(emitters)
    )


def test_opencode_adapter_still_echoes_the_turn_author_on_question_cards() -> None:
    text = OPENCODE.read_text(encoding="utf-8")
    assert 'emit("question.requested"' in text
    # Same turn-attribution source as the permission ask; omitted when None.
    assert "author = self._turn_author(session)" in text
    assert 'request["author"] = dict(author)' in text
    assert '"kind": "unknown"' not in text


def test_the_contract_is_written_next_to_the_approval_author_section() -> None:
    text = DOC.read_text(encoding="utf-8")
    assert "### 4.2 adapter 拓扑下的 `question.requested`" in text
    section = text.split("### 4.2 adapter 拓扑下的 `question.requested`", 1)[1].split("## 5.", 1)[0]
    assert "questions.list" in section and "questions.resolve" in section
    assert "QuestionRequest.author" in section
    assert "prompt.author" in section
    assert "host-only / fail-closed" in section
    assert "opencode_http.py" in section
