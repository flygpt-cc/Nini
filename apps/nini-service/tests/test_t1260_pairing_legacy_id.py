"""T873 — a hand-edited non-uuid legacy `id` must not produce an unmanageable row.

`pairing_id` is strictly 32 lowercase hex (`uuid4().hex`, T866). The legacy
`pairing.json` migration accepted any `id` string, so a row with `"entry-a"`
could be listed but `DELETE` / `PATCH` answered 404 (the shape check). Real
data has no such id (every legacy record in `~/.nini` has no `id` at all, and
`message_authors` holds 0 rows), so option A — mint a uuid4 hex for an invalid
id during migration — costs no author link.
"""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.pairing_store import PairingStore, code_sha256, is_entry_id, pairing_path
from nini_service.runtime_stub import MemoryRuntime

CODE = "AAAAA-BBBBB"


def _write_legacy(home: Path, entry_id: str) -> None:
    home.mkdir(parents=True, exist_ok=True)
    pairing_path(home).write_text(
        json.dumps(
            {
                code_sha256(CODE): {
                    "machine_id": "",
                    "client_token_hash": None,
                    "expires_at": None,
                    "id": entry_id,
                    "label": "手机",
                }
            }
        ),
        encoding="utf-8",
    )


def test_a_non_uuid_legacy_id_is_replaced_with_a_uuid_hex(tmp_path: Path) -> None:
    home = tmp_path / "home"
    _write_legacy(home, "entry-a")
    store = PairingStore(home / "nini.db", "mac-test")
    try:
        assert store.load() == 1
        entry = store.entry_for(code_sha256(CODE))
        assert entry is not None
        assert entry.id != "entry-a"
        assert is_entry_id(entry.id), entry.id
        assert entry.label == "手机"
        assert store.by_id(entry.id) is not None
    finally:
        store.close()


def test_a_valid_uuid_legacy_id_still_survives_migration(tmp_path: Path) -> None:
    home = tmp_path / "home"
    fixed = "0123456789abcdef0123456789abcdef"
    _write_legacy(home, fixed)
    store = PairingStore(home / "nini.db", "mac-test")
    try:
        assert store.load() == 1
        entry = store.entry_for(code_sha256(CODE))
        assert entry is not None and entry.id == fixed
    finally:
        store.close()


def test_a_non_uuid_legacy_row_is_listed_and_deletable(tmp_path: Path, workspace: Path) -> None:
    home = tmp_path / "home"
    _write_legacy(home, "entry-a")
    settings = Settings(home=home, workspace=workspace, e2e="required", watch_files=False)
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        listed = client.get("/api/relay/pairings")
        assert listed.status_code == 200, listed.text
        rows = listed.json()["pairings"]
        assert len(rows) == 1, rows
        pairing_id = rows[0]["pairing_id"]
        assert is_entry_id(pairing_id)
        patched = client.patch(f"/api/relay/pairings/{pairing_id}", json={"label": "改名"})
        assert patched.status_code == 200, patched.text
        deleted = client.delete(f"/api/relay/pairings/{pairing_id}")
        assert deleted.status_code == 200, deleted.text
        assert deleted.json()["revoked"] is True
