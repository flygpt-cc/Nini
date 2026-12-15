"""T824 — guest users, their codes, and the three-tier policy.

Before this task a pairing code *was* the identity: one JSON file, one record per
code, and a policy keyed only by that digest. The product needs the opposite —
one *person* with a phone and a laptop — so the roster is now `guest_users`
(one row per person, codes in a JSON column) and the policy resolves
`code override > user template > default`. This file pins the behaviours the
task card named, in the order it named them, and the two invariants that make
the column layout safe:

* **no lost update**: two writers adding a code to the same user must both
  survive. `codes` is a read-modify-write of a whole column, so every writer
  takes `BEGIN IMMEDIATE`; without it the later write wins and a pairing code
  becomes silently unusable.
* **no invented identity**: a code is stable (`PairingEntry.id`), a user created
  by the migration is named `未命名`, and `code_id` (a digest) never appears in
  a public pairing projection **or in any roster answer** (T871: a digest is the
  credential, so it is addressed by `id` and never sent — see the last two
  tests of this file).
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import (
    ALLOW,
    CAPABILITIES,
    DENY,
    GuestPolicy,
    is_super_admin,
    policy_path,
    resolve_actor,
)
from nini_service.pairing_store import (
    PLACEHOLDER_NAME,
    LastAdmin,
    NameConflict,
    PairingStore,
    UnknownUser,
    UserHasActiveCodes,
    code_sha256,
    digest_bytes,
    iso_utc,
    pairing_path,
)
from nini_service.rpc import handle_rpc
from nini_service.runtime_stub import MemoryRuntime

CODE_A = "AAAAA-BBBBB"
CODE_B = "CCCCC-DDDDD"
CODE_C = "EEEEE-FFFFF"


# ------------------------------------------------------------------- helpers
def _store(tmp_path: Path, *, machine: str = "mac-test", persist: bool = True) -> PairingStore:
    return PairingStore(tmp_path / "nini.db", machine, persist=persist)


def _app(tmp_path: Path, workspace: Path, *, e2e: str = "required") -> Any:
    """A real app with the pairing store persisting to `nini.db` (not the stub memory)."""
    settings = Settings(home=tmp_path / "home", workspace=workspace, e2e=e2e, watch_files=False)
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


@pytest.fixture
def guest_app(tmp_path: Path, workspace: Path) -> Any:
    return _app(tmp_path, workspace)


@pytest.fixture
def guest_client(guest_app: Any) -> TestClient:
    with TestClient(guest_app) as client:
        client.headers["Authorization"] = f"Bearer {guest_app.state.token}"
        yield client


def _rpc(method: str, path: str, frame_id: str = "r", body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": frame_id, "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


# 1 -------------------------------------------------------------------------
def test_two_codes_can_belong_to_one_person(tmp_path: Path) -> None:
    """Two codes attached to one user: the roster stays one row, `codes` has 2."""
    store = _store(tmp_path)
    user = store.create_user(name="甲", note="朋友的手机和电脑")
    first = store.add_code(user.id, CODE_A, label="手机")
    second = store.add_code(user.id, CODE_B, label="电脑")
    assert first.user_id == second.user_id == user.id
    assert first.id != second.id

    users = store.users()
    assert len(users) == 1
    assert [entry.label for entry in users[0].codes] == ["手机", "电脑"]
    assert len(users[0].as_json()["codes"]) == 2
    # One person = one quota = one template, whatever device they hold.
    assert len(store.digests()) == 2
    assert store.user_for_code(code_sha256(CODE_A)) == user.id
    assert store.user_for_code(code_sha256(CODE_B)) == user.id


# 2 -------------------------------------------------------------------------
def test_two_concurrent_writers_never_lose_a_code(tmp_path: Path) -> None:
    """`codes` is a whole-column read-modify-write; both writers must survive.

    Two **separate** `PairingStore` objects (two sqlite connections, exactly like
    a second writer inside the daemon) attach one code each to the same user at
    the same time. Six threads raise the pressure: with a plain autocommit
    read-then-write, at least one of them reads the old array and overwrites the
    other's code, and that code is silently unusable for ever. `BEGIN IMMEDIATE`
    inside `guest_db.txn` is what makes the array grow by six.
    """
    db = tmp_path / "nini.db"
    owner = _store(tmp_path)
    user = owner.create_user(name="甲")
    writers = [_store(tmp_path) for _ in range(5)]
    codes = [f"CODE{i}-AAAAA" for i in range(6)]
    barrier = threading.Barrier(len(codes))
    errors: list[BaseException] = []

    def attach(store: PairingStore, code: str) -> None:
        try:
            barrier.wait(timeout=10)
            store.add_code(user.id, code)
        except BaseException as exc:  # noqa: BLE001 - surfaced through `errors`
            errors.append(exc)

    threads = [
        threading.Thread(target=attach, args=(owner if index == 0 else writers[index - 1], code))
        for index, code in enumerate(codes)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=20)
    assert not errors, errors

    # Read it back through a brand-new connection: only the database counts.
    reloaded = PairingStore(db, "mac-test")
    try:
        stored = reloaded.user(user.id)
        assert stored is not None
        assert sorted(entry.code_sha256 for entry in stored.codes) == sorted(
            code_sha256(code) for code in codes
        )
        assert len(reloaded.digests()) == len(codes)
    finally:
        reloaded.close()


# 3 -------------------------------------------------------------------------
def test_a_duplicate_name_is_a_conflict(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.create_user(name="甲")
    with pytest.raises(NameConflict):
        store.create_user(name="甲")
    other = store.create_user(name="乙")
    with pytest.raises(NameConflict):
        store.update_user(other.id, name="甲")
    # Renaming to its own current name is not a conflict.
    assert store.update_user(other.id, name="乙").name == "乙"
    # The placeholder is not a name: several migrated rows share it.
    assert store.create_user().name == PLACEHOLDER_NAME
    assert len([user for user in store.users() if user.name == PLACEHOLDER_NAME]) == 1


def test_the_api_answers_409_for_a_duplicate_name(guest_client: TestClient) -> None:
    first = guest_client.post("/api/guest/users", json={"name": "甲"})
    assert first.status_code == 200, first.text
    second = guest_client.post("/api/guest/users", json={"name": "甲"})
    assert second.status_code == 409, second.text
    assert second.json()["code"] == "name_taken"

    other_id = guest_client.post("/api/guest/users", json={"name": "乙"}).json()["user"]["id"]
    patched = guest_client.patch(f"/api/guest/users/{other_id}", json={"name": "甲"})
    assert patched.status_code == 409, patched.text
    # An unchanged name is not a conflict.
    assert (
        guest_client.patch(f"/api/guest/users/{other_id}", json={"name": "乙"}).status_code == 200
    )


# 4 -------------------------------------------------------------------------
def test_resolution_is_code_then_user_then_default(tmp_path: Path) -> None:
    """All three tiers in one test, each one proving it wins over the next."""
    store = _store(tmp_path)
    user = store.create_user(name="甲")
    store.add_code(user.id, CODE_A)
    store.add_code(user.id, CODE_B)
    policy = GuestPolicy(tmp_path / "nini.db", users=store).load()
    try:
        # default: pty.open is deny out of the box.
        assert policy.state("pty.open") == DENY
        # user template: widens it for *every* code that user holds.
        policy.set_user(user.id, {"pty.open": ALLOW})
        assert policy.state("pty.open", code_sha256(CODE_A)) == ALLOW
        assert policy.state("pty.open", code_sha256(CODE_B)) == ALLOW
        # code override: narrows one code without touching the template.
        policy.set_code(code_sha256(CODE_A), {"pty.open": DENY})
        assert policy.state("pty.open", code_sha256(CODE_A)) == DENY
        assert policy.state("pty.open", code_sha256(CODE_B)) == ALLOW
        # An unknown code falls through to the default, never to somebody's row.
        assert policy.state("pty.open", "code-of-nobody") == DENY
        # And the effective map agrees with `state()` for every bit.
        effective = policy.effective(code_sha256(CODE_A))
        assert effective == {cap: policy.state(cap, code_sha256(CODE_A)) for cap in CAPABILITIES}
    finally:
        policy.close()


# 5 -------------------------------------------------------------------------
def test_a_template_change_reaches_an_already_connected_code(tmp_path: Path) -> None:
    """No reconnect: the gate asks the policy on *every* request (§43.9.2).

    Driven through the real gate: a sealed relay channel (so the actor carries
    the digest the handshake matched), then the user's template flips between
    deny and allow while the channel stays open.
    """

    async def scenario() -> None:
        from test_e2e import bridge  # the §17 harness: a real sealed guest channel

        async with bridge(tmp_path / "ws", tmp_path / "home", codes=(CODE_A,)) as (b, _runtime):
            pairing = b.relay.pairing
            user_id = pairing.user_for_code(code_sha256(CODE_A))
            assert user_id is not None
            # A second device of the same person proves this is the *user* tier.
            pairing.add_code(user_id, CODE_B)
            b.open()
            client, _hello = await b.handshake(CODE_A)
            allowed = await b.rpc(client, "r1", "POST", "/api/sessions", {"title": "before"})
            assert allowed["status"] == 201, allowed

            policy = b.app.state.guest_policy
            policy.set_user(user_id, {"sessions.create": DENY})
            refused = await b.rpc(client, "r2", "POST", "/api/sessions", {"title": "after"})
            assert refused["status"] == 403, refused
            assert refused["body"]["capability"] == "sessions.create"

            # The other code of the same person is treated identically, on a
            # channel that was opened *before* the change.
            b.open("ch_second")
            other, _ = await b.handshake(CODE_B, ch="ch_second")
            refused_other = await b.rpc(
                other, "r3", "POST", "/api/sessions", {"title": "after"}, ch="ch_second"
            )
            assert refused_other["status"] == 403, refused_other

            policy.set_user(user_id, {"sessions.create": ALLOW})
            again = await b.rpc(client, "r4", "POST", "/api/sessions", {"title": "again"})
            assert again["status"] == 201, again

    asyncio.run(scenario())


# 6 -------------------------------------------------------------------------
def test_disabling_a_user_removes_every_digest_and_keeps_the_rows(tmp_path: Path) -> None:
    """`enabled=0` is a handshake refusal, not a delete (§43.9.3)."""
    store = _store(tmp_path)
    user = store.create_user(name="甲")
    store.add_code(user.id, CODE_A)
    store.add_code(user.id, CODE_B)
    assert len(store.digests()) == 2

    store.update_user(user.id, enabled=False)
    assert store.digests() == [], "a disabled user's codes must not open a channel"
    assert store.entries() == []
    # History is intact: the codes are still there, still attributable.
    stored = store.user(user.id)
    assert stored is not None and stored.enabled is False
    assert len(stored.codes) == 2
    assert store.entry_for(code_sha256(CODE_A)) is not None

    store.update_user(user.id, enabled=True)
    assert len(store.digests()) == 2


# 7 -------------------------------------------------------------------------
def test_revoking_a_code_stamps_it_and_keeps_the_row(tmp_path: Path) -> None:
    store = _store(tmp_path)
    user = store.create_user(name="甲")
    phone = store.add_code(user.id, CODE_A, label="手机")
    store.add_code(user.id, CODE_B, label="电脑")

    revoked = store.revoke_code(user.id, phone.id)
    assert revoked.revoked_at is not None
    assert store.digests() == [digest_bytes(code_sha256(CODE_B))]
    # The row (and therefore the author of every message it wrote) survives.
    stored = store.user(user.id)
    assert stored is not None and len(stored.codes) == 2
    assert [entry.revoked_at is not None for entry in stored.codes] == [True, False]
    assert store.entry_for(code_sha256(CODE_A)) is not None
    # Revoking twice is idempotent, not an error.
    assert store.revoke_code(user.id, phone.id).revoked_at == revoked.revoked_at


# 8 -------------------------------------------------------------------------
def test_deleting_a_user_with_a_working_code_is_refused(tmp_path: Path) -> None:
    store = _store(tmp_path)
    active = store.create_user(name="甲")
    entry = store.add_code(active.id, CODE_A)
    with pytest.raises(UserHasActiveCodes):
        store.delete_user(active.id)
    assert store.user(active.id) is not None, "a refused delete must change nothing"

    # Revoke first: then the person can be removed (the code row goes with them,
    # which is why the refusal exists — no code may vanish un-revoked).
    store.revoke_code(active.id, entry.id)
    store.delete_user(active.id)
    assert store.user(active.id) is None
    assert store.codes() == []

    idle = store.create_user(name="乙")
    store.delete_user(idle.id)
    assert store.user(idle.id) is None
    with pytest.raises(UnknownUser):
        store.delete_user(idle.id)


def test_the_api_answers_409_then_succeeds_after_a_revoke(guest_client: TestClient) -> None:
    user = guest_client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
    added = guest_client.post(f"/api/guest/users/{user['id']}/codes", json={"code": CODE_A})
    assert added.status_code == 200, added.text
    entry_id = added.json()["code"]["id"]

    blocked = guest_client.delete(f"/api/guest/users/{user['id']}")
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["code"] == "codes_active"

    revoked = guest_client.delete(f"/api/guest/users/{user['id']}/codes/{entry_id}")
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["code"]["revoked_at"] is not None
    assert guest_client.delete(f"/api/guest/users/{user['id']}").status_code == 200


# 9 -------------------------------------------------------------------------
def test_the_legacy_pairing_file_migrates_once_and_is_never_rewritten(tmp_path: Path) -> None:
    """One record → one `未命名` user; the file is renamed, its bytes untouched."""
    home = tmp_path / "home"
    home.mkdir()
    file = pairing_path(home)
    now = 1_700_000_000.0
    document = {
        code_sha256(CODE_A): {
            "machine_id": "mac-test",
            "client_token_hash": None,
            "expires_at": None,
            "id": "entry-a",
            "label": "手机",
        },
        code_sha256(CODE_B): {
            "machine_id": "mac-test",
            "client_token_hash": "hash-b",
            "expires_at": iso_utc(now + 3600),
            "id": "entry-b",
            "label": "访客",
        },
    }
    original = json.dumps(document, indent=2) + "\n"
    file.write_text(original, encoding="utf-8")

    store = PairingStore(home / "nini.db", "mac-test", clock=lambda: now)
    try:
        assert store.load() == 2
        assert store.migrated == {"codes": 2, "users": 2}
        users = store.users()
        assert len(users) == 2
        # T860: names come from each code's label instead of three identical
        # `未命名` rows (the file had labels 手机 / 访客).
        assert {user.name for user in users} == {"手机", "访客"}
        assert {user.role for user in users} == {"member"}
        assert {user.email for user in users} == {None}  # nothing is invented
        assert {(user.token_quota_in, user.token_quota_out) for user in users} == {(None, None)}
        # The stable ids in the file survive the import (message authors point at them).
        assert {entry.id for entry in store.codes()} == {"entry-a", "entry-b"}
        assert len(store.digests()) == 2

        archived = sorted(home.glob("pairing.json.migrated.*"))
        assert len(archived) == 1, archived
        assert archived[0].read_text(encoding="utf-8") == original, "bytes are never rewritten"
        assert not file.exists()

        # Idempotent: a second open has no file to migrate and imports nothing.
        again = PairingStore(home / "nini.db", "mac-test", clock=lambda: now)
        assert again.load() == 2
        assert again.migrated == {"codes": 0, "users": 0}
        assert len(again.users()) == 2
    finally:
        store.close()


def test_the_legacy_policy_file_migrates_into_the_three_tiers(tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    file = policy_path(home)
    document = {
        "default": {"sessions.create": ALLOW, "pty.open": DENY},
        "codes": {code_sha256(CODE_A): {"files.write": ALLOW}},
    }
    original = json.dumps(document, indent=2) + "\n"
    file.write_text(original, encoding="utf-8")

    store = PairingStore(home / "nini.db", "mac-test")
    user = store.create_user(name="甲")
    store.add_code(user.id, CODE_A)
    policy = GuestPolicy(home / "nini.db", users=store).load()
    try:
        # `pty.open: deny` is the shipped default, so only the real change is stored.
        assert policy.migrated == {"default": 1, "codes": 1}
        assert policy.default()["sessions.create"] == ALLOW
        assert policy.state("files.write", code_sha256(CODE_A)) == ALLOW
        assert policy.codes() == {code_sha256(CODE_A): {"files.write": ALLOW}}
        archived = sorted(home.glob("guest-policy.json.migrated.*"))
        assert len(archived) == 1, archived
        assert archived[0].read_text(encoding="utf-8") == original
        assert not file.exists()
    finally:
        policy.close()
        store.close()


# 10 ------------------------------------------------------------------------
def test_a_damaged_pairing_file_does_not_stop_the_daemon(tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    file = pairing_path(home)
    file.write_text("{ this is not json", encoding="utf-8")

    store = PairingStore(home / "nini.db", "mac-test")
    try:
        assert store.load() == 0, "a damaged file means 'nothing to import', not a crash"
        assert store.migrated == {"codes": 0, "users": 0}
        assert file.read_text(encoding="utf-8") == "{ this is not json"
        # The daemon is still fully usable: a fresh pairing works.
        store.add(CODE_C)
        assert len(store.digests()) == 1
    finally:
        store.close()


def test_a_damaged_policy_file_falls_back_to_the_default(tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    file = policy_path(home)
    file.write_text("[1, 2, 3]", encoding="utf-8")  # valid JSON, not a policy

    policy = GuestPolicy(home / "nini.db").load()
    try:
        assert policy.state("sessions.list") == ALLOW  # the shipped default
        assert policy.state("pty.open") == DENY
        assert policy.codes() == {}
        assert file.read_text(encoding="utf-8") == "[1, 2, 3]"
    finally:
        policy.close()


# 11 ------------------------------------------------------------------------
def test_persist_off_writes_no_rows_and_migrates_nothing(tmp_path: Path) -> None:
    """`NINI_E2E=off` (`persist=False`): in-memory only, and no migration."""
    home = tmp_path / "home"
    home.mkdir()
    file = pairing_path(home)
    file.write_text(json.dumps({code_sha256(CODE_A): {"expires_at": None}}), encoding="utf-8")

    store = PairingStore(home / "nini.db", "mac-test", persist=False)
    try:
        assert store.load() == 0
        assert store.migrated == {"codes": 0, "users": 0}
        store.add(CODE_B)
        assert len(store.digests()) == 1, "kept in memory, as before"
        assert file.exists(), "a disabled feature must not touch the file"
        assert not (home / "nini.db").exists(), "and must not create the database"
    finally:
        store.close()


# 12 ------------------------------------------------------------------------
GUEST_ENDPOINTS: list[tuple[str, str]] = [
    ("GET", "/api/guest/users"),
    ("POST", "/api/guest/users"),
    ("GET", "/api/guest/users/u1"),
    ("PATCH", "/api/guest/users/u1"),
    ("DELETE", "/api/guest/users/u1"),
    ("GET", "/api/guest/users/u1/template"),
    ("PUT", "/api/guest/users/u1/template"),
    ("PATCH", "/api/guest/users/u1/role"),
    ("GET", "/api/guest/codes"),
    ("POST", "/api/guest/users/u1/codes"),
    ("DELETE", "/api/guest/users/u1/codes/abc"),
]


@pytest.mark.parametrize(("method", "path"), GUEST_ENDPOINTS)
def test_a_guest_is_refused_on_every_roster_endpoint(
    guest_app: Any, method: str, path: str
) -> None:
    """A visitor that could rename/promote itself would escalate in one call."""
    guest = {"kind": "guest", "code_id": "code-A", "channel": "ch"}

    async def scenario() -> None:
        result = await handle_rpc(guest_app, _rpc(method, path, body={}), guest)
        assert result["status"] == 403, result
        assert result["body"]["code"] == "guest_forbidden", result
        assert result["body"]["reason"] == "host_only", result

    asyncio.run(scenario())


def test_the_host_route_itself_refuses_a_guest(guest_app: Any) -> None:
    """The second lock: even if the allow-list let the path through, the route says no."""
    from nini_service.errors import ApiError
    from nini_service.guest_api import _require_host

    class _Request:
        class state:  # noqa: N801 - a stand-in for `request.state`
            actor = {"kind": "guest", "code_id": "code-A", "channel": "ch"}

    with pytest.raises(ApiError) as caught:
        _require_host(_Request())
    assert caught.value.status_code == 403

    class _HostRequest:
        class state:  # noqa: N801
            actor = {"kind": "host", "code_id": None, "channel": None}

    _require_host(_HostRequest())  # must not raise


# 13 ------------------------------------------------------------------------
def test_is_super_admin_is_the_single_role_check() -> None:
    """host always; a guest only when the user behind its code is an admin."""
    assert is_super_admin(None) is True
    assert is_super_admin({"kind": "host", "code_id": None}) is True
    assert is_super_admin({"kind": "guest", "role": "admin"}) is True
    assert is_super_admin({"kind": "guest", "role": "member"}) is False
    # Unresolved is a member: fail closed, never "unknown therefore trusted".
    assert is_super_admin({"kind": "guest", "code_id": "code-A"}) is False


def test_the_role_is_resolved_from_the_guest_table(tmp_path: Path) -> None:
    store = _store(tmp_path)
    admin = store.create_user(name="管理员")
    store.add_code(admin.id, CODE_A)
    member = store.create_user(name="访客")
    store.add_code(member.id, CODE_B)
    store.set_role(admin.id, "admin")

    class _Relay:
        pairing = store

    class _State:
        relay = _Relay()

    admin_actor = resolve_actor(_State(), {"kind": "guest", "code_id": code_sha256(CODE_A)})
    assert admin_actor["role"] == "admin"
    assert is_super_admin(admin_actor) is True
    member_actor = resolve_actor(_State(), {"kind": "guest", "code_id": code_sha256(CODE_B)})
    assert member_actor["role"] == "member"
    assert is_super_admin(member_actor) is False
    # A guest whose code is unknown to this machine is a member, never an admin.
    assert resolve_actor(_State(), {"kind": "guest", "code_id": "nope"})["role"] == "member"
    # The host is not touched by the table at all.
    assert resolve_actor(_State(), None)["role"] == "host"
    store.close()


def test_the_last_admin_cannot_be_demoted(tmp_path: Path) -> None:
    store = _store(tmp_path)
    first = store.create_user(name="甲")
    second = store.create_user(name="乙")
    store.set_role(first.id, "admin")
    with pytest.raises(LastAdmin):
        store.set_role(first.id, "member")
    assert store.user(first.id).role == "admin", "a refused demotion changes nothing"

    store.set_role(second.id, "admin")
    assert store.set_role(first.id, "member").role == "member"  # another admin exists
    with pytest.raises(LastAdmin):
        store.set_role(second.id, "member")  # now *this* one is the last
    # Promoting an existing admin again is a no-op, not a 409.
    assert store.set_role(second.id, "admin").role == "admin"
    store.close()


def test_the_api_answers_409_when_demoting_the_last_admin(guest_client: TestClient) -> None:
    user = guest_client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
    promoted = guest_client.patch(f"/api/guest/users/{user['id']}/role", json={"role": "admin"})
    assert promoted.status_code == 200, promoted.text
    assert promoted.json()["user"]["role"] == "admin"
    demoted = guest_client.patch(f"/api/guest/users/{user['id']}/role", json={"role": "member"})
    assert demoted.status_code == 409, demoted.text
    assert demoted.json()["code"] == "last_admin"
    bad = guest_client.patch(f"/api/guest/users/{user['id']}/role", json={"role": "root"})
    assert bad.status_code == 422, bad.text


def test_the_info_endpoint_reports_only_the_callers_own_role(guest_app: Any) -> None:
    store = guest_app.state.relay.pairing
    user = store.create_user(name="管理员")
    store.add_code(user.id, CODE_A)
    store.set_role(user.id, "admin")

    async def scenario() -> None:
        host = await handle_rpc(guest_app, _rpc("GET", "/api/info", "h"))
        assert host["body"]["actor_role"] == "host"
        admin = await handle_rpc(
            guest_app,
            _rpc("GET", "/api/info", "a"),
            {"kind": "guest", "code_id": code_sha256(CODE_A), "channel": "ch"},
        )
        assert admin["body"]["actor_role"] == "admin"
        stranger = await handle_rpc(
            guest_app,
            _rpc("GET", "/api/info", "m"),
            {"kind": "guest", "code_id": "code-of-nobody", "channel": "ch"},
        )
        assert stranger["body"]["actor_role"] == "member"
        for body in (host["body"], admin["body"], stranger["body"]):
            assert "users" not in body and "guest_users" not in json.dumps(body)

    asyncio.run(scenario())


# 14 ------------------------------------------------------------------------
def test_the_t816_public_projection_is_unchanged(tmp_path: Path) -> None:
    """T824 must not widen what a public pairing projection carries."""
    store = _store(tmp_path)
    user = store.create_user(name="甲")
    entry = store.add_code(user.id, CODE_A, label="手机")
    public = entry.as_json()
    assert set(public) == {"id", "label", "expires_at"}
    assert public["label"] == "手机"
    assert public["expires_at"] is None
    serialized = json.dumps(public)
    assert code_sha256(CODE_A) not in serialized
    assert "sha256" not in serialized.lower()
    assert entry.machine_id not in serialized
    # The pre-T824 on-disk record still carries what a downgrade needs.
    assert {"machine_id", "client_token_hash", "expires_at", "id", "label"} == set(
        entry.to_record()
    )
    store.close()


# --------------------------------------------------------------- the API shape
def test_the_roster_round_trips_through_the_api(guest_client: TestClient) -> None:
    created = guest_client.post(
        "/api/guest/users",
        json={
            "name": "甲",
            "note": "朋友的手机",
            "avatar": "https://example.test/a.png",
            "email": "a@example.test",
            "tags": ["朋友", "qa"],
            "token_quota_in": 1000,
            "token_quota_out": 2000,
        },
    )
    assert created.status_code == 200, created.text
    user = created.json()["user"]
    assert user["name"] == "甲"
    assert user["tags"] == ["朋友", "qa"]
    assert user["role"] == "member"
    assert user["enabled"] is True
    assert user["codes"] == []

    added = guest_client.post(f"/api/guest/users/{user['id']}/codes", json={"code": CODE_A})
    assert added.status_code == 200, added.text
    # T871: the row is named by its stable id, and no digest is on the wire.
    assert "code_id" not in added.json()["code"]
    assert added.json()["code"]["id"]

    listed = guest_client.get("/api/guest/users")
    assert listed.status_code == 200
    assert listed.json()["total"] == 1
    assert len(listed.json()["items"][0]["codes"]) == 1

    patched = guest_client.patch(f"/api/guest/users/{user['id']}", json={"enabled": False})
    assert patched.status_code == 200
    assert patched.json()["user"]["enabled"] is False

    codes = guest_client.get("/api/guest/codes")
    assert codes.status_code == 200
    assert codes.json()["total"] == 1
    assert codes.json()["items"][0]["user_name"] == "甲"
    assert codes.json()["items"][0]["active"] is True

    template = guest_client.put(
        f"/api/guest/users/{user['id']}/template", json={"sessions.create": "allow"}
    )
    assert template.status_code == 200, template.text
    assert template.json()["override"] == {"sessions.create": "allow"}
    assert template.json()["effective"]["sessions.create"] == "allow"
    read_back = guest_client.get(f"/api/guest/users/{user['id']}/template")
    assert read_back.json()["override"] == {"sessions.create": "allow"}


def test_an_unknown_user_is_404_and_a_taken_code_is_409(guest_client: TestClient) -> None:
    assert guest_client.get("/api/guest/users/nope").status_code == 404
    assert guest_client.patch("/api/guest/users/nope", json={"name": "甲"}).status_code == 404
    assert guest_client.delete("/api/guest/users/nope").status_code == 404

    first = guest_client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
    second = guest_client.post("/api/guest/users", json={"name": "乙"}).json()["user"]
    assert (
        guest_client.post(
            f"/api/guest/users/{first['id']}/codes", json={"code": CODE_A}
        ).status_code
        == 200
    )
    stolen = guest_client.post(f"/api/guest/users/{second['id']}/codes", json={"code": CODE_A})
    assert stolen.status_code == 409, stolen.text
    assert stolen.json()["code"] == "code_taken"
    assert guest_client.delete(f"/api/guest/users/{first['id']}/codes/nope").status_code == 404


def test_the_roster_survives_a_restart(tmp_path: Path, workspace: Path) -> None:
    """The rows are in `nini.db`: a new daemon reads the same people back."""
    app = _app(tmp_path, workspace)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        user = client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
        added = client.post(f"/api/guest/users/{user['id']}/codes", json={"code": CODE_A})
        entry_id = added.json()["code"]["id"]
        client.patch(f"/api/guest/users/{user['id']}/role", json={"role": "admin"})

    reopened = _app(tmp_path, workspace)
    with TestClient(reopened) as client:
        client.headers["Authorization"] = f"Bearer {reopened.state.token}"
        items = client.get("/api/guest/users").json()["items"]
        assert [item["name"] for item in items] == ["甲"]
        assert items[0]["role"] == "admin"
        # T871: the stable id survives the restart (a digest is not on the wire).
        assert items[0]["codes"][0]["id"] == entry_id
        assert "code_id" not in items[0]["codes"][0]


def test_the_quota_columns_are_stored_but_not_enforced_yet(guest_client: TestClient) -> None:
    """T824 stores the quota fields; spending them is T825's task."""
    user = guest_client.post("/api/guest/users", json={"name": "甲", "token_quota_in": 10}).json()[
        "user"
    ]
    assert user["token_quota_in"] == 10
    cleared = guest_client.patch(f"/api/guest/users/{user['id']}", json={"token_quota_in": None})
    assert cleared.json()["user"]["token_quota_in"] is None


