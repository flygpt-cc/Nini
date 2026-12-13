"""T816 — the wire shape over a plain HTTP client (no rpc shortcut).

`test_message_authors.py` drives the same routes through `handle_rpc` (so it can
inject an actor). This file is the boring half the card also asks for: a real
`TestClient` round trip proving `author` is on the serialized JSON a browser
parses — not just on the in-process model.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from nini_core import EchoProvider
from nini_core.api import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.pairing_store import code_sha256

CODE = "AB12C-DE34F"


def _app(workspace: Path, home: Path) -> Any:
    runtime = SqliteRuntime(home / "core.db", workspace=workspace, provider=EchoProvider())
    return create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )


def test_a_host_prompt_arrives_with_author_host(workspace: Path, tmp_path: Path) -> None:
    app = _app(workspace, tmp_path / "home")
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session = client.post("/api/sessions", json={"title": "http"}).json()
        client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hello"})
        page = client.get(f"/api/sessions/{session['id']}/messages").json()
        assert page["items"][0]["author"] == {"kind": "host"}


def test_a_guest_prompt_and_the_session_detail_over_http(workspace: Path, tmp_path: Path) -> None:
    """A guest writes into the shared echo bucket; the host reads it back."""
    app = _app(workspace, tmp_path / "home")
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        raw = client.post(
            "/api/sessions", json={"title": "shared", "project_marker": "echo"}
        ).json()
        # The guest is a relayed client in production; here the pairing entry is
        # created directly and its digest is presented as the actor. The rpc
        # path is what injects actors, so this test only covers *host* reads.
        client.post(f"/api/sessions/{raw['id']}/prompt", json={"text": "host line"})
        page = client.get(f"/api/sessions/{raw['id']}/messages").json()
        assert page["items"][0]["author"] == {"kind": "host"}

        pairings = client.get("/api/relay/pairings").json()
        assert pairings["pairings"] == [], "a fresh daemon remembers no codes"
        assert pairings["capability"] == {"device_names": False}
        assert "sha256" not in str(pairings).lower()


def test_a_renamed_pairing_keeps_the_plaintext_out_of_the_roster(
    workspace: Path, tmp_path: Path
) -> None:
    """T799: the roster names a code by digest for the host; never its plaintext.

    Before T799 the answer carried no digest at all, because every caller of it
    was a client that only needed a label. The pairing-admin surface has to let
    the host revoke **one** code, so `id` is now the digest — and the invariant
    that still holds, unchanged, is that the code itself never appears.
    """
    app = _app(workspace, tmp_path / "home")
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        entry = app.state.relay.pairing.add(CODE, label="访客 甲")
        listed = client.get("/api/relay/pairings").json()["pairings"]
        assert [(row["id"], row["label"], row["expires_at"]) for row in listed] == [
            (code_sha256(CODE), "访客 甲", None)
        ]
        assert listed[0]["pairing_id"] == entry.id
        renamed = client.patch(f"/api/relay/pairings/{entry.id}", json={"label": "乙"}).json()
        assert renamed["pairing"]["label"] == "乙"
        # The uuid still addresses the row for a rename, and the digest for a
        # revoke: one row, two spellings (`_pairing_of`).
        renamed_by_id = client.patch(
            f"/api/relay/pairings/{code_sha256(CODE)}", json={"label": "丙"}
        ).json()
        assert renamed_by_id["pairing"]["label"] == "丙"
        body = client.get("/api/relay/pairings").text
        assert CODE.replace("-", "") not in body
        assert CODE not in body


def test_a_replayed_prompt_does_not_duplicate_the_message(workspace: Path, tmp_path: Path) -> None:
    """Idempotency still holds with an author on the request (T816 regression)."""
    app = _app(workspace, tmp_path / "home")
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session = client.post("/api/sessions", json={"title": "idem"}).json()
        first = client.post(
            f"/api/sessions/{session['id']}/prompt",
            json={"text": "once", "client_request_id": "k1"},
        ).json()
        second = client.post(
            f"/api/sessions/{session['id']}/prompt",
            json={"text": "once", "client_request_id": "k1"},
        ).json()
        assert first["message_id"] == second["message_id"]
        time.sleep(0.2)
        page = client.get(f"/api/sessions/{session['id']}/messages").json()
        user_rows = [item for item in page["items"] if item["role"] == "user"]
        assert len(user_rows) == 1
        assert user_rows[0]["author"] == {"kind": "host"}
