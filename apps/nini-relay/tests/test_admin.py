"""Admin dashboard: route protection, counters and the stats JSON contract.

Two product rules are pinned here:

* with no `NINI_RELAY_ADMIN_TOKEN` the dashboard does not exist (404, not 401);
* with a token, `/admin` serves only a shell — every number needs
  `Authorization: Bearer`, never `?token=`.
"""

from __future__ import annotations

import json
import re

from relay_helpers import (
    HASH_CLIENT_URL,
    agent,
    bridged,
    close_channel,
    expect_close,
    expect_error,
    recv,
    recv_frame,
    recv_type,
    register_code,
    send_frame,
    settle,
    wait_until,
)

TOKEN = "s3cret-admin-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}

SNAPSHOT_KEYS = {
    "ok",
    "name",
    "generated_at",
    "since",
    "uptime_seconds",
    "buckets",
    "machines",
    "clients",
    "pairings",
    "frames",
    "bytes",
    "errors",
    "http",
    "series",
    "machine_table",
}


def stats(api) -> dict:
    response = api.get("/admin/api/stats", headers=AUTH)
    assert response.status_code == 200, response.text
    return response.json()


def test_dashboard_is_absent_when_no_token_is_configured(client) -> None:
    for path in ("/admin", "/admin/api/stats", "/metrics"):
        response = client.get(path, headers={"Authorization": "Bearer anything"})
        assert response.status_code == 404, path
        assert response.text == "Not Found"


