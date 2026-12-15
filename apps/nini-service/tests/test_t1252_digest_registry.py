"""T918 — registry-style digest walker over pairing / policy / session endpoints.

T871's test walked a *hand-written* list of endpoints; when `/api/policy/guest*`
and `/api/sessions*` were added they were never visited. This file replaces the
"remember to add the endpoint" rule with an explicit registration table:

* every route under `/api/guest`, `/api/policy`, `/api/relay`, `/api/sessions`
  must be either **probed** here or **exempted with a written reason** — a new
  endpoint that is not registered fails this test;
* every probed answer is scanned for any live code digest, `owner_code_id`, and
  digest-shaped field names (`code_id` / `code_sha256` / `sha256` / `digest`).
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

from nini_service.pairing_store import code_sha256

CODE = "AAAAA-BBBBB"
PREFIXES = ("/api/guest", "/api/policy", "/api/relay", "/api/sessions")

#: Routes the walker actually calls and scans (template path keys).
PROBES: tuple[tuple[str, str], ...] = (
    # policy (T918)
    ("GET", "/api/policy/guest"),
    ("PUT", "/api/policy/guest"),
    ("GET", "/api/policy/guest/denied"),
    ("GET", "/api/policy/guest/audit"),
    ("GET", "/api/policy/guest/{entry_id}"),
    ("PUT", "/api/policy/guest/{entry_id}"),
    # guest roster
    ("GET", "/api/guest/users"),
    ("POST", "/api/guest/users"),
    ("GET", "/api/guest/users/{user_id}"),
    ("PATCH", "/api/guest/users/{user_id}"),
    ("PATCH", "/api/guest/users/{user_id}/role"),
    ("GET", "/api/guest/users/{user_id}/template"),
    ("PUT", "/api/guest/users/{user_id}/template"),
    ("GET", "/api/guest/codes"),
    ("POST", "/api/guest/users/{user_id}/codes"),
    ("DELETE", "/api/guest/users/{user_id}/codes/{entry_id}"),
    # relay
    ("GET", "/api/relay/status"),
    ("GET", "/api/relay/pairings"),
    ("GET", "/api/relay/channels"),
    # sessions (read/create shapes carry a session object)
    ("GET", "/api/sessions"),
    ("POST", "/api/sessions"),
    ("GET", "/api/sessions/{session_id}"),
    ("GET", "/api/sessions/{session_id}/messages"),
    ("GET", "/api/sessions/{session_id}/snapshot"),
    ("GET", "/api/sessions/{session_id}/children"),
    ("GET", "/api/sessions/{session_id}/turn"),
    ("PATCH", "/api/sessions/{session_id}"),
)

#: Registered routes that are not probed here, each with a concrete reason.
EXEMPT: dict[tuple[str, str], str] = {
    ("DELETE", "/api/guest/users/{user_id}"): "mutation ack only; walked by store tests",
    ("POST", "/api/relay/pair"): (
        "§44.3's ONE documented digest exemption (T943/T872): `id` == code_sha256(code) "
        "next to the plaintext it hashes; pinned in test_pairing_admin"
    ),
    ("POST", "/api/relay/rotate-key"): "rotation ack tested in test_pairing_admin (no creds, T907)",
    ("POST", "/api/relay/channels/{ch}/close"): "channel close ack; presence test in T1247",
    ("DELETE", "/api/relay/pairings/{pairing_id}"): "revoke ack; roster walk in this suite",
    ("POST", "/api/relay/pairings/revoke-all"): "revoke-all ack; roster walk in this suite",
    ("PATCH", "/api/relay/pairings/{pairing_id}"): "rename ack; roster walk in this suite",
    ("DELETE", "/api/sessions/{session_id}"): "delete ack, no session body",
    ("POST", "/api/sessions/{session_id}/pin"): "pin ack; session walk covered by GET",
    ("DELETE", "/api/sessions/{session_id}/pin"): "unpin ack",
    ("POST", "/api/sessions/{session_id}/loop"): "loop ack",
    ("GET", "/api/sessions/{session_id}/loop"): "loop status, no session row",
    ("DELETE", "/api/sessions/{session_id}/loop"): "loop ack",
    ("POST", "/api/sessions/{session_id}/loop/resume"): "loop ack",
    ("PATCH", "/api/sessions/{session_id}/loop"): "loop ack",
    ("GET", "/api/sessions/{session_id}/loop/audit"): "loop audit rows, no pairing/session ids",
    ("GET", "/api/sessions/{session_id}/console-log"): "console call log; exercised by model board",
    ("POST", "/api/sessions/{session_id}/compact"): "compact ack",
    ("POST", "/api/sessions/{session_id}/prompt"): "prompt receipt; covered by T825/author tests",
    ("GET", "/api/sessions/{session_id}/queue"): "queue items only",
    ("DELETE", "/api/sessions/{session_id}/queue"): "queue clear ack",
    ("DELETE", "/api/sessions/{session_id}/queue/{queue_id}"): "queue remove ack",
    ("POST", "/api/sessions/{session_id}/queue/{queue_id}/promote"): "queue promote ack",
    ("POST", "/api/sessions/{session_id}/abort"): "abort ack",
    ("POST", "/api/sessions/{session_id}/force-idle"): "force-idle ack",
}


def _route_table() -> dict[tuple[str, str], Any]:
    from nini_service.guest_api import router as guest_router
    from nini_service.guest_policy_api import router as policy_router
    from nini_service.routes import router

    seen: dict[tuple[str, str], Any] = {}
    for group in (router, guest_router, policy_router):
        for route in group.routes:
            path = str(getattr(route, "path", "") or "")
            if not path.startswith(PREFIXES):
                continue
            for verb in sorted(str(m) for m in (getattr(route, "methods", None) or ())):
                if verb in {"HEAD", "OPTIONS"}:
                    continue
                seen[(verb, path)] = route
    return seen


def test_every_pairing_policy_session_route_is_registered() -> None:
    """The registration guard: adding a new endpoint without a probe/exemption fails."""
    seen = _route_table()
    registered = set(PROBES) | set(EXEMPT)
    missing = sorted(seen.keys() - registered)
    assert missing == [], f"T918: unregistered routes under guarded prefixes: {missing}"
    stale = sorted(registered - seen.keys())
    assert stale == [], f"T918: registered but no longer served: {stale}"
    # Every probed route really is a route the app serves.
    for item in PROBES:
        assert item in seen, f"probe names a nonexistent route: {item}"


def test_no_policy_or_session_answer_carries_a_digest(client: Any, app: Any) -> None:
    guest_client = client
    store = app.state.relay.pairing
    user = guest_client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
    added = guest_client.post(f"/api/guest/users/{user['id']}/codes", json={"code": CODE})
    assert added.status_code == 200, added.text
    entry_id = added.json()["code"]["id"]
    digest = code_sha256(CODE)

    # Seed one session and messages through the real API.
    created = guest_client.post("/api/sessions", json={"title": "T918"})
    assert created.status_code == 201, created.text
    session_id = created.json()["id"]
    # Build a policy override + audit rows through the policy API.
    put_entry = guest_client.put(f"/api/policy/guest/{entry_id}", json={"files.write": "allow"})
    assert put_entry.status_code == 200, put_entry.text
    put_default = guest_client.put("/api/policy/guest", json={"default": {"pty.open": "allow"}})
    assert put_default.status_code == 200, put_default.text

    answers: dict[str, Any] = {
        "policy": guest_client.get("/api/policy/guest"),
        "policy_default_put": put_default,
        "policy_denied": guest_client.get("/api/policy/guest/denied?limit=20"),
        "policy_audit": guest_client.get("/api/policy/guest/audit?limit=20"),
        "policy_one": guest_client.get(f"/api/policy/guest/{entry_id}"),
        "policy_one_put": put_entry,
        "users": guest_client.get("/api/guest/users"),
        "user": guest_client.get(f"/api/guest/users/{user['id']}"),
        "template": guest_client.get(f"/api/guest/users/{user['id']}/template"),
        "template_put": guest_client.put(
            f"/api/guest/users/{user['id']}/template", json={"sessions.create": "allow"}
        ),
        "codes": guest_client.get("/api/guest/codes"),
        "status": guest_client.get("/api/relay/status"),
        "pairings": guest_client.get("/api/relay/pairings"),
        "channels": guest_client.get("/api/relay/channels"),
        "sessions": guest_client.get("/api/sessions?include=all"),
        "session": guest_client.get(f"/api/sessions/{session_id}"),
        "session_messages": guest_client.get(f"/api/sessions/{session_id}/messages"),
        "session_snapshot": guest_client.get(f"/api/sessions/{session_id}/snapshot"),
        "session_children": guest_client.get(f"/api/sessions/{session_id}/children"),
        "session_turn": guest_client.get(f"/api/sessions/{session_id}/turn"),
        "session_create": created,
        "session_patch": guest_client.patch(
            f"/api/sessions/{session_id}", json={"title": "T918 renamed"}
        ),
        "role": guest_client.patch(f"/api/guest/users/{user['id']}/role", json={"role": "member"}),
        "user_patch": guest_client.patch(f"/api/guest/users/{user['id']}", json={"note": "n"}),
        "user_create": guest_client.post("/api/guest/users", json={"name": "乙"}),
        "code_add": added,
        "code_revoke": guest_client.delete(f"/api/guest/users/{user['id']}/codes/{entry_id}"),
    }
    # The digest of the code really exists in the store (sanity for the scan).
    assert any(item.code_sha256 == digest for item in store.codes())

    for name, answer in answers.items():
        assert answer.status_code < 400, (name, answer.status_code, answer.text)
        text = json.dumps(answer.json(), ensure_ascii=False)
        assert digest not in text, f"T918: {name} leaked a live code digest"
        for banned in ("code_id", "owner_code_id", "code_sha256", "sha256", "digest"):
            assert banned not in text.lower(), f"T918: {name} exposes digest-shaped field {banned}"


def test_guest_owned_session_answers_never_carry_owner_code_id(app: Any) -> None:
    """T918 third exit: `owner_code_id` stays stored but never travels on the wire."""
    from nini_service.rpc import handle_rpc

    async def scenario() -> None:
        entry = app.state.relay.pairing.add(CODE)
        digest = entry.code_sha256
        app.state.guest_policy.set_code(digest, {"sessions.create": "allow"})
        actor = {"kind": "guest", "code_id": digest, "channel": "ch-t918"}
        made = await handle_rpc(
            app,
            {
                "type": "rpc",
                "id": "r1",
                "method": "POST",
                "path": "/api/sessions",
                "body": {"title": "T918 owned"},
            },
            actor,
        )
        assert made["status"] == 201, made
        assert "owner_code_id" not in json.dumps(made).lower()
        assert digest not in json.dumps(made)
        session_id = made["body"]["id"]
        # The store still records the owner digest (scope rule needs it).
        stored = app.state.runtime._sessions[session_id]
        assert stored.owner_code_id == digest
        for fid, path in (
            ("r2", f"/api/sessions/{session_id}"),
            ("r3", "/api/sessions"),
        ):
            answer = await handle_rpc(
                app, {"type": "rpc", "id": fid, "method": "GET", "path": path}, actor
            )
            assert answer["status"] == 200, answer
            assert "owner_code_id" not in json.dumps(answer).lower(), answer
            assert digest not in json.dumps(answer), answer

    asyncio.run(scenario())
