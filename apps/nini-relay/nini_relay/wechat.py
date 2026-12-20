"""WeChat JS-SDK signatures for the public share pages (`/s/<id>`).

The share page is a static HTML object served at ``https://nini.flygpt.cc/s/<id>``.
Inside the WeChat in-app browser, a pasted or forwarded link shows a bare URL
card by default; replacing its title / description / thumbnail needs
``wx.config`` with an ``appId`` plus a SHA-1 signature over the page URL and a
``jsapi_ticket``. This module mints that signature for pages we own.

Like the admin dashboard, the feature is opt-in by environment: with
``NINI_RELAY_WX_APPID`` / ``NINI_RELAY_WX_SECRET`` empty the route answers 404
(``create_app`` only builds a client when both are set), so an unconfigured
relay never advertises a signing oracle.

Only URLs on :attr:`Settings.wx_allowed_hosts` are signed — the ticket is the
app's shared secret for *any* page on the JS-safe domain, so the relay must not
sign URLs outside the sites it serves.

Caching: ``access_token`` and ``jsapi_ticket`` live 7200 s in WeChat, each
re-fetched a little early. WeChat keeps **one** valid access_token per appid
and invalidates the previous one on refresh, so point this at a 公众号 that no
other backend shares. The token never leaves this process.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import secrets
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from typing import Any

WX_API_BASE = "https://api.weixin.qq.com"
#: Refresh ahead of WeChat's own 7200 s expiry so a request never races it.
WX_REFRESH_MARGIN = 300.0
#: `errcodes` meaning "this access_token is no longer valid" → refetch it once.
WX_TOKEN_ERRCODES = frozenset({40001, 40014, 42001})
WX_HTTP_TIMEOUT = 10.0


class WeChatError(RuntimeError):
    """WeChat rejected the token / ticket request (safe to log, no secrets)."""


def _http_get_json(url: str, timeout: float = WX_HTTP_TIMEOUT) -> dict[str, Any]:
    """GET one WeChat API URL and decode JSON. Tests monkeypatch this seam."""
    with urllib.request.urlopen(url, timeout=timeout) as response:  # noqa: S310 - fixed https host
        body = response.read().decode("utf-8")
    decoded = json.loads(body)
    if not isinstance(decoded, dict):
        raise WeChatError("unexpected WeChat API response")
    return decoded


def sign(ticket: str, nonce: str, timestamp: int, url: str) -> str:
    """The documented JS-SDK signature: SHA-1 over the sorted ``k=v`` pairs."""
    raw = f"jsapi_ticket={ticket}&noncestr={nonce}&timestamp={timestamp}&url={url}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


class WeChatClient:
    """`access_token` + `jsapi_ticket` cache and the signature builder.

    All state is in-process (one relay process, like the rate limiter). A
    single :class:`asyncio.Lock` serialises refreshes so a burst of page views
    after a restart does not fetch the token twice.
    """

    def __init__(
        self,
        appid: str,
        secret: str,
        *,
        fetch: Callable[[str], dict[str, Any]] | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.appid = appid
        self._secret = secret
        self._fetch = fetch or _http_get_json
        self._clock = clock
        self._lock = asyncio.Lock()
        self._access_token = ""
        self._access_exp = 0.0
        self._ticket = ""
        self._ticket_exp = 0.0

    # -- cache ----------------------------------------------------------
    @staticmethod
    def _expiry(clock_now: float, expires_in: Any) -> float:
        try:
            ttl = float(expires_in)
        except (TypeError, ValueError):
            ttl = 0.0
        if ttl <= 0:
            return 0.0
        # Shorten by the margin, but never by more than half the lifetime, so a
        # small `expires_in` (tests, a WeChat quirk) still caches briefly.
        return clock_now + max(ttl - WX_REFRESH_MARGIN, ttl / 2)

    def _invalidate_token(self) -> None:
        self._access_token = ""
        self._access_exp = 0.0

    def _fetch_access_token(self) -> None:
        query = urllib.parse.urlencode(
            {"grant_type": "client_credential", "appid": self.appid, "secret": self._secret}
        )
        data = self._fetch(f"{WX_API_BASE}/cgi-bin/token?{query}")
        token = data.get("access_token")
        if not token:
            raise WeChatError(f"access_token refused (errcode={data.get('errcode')})")
        self._access_token = str(token)
        self._access_exp = self._expiry(self._clock(), data.get("expires_in"))

    def _fetch_ticket(self) -> ValueError | None:
        """Fetch the ticket with the cached token; returns an errcode when the
        token itself was rejected (so the caller can retry once)."""
        query = urllib.parse.urlencode({"access_token": self._access_token, "type": "jsapi"})
        data = self._fetch(f"{WX_API_BASE}/cgi-bin/ticket/getticket?{query}")
        errcode = data.get("errcode")
        if errcode:
            try:
                code = int(errcode)
            except (TypeError, ValueError):
                code = 0
            if code in WX_TOKEN_ERRCODES:
                return ValueError(code)
            raise WeChatError(f"jsapi_ticket refused (errcode={errcode})")
        ticket = data.get("ticket")
        if not ticket:
            raise WeChatError("jsapi_ticket missing from the response")
        self._ticket = str(ticket)
        self._ticket_exp = self._expiry(self._clock(), data.get("expires_in"))
        return None

    async def _get_ticket(self) -> str:
        async with self._lock:
            now = self._clock()
            if self._ticket and now < self._ticket_exp:
                return self._ticket
            if not self._access_token or now >= self._access_exp:
                self._invalidate_token()
                await asyncio.to_thread(self._fetch_access_token)
            stale = await asyncio.to_thread(self._fetch_ticket)
            if stale is not None:
                # The cached token was revoked elsewhere: mint a fresh one once.
                self._invalidate_token()
                await asyncio.to_thread(self._fetch_access_token)
                retry = await asyncio.to_thread(self._fetch_ticket)
                if retry is not None:
                    raise WeChatError(f"jsapi_ticket refused (errcode={retry.args[0]})")
            return self._ticket

    # -- public ---------------------------------------------------------
    async def jsconfig(self, url: str) -> dict[str, Any]:
        """The `wx.config` payload for ``url`` (exact URL, no `#fragment`)."""
        ticket = await self._get_ticket()
        nonce = secrets.token_hex(8)
        timestamp = int(time.time())
        return {
            "appId": self.appid,
            "timestamp": timestamp,
            "nonceStr": nonce,
            "signature": sign(ticket, nonce, timestamp, url),
        }
