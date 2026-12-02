"""opencode importer: mapping, dry-run, idempotency and the REST surface.

The source database is a fixture with one of every message type opencode writes
(``user``/``assistant``/``system``/``shell`` and the six non-dialogue types), so
the "keep / skip / count" rules from ``docs/IMPORT_OPENCODE.md`` §2.2 are pinned
without touching the developer's real database.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_core.api import SqliteRuntime
from nini_core.store import IMPORT_SOURCE_OPENCODE, SqliteStore
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.errors import ApiError
from nini_service.importers.opencode import (
    ImportOptions,
    OpencodeImporter,
    map_messages,
    map_session,
    model_display,
    session_title,
)


@pytest.fixture
def opencode_db(tmp_path: Path) -> Path:
    path = tmp_path / "opencode.db"
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE session_v2(
            id TEXT PRIMARY KEY, title TEXT, directory TEXT, model TEXT,
            time_created INTEGER, time_updated INTEGER
        );
        CREATE TABLE session_message(
            id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
            time_created INTEGER, data TEXT
        );
        """
    )
    sessions = [
        (
            "ses_a",
            None,
            "/tmp/proj/",
            json.dumps({"id": "flash", "providerID": "deepseek"}),
            1000,
            5000,
        ),
        ("ses_b", "Second", "/tmp/other", json.dumps({"id": "x", "providerID": "p"}), 2000, 9000),
        ("ses_old", "Old", "/tmp/old", None, 1000, 1000),
    ]
    conn.executemany("INSERT INTO session_v2 VALUES(?,?,?,?,?,?)", sessions)

    base64 = "A" * 500
    messages = [
        (
            "msg_user",
            "ses_a",
            "user",
            1,
            1100,
            json.dumps(
                {
                    "time": {"created": 1100},
                    "text": "hello there",
                    "files": [
                        {
                            "name": "pic.png",
                            "mime": "image/png",
                            "data": base64,
                            "source": {"type": "uri", "uri": "file:///tmp/pic.png"},
                        }
                    ],
                }
            ),
        ),
        (
            "msg_assistant",
            "ses_a",
            "assistant",
            2,
            1200,
            json.dumps(
                {
                    "time": {"created": 1200},
                    "agent": "build",
                    "model": {"id": "flash", "providerID": "deepseek"},
                    "content": [
                        {"type": "reasoning", "text": "thinking"},
                        {
                            "type": "tool",
                            "id": "call_1",
                            "name": "bash",
                            "state": {
                                "status": "completed",
                                "input": {"command": "ls"},
                                "content": [{"type": "text", "text": "ok"}],
                            },
                        },
                        {"type": "text", "text": "done"},
                    ],
                }
            ),
        ),
        ("msg_system", "ses_a", "system", 3, 1300, json.dumps({"text": "system note"})),
        (
            "msg_shell",
            "ses_a",
            "shell",
            4,
            1400,
            json.dumps(
                {
                    "command": "git status",
                    "status": "exited",
                    "exit": 0,
                    "output": {"output": "clean\n"},
                }
            ),
        ),
        ("msg_synthetic", "ses_a", "synthetic", 5, 1500, json.dumps({"text": "ignore"})),
        ("msg_compaction", "ses_a", "compaction", 6, 1600, json.dumps({"summary": "s"})),
        ("msg_idle", "ses_a", "idle", 7, 1700, json.dumps({"outcome": "idle"})),
        ("msg_switch", "ses_a", "model-switched", 8, 1800, json.dumps({"model": {}})),
        ("msg_location", "ses_a", "location-switched", 9, 1900, json.dumps({"location": {}})),
        ("msg_broken", "ses_a", "assistant", 10, 2000, "{not json"),
        ("msg_b", "ses_b", "user", 1, 2100, json.dumps({"text": "second"})),
        ("msg_old", "ses_old", "user", 1, 3000, json.dumps({"text": "old"})),
    ]
    conn.executemany("INSERT INTO session_message VALUES(?,?,?,?,?,?)", messages)
    conn.commit()
    conn.close()
    return path


