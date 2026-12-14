"""Test isolation for the T808 background-compaction layer.

The pre-T808 suite asserts on the *synchronous* request assembly of one turn:
provider call counts, context stats, refetch counts. T808 schedules an
independent background task after every turn, which is exactly the thing those
tests must not observe (and which has its own suite in
``test_autocompact.py``).

``NINI_AUTOCONTEXT`` is production-default-on; this fixture only turns it off
for tests that do not pass an explicit ``env`` to the runtime. Tests for the
automatic layer opt in by passing ``env={"NINI_AUTOCONTEXT": "1", ...}``.
"""

from __future__ import annotations

import os

import pytest


@pytest.fixture(autouse=True)
def _autocompact_off_unless_opted_in(monkeypatch: pytest.MonkeyPatch) -> None:
    if "NINI_AUTOCONTEXT" not in os.environ:
        monkeypatch.setenv("NINI_AUTOCONTEXT", "0")


@pytest.fixture(autouse=True)
def _project_archive_home(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    """Keep T809's project archive out of the developer's real ``~/.nini``.

    The archive is written on every ledger change (``_persist_workstate``), so a
    test that merely exercises a ``note`` would otherwise create
    ``~/.nini/project-state/<hash>/workstate.json`` on the machine running pytest.
    Redirecting ``NINI_HOME`` per test keeps every archive inside ``tmp_path``
    and makes the "different cwd never inherits" assertions hermetic. A test
    that needs its own home still overrides the variable itself.
    """

    if "NINI_HOME" not in os.environ:
        monkeypatch.setenv("NINI_HOME", str(tmp_path / "nini-home"))
