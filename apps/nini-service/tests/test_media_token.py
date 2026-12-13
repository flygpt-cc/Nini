"""`POST /api/files/raw/token` + `?mt=` on the byte pipe (contract §41.8).

The bug this closes: a media element cannot send `Authorization`, so the only
way to point one at `files.raw` was `?token=<the daemon bearer>` — a machine-wide
credential in a DOM attribute, a cache key, an address bar and an access log.

Every test below is a refusal as much as a success: the token must read exactly
the file (or directory) it was minted for, must die on schedule, must not work
as a bearer or on any other route, and must never appear in an audit record.
"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.media_token import (
    FLOOD_WINDOW,
    MEDIA_TOKEN_TTL_DEFAULT,
    MEDIA_TOKEN_TTL_MAX,
    MediaTokenAudit,
    RedactMediaTokens,
    clamp_ttl,
    install_log_redaction,
    normalize_prefix,
)

PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(64))


@pytest.fixture
def tree(workspace: Path) -> Path:
    """`a/b/ok.txt` (granted) · `a/c.txt` (not granted) · escape hatches."""
    (workspace / "a" / "b").mkdir(parents=True)
    (workspace / "a" / "b" / "ok.txt").write_text("granted\n", encoding="utf-8")
    (workspace / "a" / "b" / "clip.mp4").write_bytes(PNG)
    (workspace / "a" / "c.txt").write_text("outside the prefix\n", encoding="utf-8")
    # Inside the root, but its target is not under `a/b`.
    (workspace / "a" / "b" / "link.txt").symlink_to(workspace / "a" / "c.txt")
    return workspace


def mint(client: TestClient, path: str, **body: Any) -> dict[str, Any]:
    response = client.post("/api/files/raw/token", json={"path": path, **body})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["token"]
    assert payload["expires_at"].endswith("Z")
    assert payload["scope"]["prefix"]
    return payload


def raw_with(client: TestClient, path: str, mt: str, **kwargs: Any):
    params = {"path": path, "mt": mt}
    root = kwargs.pop("root", None)
    if root is not None:
        params["root"] = root
    return client.get("/api/files/raw", params=params, **kwargs)


def fake_clock(app: Any) -> dict[str, float]:
    """Drive expiry directly; the store reads this callable, not `time.time`."""
    clock = {"now": 1_000_000.0}
    app.state.media_tokens.bind_clock(lambda: clock["now"])
    return clock


# ----------------------------------------------------------------- ① issuance
def test_mint_returns_a_scoped_short_lived_token(client: TestClient, tree: Path) -> None:
    clock = fake_clock(client.app)
    payload = mint(client, "a/b/clip.mp4")
    assert payload["scope"]["prefix"] == "a/b/clip.mp4"
    assert Path(payload["scope"]["root"]).name == "workspace"
    # Default TTL is exactly 300 s (contract §41.8).
    expires = datetime.fromisoformat(payload["expires_at"].replace("Z", "+00:00")).timestamp()
    assert expires - clock["now"] == MEDIA_TOKEN_TTL_DEFAULT
    # A media token is not the daemon bearer: it is a separate, short-lived value.
    assert payload["token"] != client.app.state.token


def test_scope_prefix_may_be_a_directory(client: TestClient, tree: Path) -> None:
    payload = mint(client, "a/b")
    assert payload["scope"]["prefix"] == "a/b"
    assert raw_with(client, "a/b/ok.txt", payload["token"]).status_code == 200


@pytest.mark.parametrize("bad", ["", ".", "/etc", "a/../b", "a//b/../../c", "a/\x00b"])
def test_scope_junk_is_a_400_not_a_silent_widening(
    client: TestClient, tree: Path, bad: str
) -> None:
    response = client.post("/api/files/raw/token", json={"path": bad})
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "invalid_scope"


def test_requested_ttl_is_clamped_into_the_documented_window(
    client: TestClient, tree: Path
) -> None:
    clock = fake_clock(client.app)
    short = mint(client, "a/b/clip.mp4", ttl=1)
    long = mint(client, "a/b/clip.mp4", ttl=100_000)
    as_seconds = lambda value: (  # noqa: E731 - local formatting helper
        datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    )
    assert as_seconds(short["expires_at"]) - clock["now"] == 30
    assert as_seconds(long["expires_at"]) - clock["now"] == MEDIA_TOKEN_TTL_MAX


def test_default_ttl_and_clamping() -> None:
    assert clamp_ttl(None) == MEDIA_TOKEN_TTL_DEFAULT == 300
    assert clamp_ttl(1) >= 30
    assert clamp_ttl(10_000) == MEDIA_TOKEN_TTL_MAX


# ----------------------------------------------------------------- ② reading
def test_media_token_reads_the_exact_bytes(client: TestClient, tree: Path) -> None:
    payload = mint(client, "a/b/clip.mp4")
    response = raw_with(client, "a/b/clip.mp4", payload["token"])
    assert response.status_code == 200, response.text
    assert response.content == PNG
    assert response.headers["content-type"] == "video/mp4"
    head = client.head("/api/files/raw", params={"path": "a/b/clip.mp4", "mt": payload["token"]})
    assert head.status_code == 200
    assert head.content == b""


def test_range_works_with_a_media_token(client: TestClient, tree: Path) -> None:
    payload = mint(client, "a/b/clip.mp4")
    response = raw_with(client, "a/b/clip.mp4", payload["token"], headers={"Range": "bytes=0-7"})
    assert response.status_code == 206
    assert response.content == PNG[:8]


def test_bearer_only_requests_are_untouched(client: TestClient, tree: Path) -> None:
    """Compat: no `mt`, the pre-T811 `Authorization` path is byte-identical."""
    response = client.get("/api/files/raw", params={"path": "a/b/clip.mp4"})
    assert response.status_code == 200
    assert response.content == PNG


@pytest.mark.parametrize("junk", ["not-a-token", "x", "!!!", "A" * 42, "A" * 44])
def test_a_token_shaped_value_is_refused_before_any_route_runs(
    client: TestClient, tree: Path, junk: str
) -> None:
    """Junk never reaches the route: no filesystem, no audit, no `/ws` event."""
    client.app.state.media_token_audit.clear()
    response = client.get("/api/files/raw", params={"path": "a/b/clip.mp4", "mt": junk})
    assert response.status_code == 401
    assert response.json()["details"]["reason"] == "unknown"
    assert client.app.state.media_token_audit.recent() == []


def test_a_rejection_flood_is_recorded_once_per_window(client: TestClient, tree: Path) -> None:
    """An unauthenticated loop must not turn the audit ring (or /ws) into a flood."""
    client.app.state.media_token_audit.clear()
    for _ in range(40):
        assert raw_with(client, "a/b/clip.mp4", "B" * 43).status_code == 401
    rejected = [
        entry
        for entry in client.app.state.media_token_audit.recent()
        if entry["type"] == "media.token.rejected"
    ]
    assert len(rejected) == FLOOD_WINDOW


def test_unknown_token_is_401_media_token_invalid(client: TestClient, tree: Path) -> None:
    response = raw_with(client, "a/b/clip.mp4", "A" * 43)
    assert response.status_code == 401, response.text
    assert response.json()["code"] == "media_token_invalid"
    assert response.json()["details"]["reason"] == "unknown"
    assert response.headers["www-authenticate"] == "Bearer"


# ----------------------------------------------------------------- ③ expiry
def test_expired_token_is_401_and_dropped(client: TestClient, tree: Path) -> None:
    clock = fake_clock(client.app)
    payload = mint(client, "a/b/clip.mp4")
    assert raw_with(client, "a/b/clip.mp4", payload["token"]).status_code == 200
    clock["now"] += MEDIA_TOKEN_TTL_DEFAULT + 1
    response = raw_with(client, "a/b/clip.mp4", payload["token"])
    assert response.status_code == 401
    assert response.json()["details"]["reason"] == "expired"
    # Gone from the store, not merely refused: an expired grant is not re-usable.
    assert client.app.state.media_tokens.lookup(payload["token"]) is None


# ------------------------------------------------------- ④ cross-path refusal
def test_token_for_one_prefix_cannot_read_a_sibling(client: TestClient, tree: Path) -> None:
    payload = mint(client, "a/b")
    assert raw_with(client, "a/b/ok.txt", payload["token"]).status_code == 200
    response = raw_with(client, "a/c.txt", payload["token"])
    assert response.status_code == 401, response.text
    assert response.json()["details"]["reason"] == "scope"


def test_traversal_is_checked_against_the_canonical_path(client: TestClient, tree: Path) -> None:
    """`a/b/../c.txt` *starts with* `a/b/` — a string prefix would let it through."""
    payload = mint(client, "a/b")
    response = raw_with(client, "a/b/../c.txt", payload["token"])
    assert response.status_code == 401, response.text
    assert response.json()["details"]["reason"] == "scope"


def test_a_symlink_out_of_the_granted_subtree_is_refused(client: TestClient, tree: Path) -> None:
    payload = mint(client, "a/b")
    response = raw_with(client, "a/b/link.txt", payload["token"])
    assert response.status_code == 401, response.text
    assert response.json()["details"]["reason"] == "scope"


def test_a_symlink_escape_from_the_root_is_403(client: TestClient, tree: Path) -> None:
    (tree / "a" / "b" / "out.txt").symlink_to("/etc/hosts")
    payload = mint(client, "a/b")
    response = raw_with(client, "a/b/out.txt", payload["token"])
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "path_escape"


def test_a_grant_is_bound_to_its_root(client: TestClient, tree: Path) -> None:
    (tree / "elsewhere").mkdir()
    (tree / "elsewhere" / "same.txt").write_text("other\n", encoding="utf-8")
    payload = mint(client, "b", root=str(tree / "a"))
    assert payload["scope"]["root"] == str((tree / "a").resolve())
    assert payload["scope"]["prefix"] == "b"
    response = raw_with(client, "b/ok.txt", payload["token"], root=str(tree / "a"))
    assert response.status_code == 200, response.text
    response = raw_with(client, "a/b/ok.txt", payload["token"])  # default root
    assert response.status_code == 401
    assert response.json()["details"]["reason"] == "root"


# ------------------------------------------------- ⑤ media tokens stay scoped
def test_media_token_is_rejected_on_every_other_route(client: TestClient, tree: Path) -> None:
    token = mint(client, "a/b/clip.mp4")["token"]
    for method, path in [
        ("GET", "/api/sessions"),
        ("GET", "/api/files/content"),
        ("GET", "/api/info"),
        ("POST", "/api/files/raw/token"),
    ]:
        response = client.request(method, path, params={"mt": token, "path": "a/b/clip.mp4"})
        assert response.status_code == 401, f"{method} {path} -> {response.status_code}"
        assert response.json()["code"] == "media_token_invalid", method + " " + path
        assert response.json()["details"]["reason"] == "wrong_route"


def test_media_token_cannot_mint_another_media_token(client: TestClient, tree: Path) -> None:
    """A media token is not a credential: it must not extend its own life."""
    token = mint(client, "a/b/clip.mp4")["token"]
    response = client.post(
        "/api/files/raw/token",
        params={"mt": token},
        json={"path": "a/b/clip.mp4"},
    )
    assert response.status_code == 401
    assert response.json()["code"] == "media_token_invalid"


def test_media_token_is_not_a_bearer(client: TestClient, tree: Path) -> None:
    token = mint(client, "a/b/clip.mp4")["token"]
    response = client.get("/api/sessions", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


def test_media_token_does_not_open_a_websocket(client: TestClient, tree: Path) -> None:
    token = mint(client, "a/b/clip.mp4")["token"]
    with pytest.raises(Exception):  # noqa: B017 - starlette raises on refusal
        with client.websocket_connect(f"/ws?mt={token}"):
            pass


# ----------------------------------------------------------------- ⑥ audit
def test_issuance_is_audited_without_the_token(client: TestClient, tree: Path) -> None:
    payload = mint(client, "a/b/clip.mp4")
    entries = client.app.state.media_token_audit.recent()
    issued = [entry for entry in entries if entry["type"] == "media.token.issued"]
    assert issued, entries
    last = issued[-1]
    assert last["prefix"] == "a/b/clip.mp4"
    assert last["expires_at"] == payload["expires_at"]
    assert last["subject"] == "host"
    serialized = json.dumps(entries)
    assert payload["token"] not in serialized
    # Nor is any *fragment* of it written: the allowlist drops unknown fields.
    assert payload["token"][:12] not in serialized


def test_rejections_are_audited_without_the_token(client: TestClient, tree: Path) -> None:
    payload = mint(client, "a/b/clip.mp4")
    good = payload["token"]
    raw_with(client, "a/c.txt", good)  # scope miss
    raw_with(client, "a/b/clip.mp4", "A" * 43)  # known shape, never minted
    client.get("/api/sessions", params={"mt": good})  # wrong route
    rejected = [
        entry
        for entry in client.app.state.media_token_audit.recent()
        if entry["type"] == "media.token.rejected"
    ]
    reasons = {entry["reason"] for entry in rejected}
    assert {"scope", "unknown", "wrong_route"} <= reasons, rejected
    serialized = json.dumps(rejected)
    assert good not in serialized
    assert "bogus" not in serialized


def test_the_audit_allowlist_drops_a_token_even_if_a_caller_passes_it() -> None:
    audit = MediaTokenAudit()
    entry = audit.record("media.token.issued", prefix="a/b", token="secret-token-value")
    assert "token" not in entry
    assert "secret-token-value" not in json.dumps(entry)


# ------------------------------------------------------------- ⑦ renewal
def test_renewal_replaces_a_token_and_keeps_the_old_one_until_it_expires(
    client: TestClient, tree: Path
) -> None:
    clock = fake_clock(client.app)
    first = mint(client, "a/b/clip.mp4")
    clock["now"] += 240  # inside the TTL, inside the client's renewal window
    second = mint(client, "a/b/clip.mp4")
    assert second["token"] != first["token"]
    # Both work while the first has not expired: a renewal never interrupts a
    # player that is mid-request with the old URL.
    assert raw_with(client, "a/b/clip.mp4", first["token"]).status_code == 200
    assert raw_with(client, "a/b/clip.mp4", second["token"]).status_code == 200
    clock["now"] += 61  # 301 s after the first mint
    assert raw_with(client, "a/b/clip.mp4", first["token"]).status_code == 401
    assert raw_with(client, "a/b/clip.mp4", second["token"]).status_code == 200


# --------------------------------------------------------- ⑧ prefix helper
@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("a/b", "a/b"),
        ("a/b/", "a/b"),
        ("./a//b/", "a/b"),
        ("  a/b  ", "a/b"),
        ("a\\b", "a/b"),
    ],
)
def test_normalize_prefix_keeps_the_target_it_names(value: str, expected: str) -> None:
    assert normalize_prefix(value) == expected


# ------------------------------------------------------------ ⑨ never in logs
def test_the_access_log_keeps_the_path_and_drops_the_token() -> None:
    """uvicorn logs the query string — a 300 s token must not be in it."""
    import logging

    filter_ = RedactMediaTokens()
    record = logging.LogRecord(
        "uvicorn.access",
        logging.INFO,
        __file__,
        1,
        '%s - "%s %s HTTP/%s" %d',
        (
            "127.0.0.1:5000",
            "GET",
            "/api/files/raw?path=a%2Fclip.mp4&mt=SECRET-VALUE&root=%2Fw",
            "1.1",
            200,
        ),
        None,
    )
    assert filter_.filter(record) is True
    line = record.getMessage()
    assert "SECRET-VALUE" not in line
    assert "mt=<redacted>" in line
    # Everything that answers "which request" survives.
    assert "path=a%2Fclip.mp4" in line
    assert "root=%2Fw" in line
    assert "200" in line


def test_log_redaction_is_idempotent_and_leaves_other_records_alone() -> None:
    import logging

    first = install_log_redaction("nini.test.access")
    second = install_log_redaction("nini.test.access")
    assert first is second, "one filter, no matter how often main() runs"
    record = logging.LogRecord(
        "nini.test.access", logging.INFO, __file__, 1, "plain %s", ("no query",), None
    )
    assert first.filter(record) is True
    assert record.getMessage() == "plain no query"
