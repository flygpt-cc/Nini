"""T1048 — keep `docs/API.md`'s agent status table honest against the routes.

The public API doc previously said an unknown `?agent=` id is `404`, a single
agent daemon "only knows its own id" and `GET /api/agents` answers `404
agents_unsupported`. T1034/T1049/T812 changed all three. Documentation rots
silently, so this guard does two things:

* **table-vs-code**: reads the machine-readable status table from `docs/API.md`
  (§16.3 markers) and drives a real single-adapter daemon (the real routes, real
  subprocess adapter) through every row, asserting status + `code` match;
* **name-vs-code**: every error code named in the table must be a literal in
  `routes.py` (grep-level assertion), and both §9.2 / §16.3 must point at the
  authoritative contract §51.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from fastapi.testclient import TestClient
from test_t1034_agent_filter import _app_bare

ROOT = Path(__file__).resolve().parents[3]
API_DOC = ROOT / "docs" / "API.md"
ROUTES = ROOT / "apps" / "nini-service" / "nini_service" / "routes.py"


def _documented_table() -> dict[str, dict[str, dict[str, object]]]:
    text = API_DOC.read_text(encoding="utf-8")
    match = re.search(
        r"<!-- agents-status-table:start -->\s*```json\s*(\{.*?\})\s*```\s*"
        r"<!-- agents-status-table:end -->",
        text,
        re.S,
    )
    assert match, "docs/API.md §16.3 machine-readable agents-status-table not found"
    return json.loads(match.group(1))


def _check(response, documented: dict[str, object]) -> None:
    assert response.status_code == documented["status"], response.text
    body = response.json() if response.content else {}
    assert body.get("code") == documented["code"], (response.status_code, body, documented)


def test_api_doc_agents_status_table_matches_the_routes(tmp_path: Path) -> None:
    table = _documented_table()
    assert set(table) == {
        "GET /api/sessions?agent=<id>",
        "POST /api/sessions",
        "PATCH /api/sessions/{id}",
    }
    app = _app_bare(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"

        # Shape A: single adapter; its own id is `default`, the directory lists nini.
        directory = [row["id"] for row in client.get("/api/agents").json()["items"]]
        assert directory == ["nini"], directory
        servable, listed_unservable, unknown, echo = "default", "nini", "nope", "echo"

        get_rows = table["GET /api/sessions?agent=<id>"]
        _check(
            client.get("/api/sessions", params={"agent": servable}),
            get_rows["servable"],
        )
        _check(
            client.get("/api/sessions", params={"agent": listed_unservable}),
            get_rows["listed_unservable"],
        )
        _check(
            client.get("/api/sessions", params={"agent": unknown}),
            get_rows["unknown"],
        )

        post_rows = table["POST /api/sessions"]
        created = client.post("/api/sessions", json={"agent": servable, "title": "x"})
        _check(created, post_rows["servable"])
        assert created.json()["agent"] == servable
        _check(
            client.post("/api/sessions", json={"agent": listed_unservable}),
            post_rows["listed_unservable"],
        )
        _check(
            client.post("/api/sessions", json={"agent": unknown}),
            post_rows["unknown"],
        )
        _check(client.post("/api/sessions", json={"agent": echo}), post_rows["echo"])

        sid = created.json()["id"]
        patch_rows = table["PATCH /api/sessions/{id}"]
        _check(
            client.patch(f"/api/sessions/{sid}", json={"agent": listed_unservable}),
            patch_rows["listed_unservable"],
        )
        _check(
            client.patch(f"/api/sessions/{sid}", json={"agent": unknown}),
            patch_rows["unknown"],
        )
        _check(
            client.patch(f"/api/sessions/{sid}", json={"agent": echo}),
            patch_rows["echo"],
        )


def test_api_doc_agent_codes_and_cross_references_match_the_routes() -> None:
    doc = API_DOC.read_text(encoding="utf-8")
    routes = ROUTES.read_text(encoding="utf-8")
    table = _documented_table()

    codes = {
        row["code"]
        for entrypoint in table.values()
        for row in entrypoint.values()
        if row["code"] is not None
    }
    assert codes == {"unknown_agent", "agent_not_available", "invalid_agent"}
    for code in codes:
        assert f'"{code}"' in routes, f"API.md names {code}, routes.py has no such literal"
    for helper in ("_agent_catalogue", "_require_known_agent", "_require_bindable_agent"):
        assert f"def {helper}" in routes, f"routes.py lost {helper}"

    section_92 = doc.split("### 9.2", 1)[1].split("### 9.3", 1)[0]
    section_163 = doc.split("### 16.3", 1)[1].split("### 16.4", 1)[0]
    assert "contract-v1" in section_92 and "§51" in section_92
    assert "contract-v1" in section_163 and "§51" in section_163

    # The stale claims T1048 removed must not come back.
    assert "这个 daemon 没配置的 id → 404" not in doc
    assert "单 agent daemon 只认它自己那一个 id" not in doc
    assert "404 agents_unsupported" not in doc
