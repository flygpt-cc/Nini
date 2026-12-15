"""T834 — `/api/info.effective`: the caller's **own** effective capability bits.

Before this task `/api/info.capabilities` only described what the *daemon* can
serve, never what *this caller* may do. A guest had no way to read its own
policy (`/api/policy/**` is host-only by construction), so every client had to
guess from the contract defaults — and the contract defaults say
`sessions.create` / `projects.select` are `deny`. A host who grants
`sessions.create` to one code therefore saw a client that still rendered the
"new session" entry as disabled, and an *old* daemon with both the feature bit
and no policy sentinel made the client guess the other way (click → 403).

The fix is additive and keeps one meaning per field:

* `capabilities` — unchanged: what **this daemon** serves (the feature bits).
* `effective` — new: `{capabilities: [...], source: "host|code|user|default"}`,
  the bits **this caller** may actually use, and which tier they came from.

These tests pin the five things the task card named: a granted bit appears for
the granted code only, the snapshot follows a user-template change without a
reconnect, the host is unchanged (all 36 bits), a guest never learns anything
about another pairing, and the host-only endpoints keep refusing a member.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import (
    ALLOW,
    CAPABILITIES,
    DEFAULT_ALLOW,
    DENY,
    resolve_actor,
)
from nini_service.pairing_store import code_sha256
from nini_service.rpc import handle_rpc
from nini_service.runtime_stub import MemoryRuntime

CODE_A = "AAAAA-BBBBB"
CODE_B = "CCCCC-DDDDD"

SOURCES = {"host", "code", "user", "default"}

#: Contract §48.2 (T865): conditional policy bit → the `/api/info.capabilities`
#: feature bit the daemon must also serve. Kept in the test so it pins the
#: documented contract instead of mirroring the implementation constant.
DAEMON_GATES = {
    "pty.open": "pty",
    "shell.jobs": "shell.background",
    "projects.list": "projects.list",
    "media.generate": "media.generate",
    "questions.answer": "questions",
    "agents.manage": "agents.manage",
    "pairing.manage": "relay.pairings",
    "restart": "service.restart",
    "insights.read": "insights.context",
    "imports.run": "import.opencode",
    "workspaces.manage": "workspaces",
    "mcp.manage": "mcp",
    "guest.policy": "guest.policy",
}


# ------------------------------------------------------------------- helpers
def _app(tmp_path: Path, workspace: Path) -> Any:
    """A real app: the roster/policy rows persist to `nini.db` (not stub memory)."""
    settings = Settings(
        home=tmp_path / "home", workspace=workspace, e2e="required", watch_files=False
    )
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


def _rpc(method: str, path: str, frame_id: str = "r", body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": frame_id, "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


def _guest(code_input: str) -> dict[str, Any]:
    """The actor `resolve_actor` sees for a paired client holding `code_input`."""
    return {"kind": "guest", "code_id": code_sha256(code_input), "channel": "ch"}


async def _info(app: Any, actor: dict[str, Any] | None = None) -> dict[str, Any]:
    result = await handle_rpc(app, _rpc("GET", "/api/info"), actor)
    assert result["status"] == 200, result
    return result["body"]


def _effective(body: dict[str, Any]) -> dict[str, Any]:
    assert "effective" in body, sorted(body)
    effective = body["effective"]
    assert set(effective) == {"capabilities", "source"}, effective
    assert isinstance(effective["capabilities"], list)
    assert effective["source"] in SOURCES, effective
    # Every entry is a *bit name* of the matrix — never an id, digest or label.
    assert set(effective["capabilities"]) <= set(CAPABILITIES), effective
    return effective


def _daemon_supported(daemon_capabilities: list[str]) -> list[str]:
    """Policy bits this daemon can actually serve (T865: policy ∩ capabilities)."""
    served = set(daemon_capabilities)
    return [
        cap for cap in CAPABILITIES if (gate := DAEMON_GATES.get(cap)) is None or gate in served
    ]


def _two_codes(app: Any) -> tuple[str, str, Any]:
    """A grants `sessions.create`, B does not; both are named, one person each."""
    store = app.state.relay.pairing
    alice = store.create_user(name="甲方")
    bob = store.create_user(name="乙方")
    store.add_code(alice.id, CODE_A, label="甲方手机")
    bob_entry = store.add_code(bob.id, CODE_B, label="乙方手机")
    app.state.guest_policy.set_code(code_sha256(CODE_A), {"sessions.create": ALLOW})
    return alice.id, bob.id, bob_entry


# ------------------------------------------------- 1. the bug: a granted bit
def test_a_granted_bit_is_visible_to_that_code_only(tmp_path: Path, workspace: Path) -> None:
    """The whole point: `/api/info` answers "may **I** create a session?"."""

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _two_codes(app)
            host_body = await _info(app)
            supported = set(_daemon_supported(host_body["capabilities"]))
            granted = _effective(await _info(app, _guest(CODE_A)))
            other = _effective(await _info(app, _guest(CODE_B)))

            assert "sessions.create" in granted["capabilities"], granted
            assert granted["source"] == "code", granted
            assert "sessions.create" not in other["capabilities"], other
            # B inherits the shipped default, so the tier is `default` — not a
            # silent copy of A's code row. T865: the snapshot is the policy
            # intersection with what this daemon really serves.
            assert other["source"] == "default", other
            assert set(other["capabilities"]) == set(DEFAULT_ALLOW) & supported, other

    asyncio.run(scenario())


def test_the_shipped_defaults_are_what_a_plain_guest_reads(tmp_path: Path, workspace: Path) -> None:
    """No grant anywhere: the snapshot is the contract default, not a guess."""

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            app.state.relay.pairing.create_user(name="甲")
            host_body = await _info(app)
            supported = set(_daemon_supported(host_body["capabilities"]))
            stranger = _effective(await _info(app, _guest("NOBODY-XXXXX")))
            assert stranger["source"] == "default", stranger
            assert set(stranger["capabilities"]) == set(DEFAULT_ALLOW) & supported, stranger
            # The two bits the client used to hard-code as "deny" really are off.
            assert "sessions.create" not in stranger["capabilities"]
            assert "projects.select" not in stranger["capabilities"]

    asyncio.run(scenario())


# ------------------------------------------- 2. the host is exactly as before
def test_the_host_effective_snapshot_is_policy_capabilities_intersected(
    tmp_path: Path, workspace: Path
) -> None:
    """T865: the machine owner is not policy-gated, but the daemon still gates.

    `effective` is `policy ∩ daemon_capabilities` for every caller — host included.
    A bit this daemon does not serve (e.g. `media.generate` with no generator,
    `projects.list` on the stub) must not be advertised as usable.
    """

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            body = await _info(app)
            effective = _effective(body)
            assert effective["source"] == "host", effective
            expected = _daemon_supported(body["capabilities"])
            assert set(effective["capabilities"]) == set(expected), effective
            # Order follows the §43.3 matrix, like the policy snapshot.
            assert effective["capabilities"] == expected
            # And a daemon-gated bit is really tied to the daemon feature bit.
            for cap, gate in DAEMON_GATES.items():
                assert (cap in effective["capabilities"]) == (gate in body["capabilities"]), (
                    cap,
                    gate,
                )

    asyncio.run(scenario())


def test_effective_tracks_the_pty_and_shell_background_daemon_capabilities(
    tmp_path: Path, workspace: Path
) -> None:
    """T865: a daemon without PTY/background shells must not advertise them."""
    from nini_service.guest_policy import ALLOW as POLICY_ALLOW

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            store = app.state.relay.pairing
            alice = store.create_user(name="甲")
            store.add_code(alice.id, CODE_A, label="甲手机")
            app.state.guest_policy.set_code(
                code_sha256(CODE_A), {"pty.open": POLICY_ALLOW, "shell.jobs": POLICY_ALLOW}
            )

            with_pty = await _info(app)
            assert "pty" in with_pty["capabilities"], with_pty["capabilities"]
            assert "shell.background" in with_pty["capabilities"], with_pty["capabilities"]
            assert "pty.open" in with_pty["effective"]["capabilities"], with_pty["effective"]
            assert "shell.jobs" in with_pty["effective"]["capabilities"], with_pty["effective"]
            guest_with_pty = _effective(await _info(app, _guest(CODE_A)))
            assert "pty.open" in guest_with_pty["capabilities"], guest_with_pty
            assert "shell.jobs" in guest_with_pty["capabilities"], guest_with_pty
            other = _effective(await _info(app, _guest(CODE_B)))
            assert "pty.open" not in other["capabilities"], other
            assert "shell.jobs" not in other["capabilities"], other

            # T865's premise: a runtime whose daemon serves no PTY/shell jobs.
            app.state.pty_available = False
            app.state.shelljobs = None
            without_pty = await _info(app)
            assert "pty" not in without_pty["capabilities"], without_pty["capabilities"]
            assert "shell.background" not in without_pty["capabilities"], without_pty[
                "capabilities"
            ]
            host_effective = _effective(without_pty)
            assert host_effective["source"] == "host", host_effective
            assert "pty.open" not in host_effective["capabilities"], host_effective
            assert "shell.jobs" not in host_effective["capabilities"], host_effective
            guest_without_pty = _effective(await _info(app, _guest(CODE_A)))
            assert "pty.open" not in guest_without_pty["capabilities"], guest_without_pty
            assert "shell.jobs" not in guest_without_pty["capabilities"], guest_without_pty

    asyncio.run(scenario())


def test_capabilities_keeps_describing_the_daemon(tmp_path: Path, workspace: Path) -> None:
    """`capabilities` is unchanged (daemon feature bits), so old clients still work.

    This is the backward-compatibility half of T834: the *old* field must not
    start meaning "what this caller may do", or every client that reads it would
    see a guest's `capabilities` shrink and conclude the daemon lost features.
    """

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _two_codes(app)
            host = await _info(app)
            visitor = await _info(app, _guest(CODE_A))
            assert host["capabilities"] == visitor["capabilities"]
            # And it is still the daemon's own list, not the policy matrix.
            assert "guest.policy" in host["capabilities"]
            assert "files.tree" in host["capabilities"]
            assert "sessions.create" not in host["capabilities"]

    asyncio.run(scenario())


# ------------------------------ 3. a template change reaches a live connection
def test_the_snapshot_follows_a_policy_change_without_a_reconnect(
    tmp_path: Path, workspace: Path
) -> None:
    """Same sealed channel, no new handshake: the next `/api/info` already agrees.

    §43.9.2 says the gate re-reads the tiers per request; `/api/info` must ask
    the same question, otherwise a client would keep a stale "disabled" button
    for as long as it stays connected.
    """

    async def scenario() -> None:
        from test_e2e import bridge  # the §17 harness: a real sealed guest channel

        async with bridge(tmp_path / "ws", tmp_path / "home", codes=(CODE_A,)) as (b, _runtime):
            pairing = b.relay.pairing
            user_id = pairing.user_for_code(code_sha256(CODE_A))
            assert user_id is not None
            b.open()
            client, _hello = await b.handshake(CODE_A)

            first = await b.rpc(client, "i1", "GET", "/api/info")
            assert first["status"] == 200, first
            assert first["body"]["effective"]["source"] == "default", first["body"]
            assert "sessions.create" in first["body"]["effective"]["capabilities"]

            policy = b.app.state.guest_policy
            # The middle tier: the *user's* template, applied to the live code.
            policy.set_user(user_id, {"sessions.create": DENY})
            second = await b.rpc(client, "i2", "GET", "/api/info")
            assert second["body"]["effective"]["source"] == "user", second["body"]
            assert "sessions.create" not in second["body"]["effective"]["capabilities"]

            policy.set_user(user_id, {"sessions.create": ALLOW})
            third = await b.rpc(client, "i3", "GET", "/api/info")
            assert "sessions.create" in third["body"]["effective"]["capabilities"]

            # The code's own override wins over the template, and the `source`
            # names the tier that decided instead of "some policy exists".
            policy.set_code(code_sha256(CODE_A), {"sessions.create": DENY})
            fourth = await b.rpc(client, "i4", "GET", "/api/info")
            assert fourth["body"]["effective"]["source"] == "code", fourth["body"]
            assert "sessions.create" not in fourth["body"]["effective"]["capabilities"]

    asyncio.run(scenario())


def test_the_snapshot_agrees_with_the_gate(tmp_path: Path, workspace: Path) -> None:
    """Every bit the snapshot advertises must pass the gate, and every absent one must not.

    A client that trusts `effective` must never be told 403 after it was told
    "allowed": that is exactly the "click → 403" half of this bug.
    """

    async def scenario() -> None:
        from test_e2e import bridge

        async with bridge(tmp_path / "ws", tmp_path / "home", codes=(CODE_A,)) as (b, _runtime):
            b.open()
            client, _hello = await b.handshake(CODE_A)
            policy = b.app.state.guest_policy
            policy.set_code(
                code_sha256(CODE_A),
                {"sessions.create": ALLOW, "projects.select": DENY, "files.write": DENY},
            )
            info = await b.rpc(client, "i1", "GET", "/api/info")
            advertised = set(info["body"]["effective"]["capabilities"])

            # Allowed per the snapshot → the gate lets a create through.
            assert "sessions.create" in advertised
            created = await b.rpc(client, "c1", "POST", "/api/sessions", {"title": "ok"})
            assert created["status"] == 201, created

            # Absent from the snapshot → the gate refuses with that bit's name.
            assert "files.write" not in advertised
            refused = await b.rpc(
                client, "f1", "PUT", "/api/files/content", {"path": "x.txt", "content": "hi"}
            )
            assert refused["status"] == 403, refused
            assert refused["body"]["capability"] == "files.write", refused

    asyncio.run(scenario())


# ----------------------------------------- 4. no leak of anybody else's pairing
def test_the_snapshot_never_names_another_pairing(tmp_path: Path, workspace: Path) -> None:
    """A's payload carries bit names only: no id, label, digest or user name of B."""

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            alice_id, bob_id, bob_entry = _two_codes(app)
            body = await _info(app, _guest(CODE_A))
            serialized = json.dumps(body, ensure_ascii=False)

            for needle in (
                bob_entry.id,
                "乙方手机",
                "乙方",
                bob_id,
                code_sha256(CODE_B),
                # A's own credential material must not come back either.
                code_sha256(CODE_A),
                alice_id,
            ):
                assert needle not in serialized, (needle, serialized)

            # The snapshot is exactly two keys, both of them self-description.
            assert set(body["effective"]) == {"capabilities", "source"}

    asyncio.run(scenario())