def test_the_database_row_is_the_only_source_of_truth(tmp_path: Path) -> None:
    """Every read goes to sqlite, so a second connection sees a fresh write."""
    db = tmp_path / "nini.db"
    first = PairingStore(db, "mac-test")
    second = PairingStore(db, "mac-test")
    try:
        user = first.create_user(name="甲")
        first.add_code(user.id, CODE_A)
        assert second.user_for_code(code_sha256(CODE_A)) == user.id
        assert len(second.digests()) == 1
        second.add_code(user.id, CODE_B)
        assert len(first.digests()) == 2
        # And the stored row really is one row with two codes.
        with sqlite3.connect(db) as raw:
            rows = raw.execute("SELECT codes FROM guest_users").fetchall()
        assert len(rows) == 1
        assert len(json.loads(rows[0][0])) == 2
    finally:
        first.close()
        second.close()


def test_a_revoked_code_cannot_handshake_but_still_names_its_author(tmp_path: Path) -> None:
    """Revocation is a timestamp: the credential dies, the attribution survives."""
    store = _store(tmp_path)
    user = store.create_user(name="甲")
    entry = store.add_code(user.id, CODE_A)
    store.revoke_code(user.id, entry.id)
    assert store.digests() == []
    found = store.entry_for(code_sha256(CODE_A))
    assert found is not None and found.id == entry.id
    assert found.revoked_at is not None
    store.close()


