"""Client-address handling policy for the relay.

The official relay keeps a client address in **process memory only** and only as
a rate-limit key (`SlidingWindowLimiter`); the key evaporates with its window.
Nothing about a client address is persisted, logged at full precision or sent
to a machine. This module holds the two small pieces of code that make that
claim testable:

* `mask_client_address` coarsens an address to a network prefix so an operator
  who deliberately turns on the access log still cannot read a client IP.
* `SHARE_PEER_ENV` is the opt-in escape hatch for old machines that expect the
  `peer` field on the `open` frame; it is off by default.
"""

from __future__ import annotations

from ipaddress import ip_address, ip_network

#: Set to `1` to put the client address back on the `open` frame (compat only).
SHARE_PEER_ENV = "NINI_RELAY_SHARE_PEER"

_IPV4_PREFIX = 24
_IPV6_PREFIX = 48


def mask_client_address(value: str | None) -> str:
    """Coarsen `value` to a network prefix: `203.0.113.0/24` / `2001:db8::/48`.

    Accepts `host`, `host:port`, `[host]:port` and an empty/`None` value. Anything
    that is not an IP literal (e.g. the ASGI test client's `"testclient"`)
    becomes the literal `<ip>` rather than being echoed back.
    """
    if not value:
        return "<ip>"
    host = value.strip()
    if host.startswith("["):  # [2001:db8::1]:443
        host = host[1:].split("]", 1)[0]
    elif host.count(":") == 1:  # 203.0.113.9:51234
        host = host.rsplit(":", 1)[0]
    try:
        addr = ip_address(host)
    except ValueError:
        return "<ip>"
    prefix = _IPV4_PREFIX if addr.version == 4 else _IPV6_PREFIX
    return str(ip_network(f"{addr}/{prefix}", strict=False))