def test_admin_page_is_a_shell_and_needs_no_token(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    response = api.get("/admin")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == "no-store"
    page = response.text
    assert "Nini Relay" in page
    assert "/admin/api/stats" in page
    assert "Authorization" in page and "Bearer" in page
    assert "sessionStorage" in page
    assert "machine-rows" in page  # the table body
    assert "spark-frames" in page  # the time series canvas
    assert "5000" in page  # 5s poll
    # Shell only: no counters and no external resources.
    assert "mac-1" not in page
    for marker in ('src="http', "src='http", 'href="http', "href='http", "<link", "<img"):
        assert marker not in page, marker
    assert "cdn" not in page.lower()


def _i18n_packs(page: str) -> dict[str, dict[str, str]]:
    """Extract the inline I18N object (kept as strict JSON so tests can read it)."""
    match = re.search(r"var I18N = (\{.*?\});\n", page, re.S)
    assert match is not None, "admin.html must define `var I18N = {...};`"
    return json.loads(match.group(1))


def test_admin_page_ships_zh_and_en_packs(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    page = api.get("/admin").text
    packs = _i18n_packs(page)

    # Two complete packs with identical keys: no half-translated UI.
    assert set(packs) == {"zh", "en"}
    assert list(packs["zh"]) == list(packs["en"])
    assert len(packs["zh"]) >= 60
    for key, value in packs["zh"].items():
        assert value.strip(), key
        assert packs["en"][key].strip(), key
    # English mode carries no Chinese characters at all.
    for key, value in packs["en"].items():
        assert re.search(r"[\u4e00-\u9fff]", value) is None, (key, value)
    # Chinese mode really is Chinese for the chrome and the cards.
    for key in (
        "status.idle",
        "status.live",
        "live.heading",
        "metrics.machinesOnline",
        "machines.empty",
    ):
        assert re.search(r"[\u4e00-\u9fff]", packs["zh"][key]), key

    # Every element that asks for a translation references a real key.
    attr_keys = set(
        re.findall(
            r'data-i18n(?:-html|-aria-label|-placeholder)?="([^"]+)"',
            page,
        )
    )
    assert attr_keys, "static copy must go through data-i18n* attributes"
    assert attr_keys <= set(packs["zh"]), sorted(attr_keys - set(packs["zh"]))


def test_admin_page_ships_a_language_switcher(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    page = api.get("/admin").text

    # Two-segment 中 / EN control, announced as a group and stateful per button.
    assert 'role="group"' in page
    assert 'data-lang-choice="zh"' in page and 'data-lang-choice="en"' in page
    assert page.count("data-lang-choice=") == 2
    assert "aria-pressed" in page
    assert ">中</button>" in page and ">EN</button>" in page
    # Keyboard reachable = real <button type="button"> elements.
    assert page.count('class="lang-btn"') == 2
    assert 'type="button" class="lang-btn"' in page

    # Persistence key + navigator default + <html lang> synchronisation.
    assert "nini.relay.lang" in page
    assert "localStorage.getItem(LANG_KEY)" in page
    assert "localStorage.setItem(LANG_KEY, lang)" in page
    assert "navigator.language" in page
    assert "document.documentElement.lang" in page


def test_admin_page_keeps_its_csp_and_has_no_external_references(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    response = api.get("/admin")
    page = response.text

    assert response.headers["content-security-policy"] == (
        "default-src 'none'; style-src 'unsafe-inline'; "
        "script-src 'unsafe-inline'; connect-src 'self'; img-src data:"
    )
    assert response.headers["x-frame-options"] == "DENY"
    # Self-contained: inline style/script only, nothing fetched from a URL.
    # Install commands are plain text, so https://nini.flygpt.cc may appear in
    # copy, but no resource-loading tag may carry a URL.
    for tag in ("img", "link", "script", "source", "iframe"):
        for match in re.finditer(rf"<{tag}\b[^>]*>", page, re.I):
            assert not re.search(r"https?://", match.group(0)), match.group(0)
    assert 'src="http' not in page and "src='http" not in page
    assert 'href="http' not in page and "href='http" not in page
    assert "@import" not in page
    assert "url(http" not in page


INSTALL_PRODUCTS = {
    "install.cli.title": "product-cli",
    "install.pypi.title": "product-pypi",
    "install.macos.title": "product-macos",
    "install.windows.title": "product-windows",
    "install.ios.title": "product-ios",
    "install.android.title": "product-android",
    "install.relay.title": "product-relay",
}


def test_install_guide_is_visible_before_login(make_client) -> None:
    """The install manual is anonymous: outside #login/#app, above the fold."""
    _app, api = make_client(admin_token=TOKEN)
    page = api.get("/admin").text
    packs = _i18n_packs(page)

    # One section, before the login form and the token-gated data area.
    assert page.count('id="install"') == 1
    install_at = page.index('id="install"')
    assert install_at < page.index('id="login"')
    assert install_at < page.index('id="app"')
    assert 'data-i18n="install.heading"' in page

    # Seven products, each a titled card with its own anchor.
    for key, anchor in INSTALL_PRODUCTS.items():
        assert key in packs["zh"] and key in packs["en"], key
        assert f'id="{anchor}"' in page, anchor
        assert f'data-i18n="{key}"' in page, key
    assert page.count('class="install-card"') == 7

    # Every new string is bilingual and the English pack stays ASCII.
    install_keys = {key for key in packs["zh"] if key.startswith("install.")}
    assert len(install_keys) >= 40
    for key in install_keys:
        assert packs["zh"][key].strip(), key
        assert packs["en"][key].strip(), key
        assert re.search(r"[\u4e00-\u9fff]", packs["en"][key]) is None, key

    # Status labels exist for every state the manual can show.
    for key in (
        "install.status.shipped",
        "install.status.rolling",
        "install.status.review",
        "install.status.pending",
    ):
        assert key in packs["zh"] and key in packs["en"], key

    # Commands stay text (no link hijack) and are the ones we actually ship.
    assert "https://nini.flygpt.cc/install.sh" in page
    assert "pipx install nini" in page
    assert "Nini_0.1.0_aarch64.dmg" in page
    assert "Nini_0.1.0_x64-setup.exe" in page
    assert "ghcr.io/xusai2014/nini-relay:0.1.0" in page
    # Pending stores are named but carry no invented URL.
    assert "App Store" in page and "Google Play" in page


def test_install_cards_have_keyboard_copy_buttons(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    page = api.get("/admin").text

    buttons = re.findall(r"<button[^>]*class=\"copy-btn\"[^>]*>", page)
    assert len(buttons) == 5  # CLI, PyPI, macOS, Windows, relay
    for button in buttons:
        assert button.startswith('<button type="button"'), button
        assert "data-copy-target=" in button, button
        assert 'data-i18n-aria-label="install.copyAria"' in button, button
    # The two mobile cards are pending, so they have no command to copy.
    assert page.count('class="install-status pending"') == 2

    # Clipboard with an execCommand fallback and a 1.5s label flip.
    assert "navigator.clipboard.writeText" in page
    assert "document.execCommand('copy')" in page
    assert "install.copied" in page
    assert "1500" in page



def test_stats_requires_a_bearer_token(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)

    missing = api.get("/admin/api/stats")
    assert missing.status_code == 401
    assert missing.json() == {"ok": False, "error": "unauthorized"}
    assert missing.headers["www-authenticate"].startswith("Bearer")

    wrong = api.get("/admin/api/stats", headers={"Authorization": "Bearer nope"})
    assert wrong.status_code == 401

    # A query-string token is explicitly not accepted (it would hit access logs).
    query = api.get("/admin/api/stats", params={"token": TOKEN})
    assert query.status_code == 401

    ok = api.get("/admin/api/stats", headers=AUTH)
    assert ok.status_code == 200
    payload = ok.json()
    assert set(payload) == SNAPSHOT_KEYS
    assert payload["name"] == "nini-relay"
    assert payload["ok"] is True


def test_stats_reflect_agents_clients_frames_and_pairings(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    assert stats(api)["machines"]["online"] == 0

    with agent(api, "mac-1", "k1") as agent_ws:
        assert stats(api)["machines"]["online"] == 1
        assert stats(api)["machines"]["total_connects"] == 1

        code_hash = register_code(api, "mac-1", "k1")
        after_register = stats(api)
        assert after_register["pairings"]["registered"] == 1
        assert after_register["pairings"]["active"] == 1
        assert after_register["http"]["pairing_requests"] == 1

        with api.websocket_connect(HASH_CLIENT_URL.format(code_hash=code_hash)) as client_ws:
            route = recv(client_ws)
            assert route["t"] == "route"
            ch = route["ch"]
            assert recv_type(agent_ws, "open")["ch"] == ch

            after_route = stats(api)
            assert after_route["clients"] == {"online": 1, "seen": 1, "channels_total": 1}
            assert after_route["pairings"]["consumed"] == 1
            assert after_route["pairings"]["active"] == 0

            send_frame(agent_ws, ch, b"from-machine")
            assert recv_frame(client_ws)[1] == b"from-machine"
            send_frame(client_ws, ch, b"from-client")
            assert recv_frame(agent_ws)[1] == b"from-client"

            traffic = stats(api)
            assert traffic["frames"] == {"c2m": 1, "m2c": 1, "total": 2}
            assert traffic["bytes"] == {
                "c2m": len(b"from-client"),
                "m2c": len(b"from-machine"),
                "total": len(b"from-client") + len(b"from-machine"),
            }
            row = traffic["machine_table"][0]
            assert row["machine"] == "mac-1"
            assert row["online"] is True
            assert row["frames"] == 2
            assert row["bytes"] == len(b"from-client") + len(b"from-machine")

            close_channel(client_ws)
            recv_type(agent_ws, "close")
        wait_until(lambda: stats(api)["clients"]["online"] == 0)
        assert stats(api)["clients"]["seen"] == 1

    wait_until(lambda: stats(api)["machines"]["online"] == 0)
    final = stats(api)
    assert final["machines"]["seen"] == 1
    assert final["machine_table"][0]["online"] is False


def test_bad_frames_and_auth_failures_are_counted(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    with bridged(api) as (agent_ws, client_ws, _ch):
        client_ws.send_text("this is not json")
        expect_error(client_ws, "bad_frame")

        agent_ws.send_text("also not json")
        expect_error(agent_ws, "bad_frame")

        wait_until(lambda: stats(api)["errors"]["bad_frame"] == 2)

    with api.websocket_connect("/v1/client?ct=not-a-real-token") as ws:
        assert recv(ws)["code"] == "invalid_token"
        expect_close(ws, 4405)

    wait_until(lambda: stats(api)["errors"]["auth"] == 1)
    assert stats(api)["errors"]["total"] == 3


def test_machine_table_carries_no_address_peer_or_user(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    with agent(api, "mac-1", "k1"):
        raw = api.get("/admin/api/stats", headers=AUTH).text

    for row in json.loads(raw)["machine_table"]:
        assert set(row) == {
            "machine",
            "online",
            "connections",
            "frames",
            "bytes",
            "last_seen",
        }
    for forbidden in ("testclient", "peer", "127.0.0.1", "user_id", "client_ip"):
        assert forbidden not in raw


def test_series_buckets_are_exposed_for_the_charts(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    with bridged(api) as (agent_ws, _client_ws, ch):
        send_frame(agent_ws, ch, b"x")
    series = stats(api)["series"]
    assert len(series) == 60
    assert sum(bucket["frames"] for bucket in series) == 1
    assert set(series[0]) == {"ts", "epoch", "frames", "bytes", "clients"}


def test_metrics_text_endpoint(make_client) -> None:
    _app, api = make_client(admin_token=TOKEN)
    assert api.get("/metrics").status_code == 401
    response = api.get("/metrics", headers=AUTH)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    body = response.text
    assert "# HELP nini_relay_uptime_seconds" in body
    assert 'nini_relay_frames_total{direction="c2m"} 0' in body
    assert "nini_relay_pairing_active 0" in body


def test_a_restarted_process_starts_from_zero(make_client) -> None:
    _app, first = make_client(admin_token=TOKEN)
    with agent(first, "mac-1", "k1"):
        pass
    settle()
    assert stats(first)["machines"]["total_connects"] == 1

    _app2, second = make_client(admin_token=TOKEN)
    fresh = stats(second)
    assert fresh["machines"] == {"online": 0, "seen": 0, "total_connects": 0}
    assert fresh["frames"]["total"] == 0
    assert fresh["machine_table"] == []