@pytest.fixture
def config_file(tmp_path: Path) -> Path:
    path = tmp_path / "opencode.json"
    path.write_text(
        json.dumps(
            {
                "model": "deepseek/deepseek-flash",
                "provider": {
                    "deepseek": {"options": {"baseURL": "https://x/v1", "apiKey": "sk-secret"}}
                },
                "mcp": {
                    "mem0": {
                        "type": "local",
                        "command": ["npx", "-y", "@mem0/mcp"],
                        "environment": {"MEM0_KEY": "abc"},
                    },
                    "remote": {"type": "remote", "url": "https://example.test/sse"},
                },
            }
        ),
        encoding="utf-8",
    )
    return path


async def make_store(tmp_path: Path) -> SqliteStore:
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    return store


def importer_for(opencode_db: Path, config_file: Path, tmp_path: Path) -> OpencodeImporter:
    return OpencodeImporter(
        db_path=opencode_db,
        config_path=config_file,
        mcp_path=tmp_path / "nini" / "mcp.json",
        batch_size=3,
    )


# --------------------------------------------------------------------- mapping


def test_model_and_title_fallbacks():
    assert model_display({"id": "flash", "providerID": "deepseek"}) == "deepseek/flash"
    assert model_display("p/m") == "p/m"
    assert model_display(None) is None
    assert session_title("  ", "/a/b/c/") == "c"
    assert session_title(None, "") == "opencode session"


def test_map_session_uses_oc_prefix_and_directory_cwd(opencode_db):
    conn = sqlite3.connect(opencode_db)
    conn.row_factory = sqlite3.Row
    row = conn.execute("SELECT * FROM session_v2 WHERE id='ses_a'").fetchone()
    session = map_session(row)
    conn.close()
    assert session["id"] == "oc_ses_a"
    assert session["source_id"] == "ses_a"
    assert session["title"] == "proj"
    assert session["cwd"] == "/tmp/proj/"
    assert session["model"] == "deepseek/flash"
    assert session["created_at"].startswith("1970-01-01T00:00:01")


def test_map_messages_roles_parts_and_skipped_types(opencode_db):
    conn = sqlite3.connect(opencode_db)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT id, type, seq, time_created, data FROM session_message"
        " WHERE session_id='ses_a' ORDER BY seq"
    ).fetchall()
    conn.close()
    messages, parts = map_messages(rows, nini_session_id="oc_ses_a")
    assert [m["id"] for m in messages] == [
        "oc_msg_user",
        "oc_msg_assistant",
        "oc_msg_system",
        "oc_msg_shell",
    ]
    assert [m["role"] for m in messages] == ["user", "assistant", "system", "system"]
    assert messages[1]["content"] == "done"
    # user: text + file; assistant: reasoning + tool + text; system: text; shell: tool
    assert [part["type"] for part in parts] == [
        "text",
        "file",
        "reasoning",
        "tool",
        "text",
        "text",
        "tool",
    ]
    assert [part["idx"] for part in parts] == [0, 1, 0, 1, 2, 0, 0]
    assert parts[3]["tool"]["name"] == "bash"
    assert parts[3]["state"]["status"] == "completed"
    assert parts[-1]["tool"]["name"] == "shell"
    assert parts[-1]["state"]["exit"] == 0


def test_file_parts_never_copy_the_base64_payload(opencode_db):
    conn = sqlite3.connect(opencode_db)
    conn.row_factory = sqlite3.Row
    row = conn.execute(
        "SELECT id, type, seq, time_created, data FROM session_message WHERE id='msg_user'"
    ).fetchone()
    conn.close()
    _messages, parts = map_messages([row], nini_session_id="oc_ses_a")
    file_part = parts[1]
    assert file_part["state"]["name"] == "pic.png"
    assert file_part["state"]["data_omitted"] is True
    assert "data" not in file_part["state"]
    assert file_part["state"]["encoded_bytes"] == 500


def test_corrupt_message_json_is_skipped_not_fatal(opencode_db):
    conn = sqlite3.connect(opencode_db)
    conn.row_factory = sqlite3.Row
    row = conn.execute(
        "SELECT id, type, seq, time_created, data FROM session_message WHERE id='msg_broken'"
    ).fetchone()
    conn.close()
    messages, parts = map_messages([row], nini_session_id="oc_ses_a")
    assert messages == [] and parts == []


# ----------------------------------------------------------------------- scan


