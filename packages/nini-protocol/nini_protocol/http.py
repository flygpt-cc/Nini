"""Loopback detection for HTTP clients.

A local daemon or a local agent service must never be reached through the
user's system / environment proxy (Clash and friends routinely intercept
``127.0.0.1`` traffic, which turns a localhost request into a 502 or a hang).
``httpx`` only skips proxies when ``trust_env=False``, so every client that
talks to a local service asks :func:`trust_env_for_url` whether it should keep
reading the proxy environment. Remote URLs (model providers, relays, remote
services) keep the default proxy behaviour.
"""

from __future__ import annotations

import ipaddress
from urllib.parse import urlsplit

_LOOPBACK_NAMES = frozenset({"localhost"})


def is_loopback_url(url: str) -> bool:
    """True when *url* points at this machine (``127.0.0.0/8``, ``::1``, localhost).

    Accepts bracketed IPv6 (``http://[::1]:4096``), trailing-dot hostnames,
    ``*.localhost``, the unspecified address (``0.0.0.0`` / ``::``) and
    IPv4-mapped loopback (``::ffff:127.0.0.1``). Relative / malformed values
    answer ``False`` so callers keep the conservative default (proxy on).
    """
    if not isinstance(url, str) or not url.strip():
        return False
    candidate = url.strip()
    if "://" not in candidate:
        try:
            return _is_loopback_address(ipaddress.ip_address(candidate.strip("[]")))
        except ValueError:
            # httpx expects a scheme, but be forgiving for bare ``127.0.0.1:4096``
            # inputs: ``//host:port`` parses to the same hostname via urlsplit.
            candidate = f"//{candidate}"
    try:
        host = urlsplit(candidate).hostname
    except ValueError:
        return False
    if not host:
        return False
    host = host.rstrip(".").lower()
    if host in _LOOPBACK_NAMES or host.endswith(".localhost"):
        return True
    try:
        return _is_loopback_address(ipaddress.ip_address(host))
    except ValueError:
        return False


def _is_loopback_address(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if address.is_loopback or address.is_unspecified:
        return True
    mapped = getattr(address, "ipv4_mapped", None)
    return bool(mapped is not None and (mapped.is_loopback or mapped.is_unspecified))


def trust_env_for_url(url: str) -> bool:
    """``httpx``'s ``trust_env`` for *url*: off for loopback, on otherwise."""
    return not is_loopback_url(url)