def test_an_expired_code_is_not_live(tmp_path: Path) -> None:
    now = 1_700_000_000.0
    store = PairingStore(tmp_path / "nini.db", "mac-test", clock=lambda: now)
    user = store.create_user(name="甲")
    store.add_code(user.id, CODE_A, expires_at=now + 60)
    try:
        assert len(store.digests()) == 1
        later = PairingStore(tmp_path / "nini.db", "mac-test", clock=lambda: now + 120)
        try:
            assert later.digests() == []
            assert [item.code_sha256 for item in later.codes()] == [code_sha256(CODE_A)]
        finally:
            later.close()
    finally:
        store.close()


def test_a_code_of_a_replaced_machine_identity_is_not_live(tmp_path: Path) -> None:
    """A code minted under an old `machine.json` cannot open a channel (history kept)."""
    store = _store(tmp_path)
    user = store.create_user(name="甲")
    store.add_code(user.id, CODE_A)
    # Simulate the file/row a replaced `machine.json` would leave behind, on a
    # connection of its own (the store's methods are the thing under test).
    with sqlite3.connect(tmp_path / "nini.db") as raw:
        raw.execute(
            "UPDATE guest_users SET codes = ? WHERE id = ?",
            (
                json.dumps(
                    [
                        {
                            "code_id": code_sha256(CODE_A),
                            "id": "entry-a",
                            "label": "手机",
                            "machine_id": "some-older-machine",
                            "client_token_hash": None,
                            "created_at": None,
                            "expires_at": None,
                            "revoked_at": None,
                        }
                    ]
                ),
                user.id,
            ),
        )
    try:
        assert store.digests() == []
        assert store.user(user.id) is not None
    finally:
        store.close()