def test_dry_run_lists_sessions_with_desktop_fields(opencode_db, config_file, tmp_path):
    importer = importer_for(opencode_db, config_file, tmp_path)
    report = asyncio.run(_dry_run(importer))
    assert report["dry_run"] is True
    assert report["sessions_scanned"] == 3
    assert report["messages_scanned"] == 12
    # ses_a keeps user/assistant/system/shell, skips synthetic/compaction/idle/
    # model-switched/location-switched and one corrupt JSON row.
    assert report["messages_imported"] == 6
    assert report["messages_skipped"] == 6
    assert report["parts_imported"] == 9
    assert report["sessions_imported"] == 3
    assert {row["id"] for row in report["sessions"]} == {"ses_a", "ses_b", "ses_old"}
    first = report["sessions"][0]
    assert set(first) >= {"id", "title", "directory", "created_at", "message_count", "imported"}
    assert all(row["imported"] is False for row in report["sessions"])
    assert report["config"]["mcp_imported"] == ["mem0"]
    assert report["config"]["mcp_skipped"] == ["remote"]
    assert report["config"]["model"] == "deepseek/deepseek-flash"


async def _dry_run(importer: OpencodeImporter, **kwargs: Any) -> dict[str, Any]:
    store = MemoryStoreForScan()
    return await importer.run(store, options=ImportOptions(dry_run=True, **kwargs))


class MemoryStoreForScan:
    """Smallest object satisfying the dry-run branch (no writes happen)."""

    async def imported_session_ids(self, source: str) -> set[str]:
        return set()

    async def import_upsert(self, **_kwargs: Any) -> dict[str, int]:
        raise AssertionError("dry run must not write")

    async def import_state(self, source: str, session_id: str) -> dict[str, Any] | None:
        return None


def test_since_and_session_ids_filters(opencode_db, config_file, tmp_path):
    importer = importer_for(opencode_db, config_file, tmp_path)
    since = asyncio.run(_dry_run(importer, since=date(1970, 1, 1)))
    # time_updated is 5000/9000/1000 ms, all after 1970-01-01.
    assert since["sessions_scanned"] == 3
    only = asyncio.run(_dry_run(importer, session_ids=["ses_b", "ses_missing"]))
    assert [row["id"] for row in only["sessions"]] == ["ses_b"]
    assert "ses_missing" in {row["session_id"] for row in only["skipped"]}


def test_since_filters_on_time_updated(opencode_db, config_file, tmp_path):
    conn = sqlite3.connect(opencode_db)
    conn.execute(
        "UPDATE session_v2 SET time_updated=? WHERE id='ses_old'",
        (int(datetime(2026, 6, 1, tzinfo=UTC).timestamp() * 1000),),
    )
    conn.commit()
    conn.close()
    importer = importer_for(opencode_db, config_file, tmp_path)
    report = asyncio.run(_dry_run(importer, since=date(2026, 1, 1)))
    assert [row["id"] for row in report["sessions"]] == ["ses_old"]


# ------------------------------------------------------------------- idempotency


@pytest.mark.asyncio
async def test_import_is_idempotent_and_cursor_advances(opencode_db, config_file, tmp_path):
    importer = importer_for(opencode_db, config_file, tmp_path)
    store = await make_store(tmp_path)
    try:
        first = await importer.run(store, options=ImportOptions(include_config=False))
        assert first["sessions_imported"] == 3
        assert first["messages_imported"] == 6
        assert first["parts_imported"] == 9
        assert first["skipped_types"] == {
            "compaction": 1,
            "idle": 1,
            "invalid-json": 1,
            "location-switched": 1,
            "model-switched": 1,
            "synthetic": 1,
        }
        second = await importer.run(store, options=ImportOptions(include_config=False))
        assert second["sessions_imported"] == 0
        assert second["sessions_updated"] == 3
        assert second["messages_imported"] == 0
        assert second["parts_imported"] == 0
        assert second["messages_read"] == 0  # cursor: nothing left to read
        state = await store.import_state(IMPORT_SOURCE_OPENCODE, "ses_a")
        assert state["last_message_seq"] == 10
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_incremental_import_only_reads_new_seq(opencode_db, config_file, tmp_path):
    importer = importer_for(opencode_db, config_file, tmp_path)
    store = await make_store(tmp_path)
    try:
        await importer.run(store, options=ImportOptions(include_config=False))
        conn = sqlite3.connect(opencode_db)
        conn.execute(
            "INSERT INTO session_message VALUES(?,?,?,?,?,?)",
            ("msg_new", "ses_a", "user", 11, 2200, json.dumps({"text": "new"})),
        )
        conn.commit()
        conn.close()
        again = await importer.run(store, options=ImportOptions(include_config=False))
        assert again["messages_imported"] == 1
        assert again["messages_read"] == 1
        assert again["sessions_imported"] == 0
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_import_never_publishes_message_events(opencode_db, config_file, tmp_path):
    importer = importer_for(opencode_db, config_file, tmp_path)
    store = await make_store(tmp_path)
    try:
        await importer.run(store, options=ImportOptions(include_config=False))
        assert await store.max_seq() == 0
    finally:
        await store.close()


