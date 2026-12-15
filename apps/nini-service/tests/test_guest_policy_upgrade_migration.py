"""T1218 — upgrading an existing guest policy must not silently lock visitors out.

T1141 made `agents.tools` deny-by-default: before it, a code already granted
`sessions.create` (chat with built-in Nini) or `agents.select` (use opencode)
could drive a tool-capable session.  After the upgrade the same code gets a
403 `agent_tools_denied` with no transition period and no message.

The chosen disposition (T1218, option C) is an explicit one-time migration:
a code that **already explicitly held** `agents.select` or `sessions.create`
(code override or user template) gets `agents.tools` added once, with a record
that is visible in the policy API and in the host-only audit ring; a code that
never held either stays denied; revoking the migrated bit later is respected
on the next boot (the migration is one-shot).
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import (
    ALLOW,
    DENY,
    GuestPolicy,
    default_states,
)
from nini_service.pairing_store import PairingStore, code_sha256
from nini_service.rpc import handle_rpc

CODE_SELECT = "code-select"
CODE_CREATE = "code-create"
CODE_OTHER = "code-other"
CODE_NEVER = "code-never"
CODE_USER = "code-user"
USER_CODE = "AAAAA-BBBBB"


def _settings(tmp_path: Path) -> Settings:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    workspace = tmp_path / "workspace"
    workspace.mkdir(exist_ok=True)
    return Settings(home=home, workspace=workspace, watch_files=False, e2e="off")


def _pre_upgrade_policy(db_path: Path, users: Any = None) -> None:
    """Write rows the way the pre-T1218 build did: no migration marker yet."""
    policy = GuestPolicy(db_path, users=users)
    try:
        policy.set_code(CODE_SELECT, {"agents.select": ALLOW})
        policy.set_code(CODE_CREATE, {"sessions.create": ALLOW})
        policy.set_code(CODE_OTHER, {"files.write": ALLOW})
    finally:
        policy.close()


def _frame(method: str, path: str) -> dict[str, Any]:
    return {"type": "rpc", "id": "r", "method": method, "path": path}


def test_upgrade_grants_agents_tools_to_codes_that_had_select_or_create(tmp_path: Path) -> None:
    db = tmp_path / "nini.db"
    _pre_upgrade_policy(db)

    policy = GuestPolicy(db).load()
    try:
        select_bits = policy.effective(CODE_SELECT)
        assert select_bits["agents.select"] == ALLOW, select_bits
        assert select_bits["agents.tools"] == ALLOW, select_bits

        create_bits = policy.effective(CODE_CREATE)
        assert create_bits["sessions.create"] == ALLOW, create_bits
        assert create_bits["agents.tools"] == ALLOW, create_bits

        # A code granted something unrelated is NOT touched.
        other_bits = policy.effective(CODE_OTHER)
        assert other_bits["files.write"] == ALLOW, other_bits
        assert other_bits["agents.tools"] == DENY, other_bits

        # A code that was never granted anything is still denied.
        never_bits = policy.effective(CODE_NEVER)
        assert never_bits["agents.tools"] == DENY, never_bits
        assert never_bits == default_states()
    finally:
        policy.close()


def test_upgrade_grant_is_only_agents_tools(tmp_path: Path) -> None:
    db = tmp_path / "nini.db"
    _pre_upgrade_policy(db)

    policy = GuestPolicy(db).load()
    try:
        before = {**default_states(), "agents.select": ALLOW}
        after = policy.effective(CODE_SELECT)
        assert after == {**before, "agents.tools": ALLOW}
    finally:
        policy.close()


def test_upgrade_migration_is_visible_in_api_and_audit(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    _pre_upgrade_policy(settings.db_path)

    async def scenario() -> None:
        app = create_app(settings=settings)
        async with app.router.lifespan_context(app):
            policy = app.state.guest_policy
            snapshot = policy.snapshot(CODE_SELECT)
            assert "agents.select" in snapshot["capabilities"], snapshot
            assert "agents.tools" in snapshot["capabilities"], snapshot

            audit = app.state.guest_audit.recent()
            records = [
                entry
                for entry in audit
                if entry.get("type") == "guest.policy.migrated"
                and entry.get("code_id") == CODE_SELECT
            ]
            assert len(records) == 1, records
            assert records[0]["capability"] == "agents.tools", records[0]
            assert records[0]["decision"] == ALLOW, records[0]
            assert records[0]["by"] == "upgrade-migration:T1218", records[0]

            listed = await handle_rpc(app, _frame("GET", "/api/policy/guest"), None)
            assert listed["status"] == 200, listed
            migrations = listed["body"]["migrations"]
            # T918: the wire names entry_id, never code_id/digest.
            assert "code_id" not in json.dumps(listed["body"])
            assert any(
                item.get("entry_id") is None and item["capability"] == "agents.tools"
                for item in migrations
            ), migrations
            forbidden = await handle_rpc(app, _frame("GET", "/api/policy/guest/denied"), None)
            assert forbidden["status"] == 200, forbidden
            assert any(
                item.get("type") == "guest.policy.migrated"
                and item.get("capability") == "agents.tools"
                for item in forbidden["body"]["items"]
            )

    asyncio.run(scenario())


def test_upgrade_migrates_codes_under_a_user_template(tmp_path: Path) -> None:
    db = tmp_path / "nini.db"
    store = PairingStore(db, "mac-test")
    user = store.create_user(name="甲")
    store.add_code(user.id, USER_CODE)
    policy = GuestPolicy(db, users=store)
    try:
        policy.set_user(user.id, {"sessions.create": ALLOW})
    finally:
        policy.close()

    reopened = GuestPolicy(db, users=store).load()
    try:
        code_id = code_sha256(USER_CODE)
        assert store.entry_for(code_id) is not None
        bits = reopened.effective(code_id)
        assert bits["sessions.create"] == ALLOW, bits
        assert bits["agents.tools"] == ALLOW, bits
    finally:
        reopened.close()
        store.close()


def test_migration_is_one_shot_and_revocation_sticks(tmp_path: Path) -> None:
    db = tmp_path / "nini.db"
    _pre_upgrade_policy(db)

    first = GuestPolicy(db).load()
    try:
        assert len(first.migrations) == 2, first.migrations
        first.set_code(CODE_SELECT, {"agents.select": ALLOW, "agents.tools": DENY})
    finally:
        first.close()

    second = GuestPolicy(db).load()
    try:
        bits = second.effective(CODE_SELECT)
        assert bits["agents.select"] == ALLOW, bits
        assert bits["agents.tools"] == DENY, bits
        assert second.migrations == [], second.migrations
    finally:
        second.close()
