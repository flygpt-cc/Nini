"""Contract §30 over real HTTP: a delete is physical, and a second one is 404.

The runtime here is the real `nini_core` one (core-owned sqlite + event bus) and
the image goes through `POST /api/uploads`, so the bytes on disk are exactly the
ones `_prune_uploads` has to find.
"""

from __future__ import annotations

import hashlib
import sqlite3
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings

PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


@pytest.fixture
def delete_live(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[LiveServer]:
    core_api = pytest.importorskip("nini_core.api")
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    home = tmp_path / "home"
    monkeypatch.setenv("NINI_HOME", str(home))
    runtime = core_api.SqliteRuntime(
        db_path=tmp_path / "core.db",
        workspace=workspace,
        uploads_dir=home / "uploads",
    )
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    server = LiveServer(app).start()
    try:
        yield server
    finally:
        server.stop()


def rows(db_path: Path, sql: str, params: tuple = ()) -> list[tuple]:
    with sqlite3.connect(db_path) as conn:
        return list(conn.execute(sql, params))


def test_delete_removes_rows_events_and_the_upload(delete_live: LiveServer, tmp_path: Path) -> None:
    server = delete_live
    db_path = tmp_path / "core.db"
    uploads = tmp_path / "home" / "uploads"

    with httpx.Client(base_url=server.http, headers=server.headers, timeout=30) as api:
        uploaded = api.post(
            "/api/uploads?name=shot.png",
            content=PNG,
            headers={"content-type": "image/png"},
        )
        assert uploaded.status_code == 200, uploaded.text
        attachment = uploaded.json()
        sha256 = hashlib.sha256(PNG).hexdigest()
        assert attachment["sha256"] == sha256
        stored = uploads / f"{sha256}.png"
        assert stored.exists()

        session = api.post("/api/sessions", json={}).json()
        session_id = session["id"]
        prompted = api.post(
            f"/api/sessions/{session_id}/prompt",
            json={"text": "what is in this image?", "attachments": [attachment]},
        )
        assert prompted.status_code == 200, prompted.text

        # Delete while the echo turn may still be running: abort + drain + wipe.
        deleted = api.delete(f"/api/sessions/{session_id}")
        assert deleted.status_code == 200, deleted.text
        assert deleted.json() == {"ok": True, "session_id": session_id}

        assert api.get(f"/api/sessions/{session_id}").status_code == 404
        assert api.get(f"/api/sessions/{session_id}/messages").status_code == 404
        assert api.get(f"/api/sessions/{session_id}/snapshot").status_code == 404
        # The bytes are gone, so the read route answers 404 too.
        assert api.get(f"/api/uploads/{attachment['id']}").status_code == 404

        # Second DELETE: the session no longer exists → 404 (route's `not_found`).
        again = api.delete(f"/api/sessions/{session_id}")
        assert again.status_code == 404
        assert again.json() == {
            "code": "not_found",
            "message": f"unknown session {session_id}",
        }

    for table, column in (
        ("sessions", "id"),
        ("messages", "session"),
        ("parts", "session"),
        ("permissions", "session"),
        ("prompt_keys", "session"),
    ):
        assert rows(db_path, f"SELECT * FROM {table} WHERE {column}=?", (session_id,)) == []

    events = rows(db_path, "SELECT type FROM events WHERE session=?", (session_id,))
    assert [kind for (kind,) in events] == ["session.deleted"]
    assert not stored.exists()