# ------------------------------------------------------------------------ config


@pytest.mark.asyncio
async def test_config_local_mcp_written_and_merged(opencode_db, config_file, tmp_path):
    mcp_path = tmp_path / "nini" / "mcp.json"
    mcp_path.parent.mkdir()
    mcp_path.write_text(json.dumps({"mcpServers": {"keep": {"command": "keep"}}}))
    importer = OpencodeImporter(db_path=opencode_db, config_path=config_file, mcp_path=mcp_path)
    store = await make_store(tmp_path)
    try:
        report = await importer.run(store, options=ImportOptions(include_config=True))
        assert report["config"]["mcp_imported"] == ["mem0"]
        assert report["config"]["mcp_skipped"] == ["remote"]
        data = json.loads(mcp_path.read_text())
        assert set(data["mcpServers"]) == {"keep", "mem0"}
        assert data["mcpServers"]["mem0"] == {
            "command": "npx",
            "args": ["-y", "@mem0/mcp"],
            "env": {"MEM0_KEY": "abc"},
        }
        # Provider keys are never copied out of opencode.json.
        assert "sk-secret" not in mcp_path.read_text()
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_include_config_false_does_not_touch_mcp(opencode_db, config_file, tmp_path):
    mcp_path = tmp_path / "nini" / "mcp.json"
    importer = OpencodeImporter(db_path=opencode_db, config_path=config_file, mcp_path=mcp_path)
    store = await make_store(tmp_path)
    try:
        report = await importer.run(store, options=ImportOptions(include_config=False))
        assert report["config"] == {
            "mcp_imported": [],
            "mcp_skipped": [],
            "model": None,
            "warnings": [],
        }
        assert not mcp_path.exists()
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_dry_run_does_not_write_mcp(opencode_db, config_file, tmp_path):
    mcp_path = tmp_path / "nini" / "mcp.json"
    importer = OpencodeImporter(db_path=opencode_db, config_path=config_file, mcp_path=mcp_path)
    store = await make_store(tmp_path)
    try:
        await importer.run(store, options=ImportOptions(dry_run=True))
        assert not mcp_path.exists()
        assert (await store.imported_counts(IMPORT_SOURCE_OPENCODE))["sessions"] == 0
    finally:
        await store.close()


# --------------------------------------------------------------------------- API