def test_the_profile_patch_does_not_silently_swallow_a_role(guest_client: TestClient) -> None:
    """An unknown key is a 422: a dropped `role` would look like a promotion."""
    user = guest_client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
    response = guest_client.patch(f"/api/guest/users/{user['id']}", json={"role": "admin"})
    assert response.status_code == 422, response.text
    # The dedicated endpoint is the one that knows about the last-admin rule.
    promoted = guest_client.patch(f"/api/guest/users/{user['id']}/role", json={"role": "admin"})
    assert promoted.status_code == 200, promoted.text


def test_deleting_a_user_forgets_their_template_and_their_codes_policy(
    guest_client: TestClient, guest_app: Any
) -> None:
    user = guest_client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
    added = guest_client.post(f"/api/guest/users/{user['id']}/codes", json={"code": CODE_A})
    entry_id = added.json()["code"]["id"]
    # The policy API still keys by digest (§43.6 shape, tracked separately from
    # T871): the test supplies the code, so it can compute the key itself.
    code_id = code_sha256(CODE_A)
    guest_client.put(f"/api/guest/users/{user['id']}/template", json={"pty.open": "allow"})
    put = guest_client.put(f"/api/policy/guest/{entry_id}", json={"files.write": "allow"})
    assert put.status_code == 200, put.text
    assert code_id not in put.text
    policy = guest_app.state.guest_policy
    assert policy.user_template(user["id"]) == {"pty.open": "allow"}
    assert policy.codes() == {code_id: {"files.write": "allow"}}

    guest_client.delete(f"/api/guest/users/{user['id']}/codes/{entry_id}")
    assert guest_client.delete(f"/api/guest/users/{user['id']}").status_code == 200
    assert policy.user_template(user["id"]) == {}
    assert policy.codes() == {}


