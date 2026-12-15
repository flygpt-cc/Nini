"""T1211 — every `ROUTE_RULES` allow rule must match a live route, or boot fails.

The card named one dead rule (`POST /api/agents/{id}/sessions`); a full scan
against the mounted routers found five. A dead `allow` rule is a lurking hole:
today it matches nothing, tomorrow a route lands under that path and the rule
silently allows it (the card's "已经评审过" illusion). The fix is both halves:

* remove every dead allow rule (A);
* validate at startup that each remaining rule matches at least one real route
  (B) — a new dead rule fails boot instead of sitting there until someone reads it.
"""

from __future__ import annotations

import re

import pytest
from nini_service import guest_policy as gp
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def _app(workspace, tmp_path) -> object:
    settings = Settings(home=tmp_path / "home", workspace=workspace, e2e="off", watch_files=False)
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


def test_every_guest_allow_rule_matches_a_real_route(workspace, tmp_path) -> None:
    app = _app(workspace, tmp_path)
    gp.check_route_rule_coverage(app.routes)


def test_a_dead_allow_rule_fails_startup(workspace, tmp_path, monkeypatch) -> None:
    dead = (
        frozenset({"POST"}),
        re.compile(r"/api/t1260-never-existed"),
        ("sessions.create",),
    )
    monkeypatch.setattr(gp, "ROUTE_RULES", (*gp.ROUTE_RULES, dead))
    with pytest.raises(RuntimeError, match="t1260-never-existed"):
        _app(workspace, tmp_path)


def test_the_five_dead_allow_rules_are_gone() -> None:
    """The scan found these five rules with no route behind them; they are deleted."""
    rules = {
        (frozenset(methods) if methods is not None else None, pattern.pattern)
        for methods, pattern, _caps in gp.ROUTE_RULES
    }
    assert (frozenset({"POST"}), "/api/agents/[^/]+/sessions") not in rules
    assert (frozenset({"POST"}), "/api/projects") not in rules
    assert (frozenset({"DELETE"}), "/api/projects/[^/]+") not in rules
    assert (None, "/api/servers.*") not in rules
    assert (None, "/api/restart.*") not in rules
    # What the dead rules used to gate falls through to the broad, live rule.
    assert gp.required_capabilities("POST", "/api/agents/a1/sessions") == ("agents.manage",)
    assert gp.required_capabilities("POST", "/api/projects") is None
    assert gp.required_capabilities("DELETE", "/api/projects/p1") is None


def test_live_aliases_are_kept() -> None:
    """Regression: real routes still resolve through their rule."""
    assert gp.required_capabilities("POST", "/api/agents/alpha/sessions/adopt") == (
        "agents.manage",
    )
    assert gp.required_capabilities("POST", "/api/workspaces") == ("projects.add",)
    assert gp.required_capabilities("DELETE", "/api/workspaces") == ("projects.remove",)
    assert gp.required_capabilities("POST", "/api/service/restart") == ("restart",)
