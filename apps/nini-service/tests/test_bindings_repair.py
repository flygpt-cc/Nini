"""The one-shot ``agents.json`` repair: plan, dry run, apply.

The tool is deliberately boring — it reads the agents' own session lists and the
core store, then either rewrites a binding or drops it. These tests pin the
three rules that keep it safe:

* a claimed id is rebound to the agent that claims it;
* an id nobody claims loses its binding (404 beats a silent core fallback);
* a genuine core session, and an id two agents claim, are left alone;
* dry run writes nothing, ``--apply`` takes a backup first.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import httpx
import pytest
import respx
from nini_service.bindings_repair import (
    BindingAction,
    apply_actions,
    claimed_ids,
    load_bindings,
    main,
    plan_actions,
    read_provenance,
)

CONFIG = """\
[runtime]
kind = "adapter"
default = "nini"

[[runtime.agents]]
id = "nini"
name = "Nini"
transport = "core"

[[runtime.agents]]
id = "opencode"
name = "OpenCode"
command = ["true"]

[[runtime.agents]]
id = "claude"
name = "Claude"
command = ["true"]
"""


def _home(
    tmp_path: Path, bindings: dict[str, str], rows: dict[str, tuple[str, str] | None]
) -> Path:
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.toml").write_text(CONFIG, encoding="utf-8")
    (home / "token").write_text("t_test", encoding="utf-8")
    (home / "agents.json").write_text(json.dumps(bindings, indent=2), encoding="utf-8")
    with sqlite3.connect(home / "nini.db") as conn:
        conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, source_id TEXT)")
        for session_id, provenance in rows.items():
            source, source_id = provenance or (None, None)
            conn.execute(
                "INSERT INTO sessions (id, source, source_id) VALUES (?, ?, ?)",
                (session_id, source, source_id),
            )
        conn.commit()
    return home


def _claims(respx_mock: respx.MockRouter, base: str, claims: dict[str, list[str]]) -> None:
    for agent_id in ("opencode", "claude"):
        respx_mock.get(f"{base}/api/agents/{agent_id}/sessions").mock(
            return_value=httpx.Response(
                200,
                json={
                    "items": [{"id": session_id} for session_id in claims.get(agent_id, [])],
                    "has_more": False,
                    "next_before": None,
                },
            )
        )


def test_plan_rebinds_a_claimed_id_and_drops_an_unclaimed_one() -> None:
    actions = plan_actions(
        {"oc_ses_a": "nini", "oc_ses_orphan": "nini", "ses_own": "nini", "ses_other": "opencode"},
        core_id="nini",
        provenance={
            "oc_ses_a": ("opencode", "ses_a"),
            "oc_ses_orphan": ("opencode", "ses_orphan"),
            "ses_own": (None, None),
        },
        claims={"opencode": {"oc_ses_a"}, "claude": set()},
    )
    assert [(a.session_id, a.kind, a.agent) for a in actions] == [
        ("oc_ses_a", "rebind", "opencode"),
        ("oc_ses_orphan", "drop", None),
    ]
    # A genuine core session and an entry owned by another agent are not touched.
    assert "ses_own" not in [a.session_id for a in actions]
    assert "ses_other" not in [a.session_id for a in actions]


def test_an_id_two_agents_claim_is_left_alone() -> None:
    actions = plan_actions(
        {"oc_ses_both": "nini"},
        core_id="nini",
        provenance={"oc_ses_both": ("opencode", "ses_both")},
        claims={"opencode": {"oc_ses_both"}, "claude": {"oc_ses_both"}},
    )
    assert [(a.kind, a.agent) for a in actions] == [("keep", None)]
    assert "refusing to guess" in actions[0].reason


def test_read_provenance_and_load_bindings_are_tolerant(tmp_path: Path) -> None:
    home = _home(tmp_path, {"ses_x": "nini"}, {"ses_x": ("opencode", "ses_orig")})
    assert load_bindings(home / "agents.json") == {"ses_x": "nini"}
    assert read_provenance(home / "nini.db") == {"ses_x": ("opencode", "ses_orig")}
    assert load_bindings(home / "missing.json") == {}
    assert read_provenance(home / "missing.db") == {}


def test_apply_writes_atomically_with_a_backup(tmp_path: Path) -> None:
    home = _home(tmp_path, {"ses_a": "nini", "ses_b": "nini"}, {})
    path = home / "agents.json"
    changed = apply_actions(
        path,
        [
            BindingAction("ses_a", "rebind", "opencode", "claims this id"),
            BindingAction("ses_b", "drop", None, "nobody claims it"),
        ],
    )
    assert [a.session_id for a in changed] == ["ses_a", "ses_b"]
    assert json.loads(path.read_text(encoding="utf-8")) == {"ses_a": "opencode"}
    backups = list(home.glob("agents.json.bak-*"))
    assert len(backups) == 1
    assert json.loads(backups[0].read_text(encoding="utf-8")) == {"ses_a": "nini", "ses_b": "nini"}


def test_cli_dry_run_writes_nothing(tmp_path: Path, respx_mock: respx.MockRouter) -> None:
    """Fake agents: opencode claims `oc_ses_claimed`, nobody claims `oc_ses_orphan`."""
    home = _home(
        tmp_path,
        {"oc_ses_claimed": "nini", "oc_ses_orphan": "nini", "ses_own": "nini"},
        {
            "oc_ses_claimed": ("opencode", "ses_claimed"),
            "oc_ses_orphan": ("opencode", "ses_orphan"),
            "ses_own": None,
        },
    )
    before = (home / "agents.json").read_text(encoding="utf-8")
    _claims(respx_mock, "http://daemon", {"opencode": ["oc_ses_claimed"]})

    assert main(["--home", str(home), "--url", "http://daemon"]) == 0
    assert (home / "agents.json").read_text(encoding="utf-8") == before
    assert not list(home.glob("agents.json.bak-*"))


def test_cli_apply_rebinds_and_drops(tmp_path: Path, respx_mock: respx.MockRouter) -> None:
    home = _home(
        tmp_path,
        {"oc_ses_claimed": "nini", "oc_ses_orphan": "nini", "ses_own": "nini"},
        {
            "oc_ses_claimed": ("opencode", "ses_claimed"),
            "oc_ses_orphan": ("opencode", "ses_orphan"),
            "ses_own": None,
        },
    )
    _claims(respx_mock, "http://daemon", {"opencode": ["oc_ses_claimed"]})

    assert main(["--home", str(home), "--url", "http://daemon", "--apply"]) == 0
    assert json.loads((home / "agents.json").read_text(encoding="utf-8")) == {
        "oc_ses_claimed": "opencode",
        "ses_own": "nini",
    }


def test_cli_refuses_when_the_daemon_is_unreachable(
    tmp_path: Path, respx_mock: respx.MockRouter
) -> None:
    """Without the claim lists there is no oracle: refuse rather than drop everything."""
    home = _home(tmp_path, {"oc_ses_a": "nini"}, {"oc_ses_a": ("opencode", "ses_a")})
    respx_mock.get("http://daemon/api/agents/opencode/sessions").mock(
        side_effect=httpx.ConnectError("down")
    )
    assert main(["--home", str(home), "--url", "http://daemon", "--apply"]) == 2
    assert json.loads((home / "agents.json").read_text(encoding="utf-8")) == {"oc_ses_a": "nini"}


def test_claimed_ids_walks_every_page() -> None:
    calls: list[dict] = []

    class _Client:
        def get(self, url: str, params: dict) -> httpx.Response:
            calls.append(params)
            if "before" not in params:
                payload = {"items": [{"id": "a"}], "has_more": True, "next_before": "c1"}
            else:
                payload = {"items": [{"id": "b"}], "has_more": False, "next_before": None}
            return httpx.Response(200, json=payload, request=httpx.Request("GET", url))

    assert claimed_ids(_Client(), "opencode") == {"a", "b"}
    assert calls[1]["before"] == "c1"
    assert calls[0]["scope"] == "all"
    # A bound id may be a subagent session: the claim oracle must see those too.
    assert all(call["include_subagents"] == "true" for call in calls)


@pytest.mark.parametrize("status", [404, 501])
def test_claimed_ids_treats_unsupported_as_no_claims(status: int) -> None:
    class _Client:
        def get(self, url: str, params: dict) -> httpx.Response:
            return httpx.Response(status, json={"code": "x"})

    assert claimed_ids(_Client(), "opencode") == set()