def test_a_disabled_or_revoked_code_loses_its_admin_role(tmp_path: Path) -> None:
    """`role_for_code` is fail-closed: switching a person off drops the admin bit.

    Their codes are already out of `digests()`, so an already-open channel is the
    only place the old role could survive — and it must not.
    """
    store = _store(tmp_path)
    user = store.create_user(name="甲")
    entry = store.add_code(user.id, CODE_A)
    store.set_role(user.id, "admin")
    assert store.role_for_code(code_sha256(CODE_A)) == "admin"

    store.update_user(user.id, enabled=False)
    assert store.role_for_code(code_sha256(CODE_A)) == "member"
    store.update_user(user.id, enabled=True)
    assert store.role_for_code(code_sha256(CODE_A)) == "admin"

    store.revoke_code(user.id, entry.id)
    assert store.role_for_code(code_sha256(CODE_A)) == "member"


# ----------------------------------------------- T871: a digest never leaves
#
# A pairing code is 10 Crockford chars = 32^10 ≈ 2^50; `sha256(code)` is the
# credential, so a digest on the wire is that code after ~15 hours on one 4090.
# §44.3 says no response body carries one, and this file's roster is the last
# place it still did (T871). The two tests below are the proof: one pins the
# *addressing* (a code is named by its stable `id`, never by its digest), the
# other walks **every** endpoint that answers with a code row and asserts the
# digest of every live code is absent from the serialized body.