def test_an_unknown_code_gets_the_default_and_no_row_of_anybody_else(
    tmp_path: Path, workspace: Path
) -> None:
    """A forged/stale digest must not be promoted by accident."""

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _two_codes(app)
            effective = _effective(await _info(app, _guest("GHOSTC-ODE00")))
            assert effective["source"] == "default", effective
            assert "sessions.create" not in effective["capabilities"]

    asyncio.run(scenario())


# --------------------------------------- 5. host-only endpoints keep refusing
@pytest.mark.parametrize(
    ("path", "role"),
    [
        ("/api/policy/guest", "member"),
        ("/api/policy/guest", "admin"),
        ("/api/policy/guest/denied", "member"),
        ("/api/guest/users", "member"),
        ("/api/guest/users", "admin"),
    ],
)
def test_a_guest_cannot_reach_a_host_only_endpoint(
    tmp_path: Path, workspace: Path, path: str, role: str
) -> None:
    """`admin` is a *guest* role; only the machine owner reads the policy (§43.9.6).

    Reading somebody else's bits — or the whole matrix — stays impossible, which
    is what makes the additive `effective` snapshot the only safe disclosure.
    """

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            store = app.state.relay.pairing
            user = store.create_user(name="甲")
            store.add_code(user.id, CODE_A, label="手机")
            if role == "admin":
                store.set_role(user.id, "admin")
            actor = resolve_actor(app.state, _guest(CODE_A))
            assert actor["role"] == role, actor

            result = await handle_rpc(app, _rpc("GET", path), actor)
            assert result["status"] == 403, result
            assert result["body"]["code"] == "guest_forbidden", result
            assert result["body"]["reason"] == "host_only", result

    asyncio.run(scenario())


def test_the_same_guest_still_reads_its_own_snapshot(tmp_path: Path, workspace: Path) -> None:
    """Refusing the policy API is not "refusing to say what I may do" (the point)."""

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _two_codes(app)
            effective = _effective(await _info(app, _guest(CODE_A)))
            assert "sessions.create" in effective["capabilities"]
            refused = await handle_rpc(app, _rpc("GET", "/api/policy/guest"), _guest(CODE_A))
            assert refused["status"] == 403, refused

    asyncio.run(scenario())