@pytest.fixture
def import_app(tmp_path: Path, opencode_db: Path, config_file: Path, monkeypatch):
    monkeypatch.setenv("NINI_OPENCODE_DB", str(opencode_db))
    monkeypatch.setenv("NINI_OPENCODE_CONFIG", str(config_file))
    monkeypatch.setenv("NINI_MCP_CONFIG", str(tmp_path / "home" / "mcp.json"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    runtime = SqliteRuntime(db_path=tmp_path / "home" / "nini.db", workspace=workspace)
    app = create_app(
        settings=Settings(
            home=tmp_path / "home", workspace=workspace, watch_files=False, e2e="off"
        ),
        runtime=runtime,
    )
    client = TestClient(app)
    client.__enter__()
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    try:
        yield app, client
    finally:
        client.__exit__(None, None, None)


def test_api_dry_run_then_import_then_reimport(import_app):
    app, client = import_app
    scan = client.post("/api/import/opencode", json={"dry_run": True})
    assert scan.status_code == 200, scan.text
    payload = scan.json()
    assert payload["dry_run"] is True and payload["sessions_scanned"] == 3
    assert payload["config"]["mcp_imported"] == ["mem0"]

    first = client.post("/api/import/opencode", json={"include_config": True})
    assert first.status_code == 200, first.text
    report = first.json()
    assert report["sessions_imported"] == 3
    assert report["messages_imported"] == 6
    assert Path(app.state.settings.home / "mcp.json").exists()

    sessions = client.get("/api/sessions?limit=100").json()["items"]
    assert {row["id"] for row in sessions} == {"oc_ses_a", "oc_ses_b", "oc_ses_old"}

    second = client.post("/api/import/opencode", json={"include_config": False})
    assert second.status_code == 200
    again = second.json()
    assert again["sessions_imported"] == 0
    assert again["sessions_updated"] == 3
    assert again["messages_imported"] == 0

    status = client.get("/api/import/opencode/status").json()
    assert status["counts"] == {"sessions": 3, "messages": 6}
    assert status["cursor"] == "ses_old"  # the last session processed
    assert status["running"] is False

    rescanned = client.post("/api/import/opencode", json={"dry_run": True}).json()
    assert rescanned["sessions_imported"] == 0
    assert rescanned["sessions_updated"] == 3
    assert all(row["imported"] is True for row in rescanned["sessions"])


def test_api_status_before_any_run(import_app):
    _app, client = import_app
    status = client.get("/api/import/opencode/status")
    assert status.status_code == 200
    assert status.json()["counts"] == {"sessions": 0, "messages": 0}
    assert status.json()["last_run_at"] is None


def test_api_rejects_bad_since(import_app):
    _app, client = import_app
    response = client.post("/api/import/opencode", json={"since": "yesterday"})
    assert response.status_code == 422
    assert response.json()["code"] == "validation_error"


def test_api_missing_opencode_db_is_import_failed(import_app, monkeypatch, tmp_path):
    _app, client = import_app
    monkeypatch.setenv("NINI_OPENCODE_DB", str(tmp_path / "nope.db"))
    response = client.post("/api/import/opencode", json={})
    assert response.status_code == 500
    assert response.json()["code"] == "import_failed"
    assert "not found" in response.json()["message"]


def test_api_info_reports_importing_flag(import_app):
    app, client = import_app
    assert client.get("/api/info").json()["importing"] is False
    app.state.importer.active = True
    try:
        assert client.get("/api/info").json()["importing"] is True
    finally:
        app.state.importer.active = False


@pytest.mark.asyncio
async def test_manager_is_single_flight(import_app):
    app, _client = import_app
    manager = app.state.importer
    started = asyncio.Event()
    release = asyncio.Event()

    class SlowImporter:
        async def run(self, store, *, options, progress=None):
            started.set()
            await release.wait()
            return {"sessions_imported": 0, "sessions": []}

    manager._importer_factory = lambda: SlowImporter()
    task = asyncio.create_task(manager.run(ImportOptions()))
    await started.wait()
    try:
        assert manager.active is True
        with pytest.raises(ApiError) as excinfo:
            await manager.run(ImportOptions())
        assert excinfo.value.status_code == 409
        assert excinfo.value.code == "import_busy"
    finally:
        release.set()
        await task
    assert manager.active is False


@pytest.mark.asyncio
async def test_manager_reports_stub_runtime_as_import_failed(tmp_path, opencode_db, monkeypatch):
    from nini_service.runtime_stub import MemoryRuntime

    monkeypatch.setenv("NINI_OPENCODE_DB", str(opencode_db))
    runtime = MemoryRuntime(workspace=tmp_path)
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=tmp_path, e2e="off"),
        runtime=runtime,
    )
    with pytest.raises(ApiError) as excinfo:
        await app.state.importer.run(ImportOptions())
    assert excinfo.value.status_code == 500
    assert excinfo.value.code == "import_failed"
    assert "不支持导入" in excinfo.value.message


def test_imported_messages_expose_parts_order(import_app):
    app, client = import_app
    client.post("/api/import/opencode", json={"include_config": False})
    snapshot = client.get("/api/sessions/oc_ses_a/snapshot").json()
    message = next(item for item in snapshot["messages"] if item["id"] == "oc_msg_assistant")
    assert [part["type"] for part in message["parts"]] == ["reasoning", "tool", "text"]
    assert message["parts"][1]["state"]["status"] == "completed"