def test_revoke_addresses_a_code_by_its_stable_id_not_its_digest(tmp_path: Path) -> None:
    """`revoke_code` takes `PairingEntry.id`; the digest is not an address.

    The stable id is what a UI row already carries (it is also the message
    author identity, §44.2), so revoking by it needs no extra concept. A
    positional index would not do: re-adding a known code moves it to the end
    of the array, and a stale index would then revoke somebody's other device.
    """
    store = _store(tmp_path)
    user = store.create_user(name="甲")
    phone = store.add_code(user.id, CODE_A, label="手机")
    laptop = store.add_code(user.id, CODE_B, label="电脑")

    with pytest.raises(KeyError):
        store.revoke_code(user.id, code_sha256(CODE_A))  # a digest is not an id

    revoked = store.revoke_code(user.id, phone.id)
    assert revoked.revoked_at is not None
    assert store.digests() == [digest_bytes(code_sha256(CODE_B))], "only the named code died"
    assert store.entry_for(code_sha256(CODE_B)) is not None, "the other device still works"

    # Re-adding a known code keeps its id, so the address a UI holds stays valid
    # (and the revocation is not undone by the re-add).
    again = store.add_code(user.id, CODE_A)
    assert again.id == phone.id
    assert store.revoke_code(user.id, phone.id).revoked_at == revoked.revoked_at  # idempotent
    # ... and this is exactly why an index would be unsafe: the re-add re-appended
    # the row, so position 0 now names the *other* device while the ids are stable.
    assert [entry.id for entry in store.user(user.id).codes] == [laptop.id, phone.id]
    store.close()


