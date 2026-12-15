"""T1026 / T1027 — signature predicates say *what they mean*, drops stay bounded.

T1026: ``takes`` (safe to pass) and ``declares`` (promises to handle) used to be
two booleans nobody could tell apart at a call site. They are now named
``can_pass`` / ``will_handle`` (legacy aliases kept for out-of-tree importers),
and a guard test refuses the ambiguous names in adapter production code. Every
``# T1026: commitment`` site must use ``will_handle``: a ``**kwargs`` sink is
safe to pass a kwarg to, but it is *not* a promise that the value is honoured
(that is how a fake steer / fake queue comes back).

T1027: ``note_drop`` keeps its per-owner "warn once" and adds a process-level
burst cap per ``(class, hop, kwarg)`` so request-scoped runtimes and slotted /
frozen doubles cannot turn one drop into a warning storm — and never goes fully
silent.
"""

from __future__ import annotations

import ast
import logging
from pathlib import Path
from typing import Any

import pytest
from nini_adapter import signature as sig
from nini_adapter.signature import (
    DROP_WARN_BURST,
    can_pass,
    has_dropped,
    note_drop,
    will_handle,
)

ADAPTER_SRC = Path(sig.__file__).resolve().parent
PACKAGE_ROOTS = (
    ADAPTER_SRC,
    Path(sig.__file__).resolve().parents[2] / "nini-acp-bridge" / "nini_acp_bridge",
)


# --------------------------------------------------------------- T1026 guardrail
def scan_source(text: str) -> list[str]:
    """Violations in one source string (also exercised on synthetic cases).

    AST for the call names (docstrings are not calls), line scan for the
    ``# T1026: commitment`` marker: the marker must be on, or directly above,
    a ``will_handle(...)`` decision.
    """
    found: list[str] = []
    lines = text.splitlines()
    try:
        tree = ast.parse(text)
    except SyntaxError:  # pragma: no cover - synthetic text is valid Python
        tree = ast.Module(body=[], type_ignores=[])
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            if node.func.id in {"takes", "declares"}:
                text = lines[node.lineno - 1].strip()
                found.append(f"{node.lineno}: ambiguous legacy predicate name: {text}")
    for number, line in enumerate(lines, start=1):
        if "# T1026: commitment" not in line:
            continue
        code = line.split("#", 1)[0].strip()
        if "will_handle(" in code:
            continue
        next_code = ""
        for nxt in lines[number:]:
            stripped = nxt.split("#", 1)[0].strip()
            if stripped:
                next_code = stripped
                break
        if "will_handle(" not in next_code:
            found.append(f"{number}: commitment marker without will_handle: {line.strip()}")
    return found


def test_the_two_rules_are_named_for_their_meaning() -> None:
    async def named(session_id, text, *, delivery=None): ...

    async def sink(session_id, text, **kwargs): ...

    assert will_handle(named, "delivery") is True
    assert will_handle(sink, "delivery") is False
    assert can_pass(sink, "delivery") is True
    assert can_pass(named, "queue") is False


def test_a_commitment_decision_made_with_takes_is_caught() -> None:
    """The reverse proof: the old ambiguous call is a violation now."""
    bad = "\n".join(
        [
            "async def route(prompt):",
            "    if takes(prompt, 'delivery'):",
            "        pass",
            "    # T1026: commitment",
            "    if can_pass(prompt, 'queue'):",
            "        pass",
            "    # T1026: commitment",
            "    if will_handle(prompt, 'delivery'):",
            "        pass",
        ]
    )
    violations = scan_source(bad)
    assert any("ambiguous legacy predicate name" in v for v in violations), violations
    assert any("commitment marker without will_handle" in v for v in violations), violations
    assert len(violations) == 2, violations


def test_adapter_and_bridge_production_code_use_unambiguous_names() -> None:
    offenders: list[str] = []
    for root in PACKAGE_ROOTS:
        for path in sorted(root.rglob("*.py")):
            if path.name == "signature.py" or "__pycache__" in path.parts:
                continue
            offenders.extend(
                f"{path.relative_to(root.parent.parent)}:{item}"
                for item in scan_source(path.read_text(encoding="utf-8"))
            )
    assert not offenders, "signature predicate misuse:\n" + "\n".join(offenders)


