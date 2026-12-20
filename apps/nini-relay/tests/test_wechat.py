"""WeChat JS-SDK signing for the public share pages (`/wx/jsconfig`).

Three product rules are pinned here:

* with no `NINI_RELAY_WX_APPID` / `NINI_RELAY_WX_SECRET` the route does not
  exist (404, not 401) — an unconfigured relay never signs anything;
* only `https` page URLs on `wx_allowed_hosts` may be signed, because the
  jsapi_ticket is the app's shared secret for the whole JS-safe domain;
* `access_token` is cached and refetched **once** when WeChat reports it
  revoked (40001/40014/42001), because each refetch invalidates the previous
  token for the whole appid.
"""

from __future__ import annotations

import asyncio
import urllib.parse

import pytest
from nini_relay.wechat import WX_API_BASE, WeChatClient, WeChatError, sign

TICKET = "kgt8ON7yVITDhtdwci0qezYw0i2Bj4vP4fL2ZQlQ9fGBn1s3Vz5KxA"

# The documented WeChat vector: jsapi_ticket=sM4AOV..., noncestr=Wm3WZYTPz0wzccnW,
# timestamp=1414587457, url=http://mp.weixin.qq.com?params=value
DOC_TICKET = (
    "sM4AOVdWfPE4DxkXGEs8VMCPGGVi4C3VM0P37wVUCFvkVAy_90u5h9nbSlYy3-Sl-HhTdfl2fzFy1AOcHKP7qg"
)


def test_sign_matches_the_documented_vector() -> None:
    assert (
        sign(DOC_TICKET, "Wm3WZYTPz0wzccnW", 1414587457, "http://mp.weixin.qq.com?params=value")
        == "0f9de62fce790f9a083d5c99e95740ceb90c27ed"
    )


class FakeWeChat:
    """A scripted WeChat API: counts token / ticket calls, can refuse a token."""

    def __init__(self, *, token="tok-1", expires_in=7200, ticket=TICKET, refuse_tokens=()):
        self.token = token
        self.expires_in = expires_in
        self.ticket = ticket
        self.refuse_tokens = set(refuse_tokens)
        self.token_calls = 0
        self.ticket_calls = 0
        self.urls: list[str] = []

    def __call__(self, url: str) -> dict:
        self.urls.append(url)
        if "/cgi-bin/token" in url:
            self.token_calls += 1
            # A refresh mints a *different* token (WeChat invalidates the old
            # one), so a refusal keyed on "tok-1" succeeds after the refetch.
            return {
                "access_token": f"{self.token}-{self.token_calls}",
                "expires_in": self.expires_in,
            }
        if "/cgi-bin/ticket/getticket" in url:
            self.ticket_calls += 1
            query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
            if query.get("access_token") in self.refuse_tokens:
                return {"errcode": 42001, "errmsg": "access_token expired"}
            return {"errcode": 0, "ticket": self.ticket, "expires_in": self.expires_in}
        raise AssertionError(f"unexpected URL {url}")


def test_client_caches_token_and_ticket() -> None:
    fake = FakeWeChat()

    async def go() -> None:
        client = WeChatClient("wx-app", "wx-secret", fetch=fake)
        first = await client.jsconfig("https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa")
        second = await client.jsconfig("https://nini.flygpt.cc/s/bbbbbbbbbbbbbbbbbbbbbb")
        assert first["appId"] == "wx-app"
        assert first["nonceStr"] != second["nonceStr"]
        assert first["signature"] != second["signature"]
        assert fake.token_calls == 1, "access_token must be cached"
        assert fake.ticket_calls == 1, "jsapi_ticket must be cached"
        assert fake.urls[0].startswith(f"{WX_API_BASE}/cgi-bin/token?")
        assert "secret=wx-secret" in fake.urls[0]
        assert "type=jsapi" in fake.urls[1]

    asyncio.run(go())


def test_client_refetches_token_once_when_revoked() -> None:
    fake = FakeWeChat(refuse_tokens={"tok-1-1"})

    async def go() -> None:
        client = WeChatClient("wx-app", "wx-secret", fetch=fake)
        payload = await client.jsconfig("https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa")
        assert payload["signature"]
        assert fake.token_calls == 2, "initial token plus exactly one refresh"
        assert fake.ticket_calls == 2, "one refused ticket plus one retry"
        # The refused token is dropped, not kept for the next call: the cached
        # refreshed pair serves it without touching the WeChat API again.
        again = await client.jsconfig("https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa")
        assert again["signature"]
        assert fake.token_calls == 2
        assert fake.ticket_calls == 2

    asyncio.run(go())