def test_no_guest_endpoint_body_carries_a_code_digest(
    guest_client: TestClient, guest_app: Any
) -> None:
    """Walk every endpoint that returns a code row: no body holds a live digest.

    This is the reverse assertion §44.3 asks for — not "the field is absent from
    `as_json()`" but "the digest of every code the callers can see does not
    appear anywhere in the answer", computed from the plaintext codes the test
    itself supplied. `GET /api/relay/pairings` is in the list because it is the
    same store behind the same host-only gate.
    """
    store = guest_app.state.relay.pairing
    user = guest_client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
    added = guest_client.post(f"/api/guest/users/{user['id']}/codes", json={"code": CODE_A})
    assert added.status_code == 200, added.text
    second = guest_client.post(f"/api/guest/users/{user['id']}/codes", json={"code": CODE_B})
    assert second.status_code == 200, second.text
    entry_id = added.json()["code"]["id"]
    assert entry_id and "code_id" not in added.json()["code"]

    answers = {
        "add": added,
        "add2": second,
        "roster": guest_client.get("/api/guest/users"),
        "one_user": guest_client.get(f"/api/guest/users/{user['id']}"),
        "create": guest_client.post("/api/guest/users", json={"name": "乙"}),
        "patch": guest_client.patch(f"/api/guest/users/{user['id']}", json={"note": "n"}),
        "role": guest_client.patch(f"/api/guest/users/{user['id']}/role", json={"role": "member"}),
        "flat": guest_client.get("/api/guest/codes"),
        "template": guest_client.get(f"/api/guest/users/{user['id']}/template"),
        "revoke": guest_client.delete(f"/api/guest/users/{user['id']}/codes/{entry_id}"),
        "pairings": guest_client.get("/api/relay/pairings"),
        "rename": guest_client.patch(f"/api/relay/pairings/{entry_id}", json={"label": "手机"}),
    }

    live = {entry.code_sha256 for entry in store.codes()}
    assert live, "sanity: there really is a digest a leak could carry"

    for name, answer in answers.items():
        assert answer.status_code < 400, (name, answer.status_code, answer.text)
        body = json.dumps(answer.json(), ensure_ascii=False)
        for digest in live:
            assert digest not in body, f"{name} answers with a live code digest"
        lowered = body.lower()
        for banned in ("code_sha256", "code_id", "sha256", "digest"):
            assert banned not in lowered, f"{name} names digest material ({banned})"

    # The digest is not an address any more either: a UI that kept one from an
    # older daemon gets a 404, not a successful revoke of somebody's device.
    stale = guest_client.delete(f"/api/guest/users/{user['id']}/codes/{code_sha256(CODE_B)}")
    assert stale.status_code == 404, stale.text