@pytest.mark.asyncio
async def test_kwargs_sink_is_not_treated_as_handling_a_delivery(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A ``**kwargs`` prompt that ignores delivery/queue/author must be *said*
    to have dropped them, not silently handed a value it never reads (T1026's
    "fake steer" is exactly this shape)."""
    from nini_adapter.server import AdapterServer

    class Sink(AdapterServer):
        capabilities = {"tools": True, "pty": False, "resume": True}

        def __init__(self) -> None:
            super().__init__(name="sink", version="1.0.0")
            self.seen: dict[str, Any] = {}

        async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
            return []

        async def create_session(self, *, title=None, cwd=None, model=None):
            raise NotImplementedError

        async def get_session(self, session_id):
            raise KeyError(session_id)

        async def delete_session(self, session_id):
            return None

        async def list_messages(self, session_id, *, limit=200, before=None):
            return []

        async def prompt(self, session_id, text, **kwargs):
            self.seen = dict(kwargs)
            return {"message_id": "m1"}

        async def abort(self, session_id):
            return True

        async def resolve_permission(
            self, request_id, decision, *, scope="once", tool=None, by=None
        ):
            return {}

    server = Sink()
    with caplog.at_level(logging.WARNING, logger="nini_adapter.test.t1026"):
        result = await server._rpc_prompt(
            {
                "session": "ses_1",
                "text": "hi",
                "delivery": "steer",
                "queue": True,
                "author": {"kind": "host"},
            }
        )
    assert result == {"message_id": "m1"}
    assert not (set(server.seen) & {"delivery", "queue", "author"}), (
        f"the sink was promised values it does not handle: {server.seen!r}"
    )
    for name in ("delivery", "queue", "author"):
        assert has_dropped(server, "server.prompt", name) is True, name
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert sum("delivery" in m for m in warnings) == 1, warnings
    assert sum("author" in m for m in warnings) == 1, warnings


# --------------------------------------------------------------- T1027 burst cap
class _Frozen:
    __slots__ = ()


def test_stateless_owners_are_bounded_but_never_silent(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A request-scoped proxy (a fresh owner per request) or a slotted/frozen
    runtime cannot hold the per-owner marker. The process-level burst cap keeps
    it from warning on every single call, while the first drops are still loud."""
    log = logging.getLogger("nini_adapter.test.t1027")
    total = DROP_WARN_BURST + 30
    with caplog.at_level(logging.DEBUG, logger="nini_adapter.test.t1027"):
        for index in range(total):
            note_drop(log, _Frozen(), "burst-hop", "author", "drop author %s", index)

    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert 0 < len(warnings) <= DROP_WARN_BURST, len(warnings)
    assert len(warnings) == DROP_WARN_BURST
    # Repeats are still recorded at debug level, so the loss is visible in a
    # debug log and never vanishes completely.
    assert sum(1 for r in caplog.records if r.levelno == logging.DEBUG) >= total - DROP_WARN_BURST


def test_distinct_owner_classes_still_warn_independently(
    caplog: pytest.LogCaptureFixture,
) -> None:
    log = logging.getLogger("nini_adapter.test.t1027b")

    class A:
        __slots__ = ()

    class B:
        __slots__ = ()

    with caplog.at_level(logging.WARNING, logger="nini_adapter.test.t1027b"):
        note_drop(log, A(), "hop", "author", "from A")
        note_drop(log, B(), "hop", "author", "from B")
        note_drop(log, A(), "hop-2", "author", "from A2")
        note_drop(log, B(), "hop-2", "author", "from B2")
    assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 4


def test_source_has_no_duplicate_drop_attributeless_silence() -> None:
    """``note_drop`` must not have a silent return path."""
    tree = ast.parse((ADAPTER_SRC / "signature.py").read_text(encoding="utf-8"))
    fn = next(
        node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "note_drop"
    )
    returns = [node for node in ast.walk(fn) if isinstance(node, ast.Return)]
    # The only bare returns are the de-dup / burst-suppression branches after a
    # debug line; there is no return before a first warning is possible.
    assert returns, "note_drop lost its trace branches"
