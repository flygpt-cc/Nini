"""Temporary debug copy of the flaky adoption test (to be deleted)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import test_core_agent as tca


@pytest.fixture
def offline_provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))


def test_debug_adopt(tmp_path: Path, offline_provider: None) -> None:
    with tca._client(tca._app(tmp_path, tca._single_core_config())) as client:
        created = client.post("/api/sessions", json={"title": "old history"})
        assert created.status_code == 201, created.text
        session_id = created.json()["id"]
        assert created.json().get("agent") is None

    app = tca._app(tmp_path, tca._multi_config())
    with tca._client(app) as client:
        prompted = client.post(f"/api/sessions/{session_id}/prompt", json={"text": "still here"})
        fetched = client.get(f"/api/sessions/{session_id}").json()
        _ = fetched["agent"]
        _ = json.loads((tmp_path / "home" / "agents.json").read_text(encoding="utf-8"))
        snapshot = client.get(f"/api/sessions/{session_id}/snapshot").json()
        texts = [
            part.get("text") or ""
            for message in snapshot["messages"]
            for part in message.get("parts") or []
        ]
        if not any("still here" in text for text in texts):
            print("PROMPT:", prompted.status_code, prompted.text[:200])
            print("SNAPSHOT:", json.dumps(snapshot, ensure_ascii=False)[:1500])
            import glob
            import sqlite3

            for db in glob.glob(str(tmp_path / "**" / "*.db"), recursive=True):
                print("DB:", db)
                con = sqlite3.connect(db)
                for t in ("messages", "parts", "sessions"):
                    try:
                        rows = con.execute(f"select * from {t}").fetchall()
                        cols = (
                            [d[0] for d in con.execute(f"select * from {t} limit 1").description]
                            if rows
                            else con.execute(f"select * from {t} limit 0").description
                        )
                        print(t, "cols", [c[0] for c in cols])
                        for r in rows:
                            print("   ", [str(x)[:120] for x in r])
                    except Exception as exc:
                        print(t, "ERR", exc)
            raise AssertionError("missing prompt text")