def test_t860_migration_names_unlabeled_codes_in_order(tmp_path: Path) -> None:
    """3 code-less labels -> 未命名-1/2/3; a labeled one keeps its label (stable)."""
    home = tmp_path / "home"
    home.mkdir()
    file = pairing_path(home)
    now = 1_700_000_000.0

    def record(label: str | None) -> dict[str, Any]:
        value: dict[str, Any] = {
            "machine_id": "mac-test",
            "client_token_hash": None,
            "expires_at": iso_utc(now + 3600),
            "id": f"entry-{label or 'none'}-{now}",
        }
        if label is not None:
            value["label"] = label
        return value

    document = {
        code_sha256(CODE_A): record("iPhone 15 Pro"),
        code_sha256(CODE_B): record(None),
        code_sha256(CODE_C): record(None),
    }
    file.write_text(json.dumps(document), encoding="utf-8")
    store = PairingStore(home / "nini.db", "mac-test", clock=lambda: now)
    try:
        assert store.load() == 3
        by_code = {entry.code_sha256: user.name for user in store.users() for entry in user.codes}
        assert by_code[code_sha256(CODE_A)] == "iPhone 15 Pro"
        assert by_code[code_sha256(CODE_B)] == "未命名-1"
        assert by_code[code_sha256(CODE_C)] == "未命名-2"
        names = sorted(by_code.values())

        # The file was renamed aside, so a re-open imports nothing and mints no
        # `未命名-3` (T860 idempotency).
        again = PairingStore(home / "nini.db", "mac-test", clock=lambda: now + 10)
        again.load()
        assert sorted(user.name for user in again.users()) == sorted(names)
        assert len(again.users()) == 3
    finally:
        store.close()