def test_client_raises_wechat_error_when_ticket_is_refused() -> None:
    fake = FakeWeChat()
    fake.ticket = ""

    async def go() -> None:
        client = WeChatClient("wx-app", "wx-secret", fetch=fake)
        with pytest.raises(WeChatError):
            await client.jsconfig("https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa")

    asyncio.run(go())


def test_client_refreshes_after_expiry() -> None:
    fake = FakeWeChat(expires_in=600)  # margin 300 → caches for 300 s
    now = [0.0]

    async def go() -> None:
        client = WeChatClient("wx-app", "wx-secret", fetch=fake, clock=lambda: now[0])
        await client.jsconfig("https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa")
        now[0] = 301.0
        await client.jsconfig("https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa")
        assert fake.token_calls == 2
        assert fake.ticket_calls == 2

    asyncio.run(go())


# -- HTTP route -------------------------------------------------------------


def test_route_absent_without_credentials(make_client) -> None:
    _app, client = make_client()
    response = client.get("/wx/jsconfig", params={"url": "https://nini.flygpt.cc/s/x"})
    assert response.status_code == 404


def test_route_signs_an_allowed_url(make_client) -> None:
    app, client = make_client(wx_appid="wx-app", wx_secret="wx-secret")
    fake = FakeWeChat()
    app.state.ctx.wx._fetch = fake
    url = "https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa"
    response = client.get("/wx/jsconfig", params={"url": url})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert set(body) == {"appId", "timestamp", "nonceStr", "signature"}
    assert body["appId"] == "wx-app"
    assert body["signature"] == sign(TICKET, body["nonceStr"], body["timestamp"], url)
    assert fake.token_calls == 1


@pytest.mark.parametrize(
    "url",
    [
        "",
        "http://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa",
        "https://evil.example/s/aaaaaaaaaaaaaaaaaaaaaa",
        "https://nini.flygpt.cc.evil.example/s/aaaaaaaaaaaaaaaaaaaaaa",
        "https://user@nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa",
        "https://nini.flygpt.cc:8443/s/aaaaaaaaaaaaaaaaaaaaaa",
        "https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa#frag",
        "javascript:alert(1)",
        "https://nini.flygpt.cc/s/a b",
    ],
)
def test_route_refuses_urls_it_would_not_sign(make_client, url: str) -> None:
    app, client = make_client(wx_appid="wx-app", wx_secret="wx-secret")
    app.state.ctx.wx._fetch = FakeWeChat()
    response = client.get("/wx/jsconfig", params={"url": url})
    assert response.status_code == 400
    assert response.json()["code"] == "bad_request"


def test_route_reports_wechat_failure_as_502(make_client) -> None:
    app, client = make_client(wx_appid="wx-app", wx_secret="wx-secret")

    def boom(_url: str) -> dict:
        raise OSError("network down")

    app.state.ctx.wx._fetch = boom
    response = client.get(
        "/wx/jsconfig", params={"url": "https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa"}
    )
    assert response.status_code == 502
    assert response.json()["code"] == "wechat_error"


def test_route_is_rate_limited_per_ip(make_client) -> None:
    app, client = make_client(wx_appid="wx-app", wx_secret="wx-secret", wx_rate_limit_per_min=1)
    app.state.ctx.wx._fetch = FakeWeChat()
    url = "https://nini.flygpt.cc/s/aaaaaaaaaaaaaaaaaaaaaa"
    first = client.get("/wx/jsconfig", params={"url": url})
    assert first.status_code == 200
    second = client.get("/wx/jsconfig", params={"url": url})
    assert second.status_code == 429
    assert second.json()["code"] == "rate_limited"
    assert int(second.headers["retry-after"]) >= 1


def test_allowed_hosts_default_and_env(monkeypatch) -> None:
    from nini_relay.settings import Settings

    assert Settings().wx_allowed_hosts == ("nini.flygpt.cc",)
    assert Settings().wx_appid == "" and Settings().wx_secret == ""
    monkeypatch.setenv("NINI_RELAY_WX_ALLOWED_HOSTS", "Nini.Flygpt.cc, example.test ,")
    monkeypatch.setenv("NINI_RELAY_WX_APPID", "wx-app")
    monkeypatch.setenv("NINI_RELAY_WX_SECRET", "wx-secret")
    settings = Settings.from_env()
    assert settings.wx_allowed_hosts == ("nini.flygpt.cc", "example.test")
    assert settings.wx_appid == "wx-app" and settings.wx_secret == "wx-secret"


def test_allowed_hosts_blank_env_keeps_default(monkeypatch) -> None:
    from nini_relay.settings import Settings

    monkeypatch.setenv("NINI_RELAY_WX_ALLOWED_HOSTS", "   ")
    assert Settings.from_env().wx_allowed_hosts == ("nini.flygpt.cc",)
