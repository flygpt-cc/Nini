"""Loopback detection used to decide whether an HTTP client may trust proxies."""

from __future__ import annotations

import pytest
from nini_protocol import is_loopback_url, trust_env_for_url


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:4096",
        "http://127.0.0.1",
        "http://127.1.2.3:8080/path",
        "http://localhost:4096",
        "http://LOCALHOST:4096",
        "http://localhost.:4096",
        "http://foo.localhost:4096",
        "http://[::1]:4096",
        "http://[::1]",
        "::1",
        "http://0.0.0.0:8080",
        "http://[::]:8080",
        "http://[::ffff:127.0.0.1]:8080",
        "https://127.0.0.1:49374/",
        "127.0.0.1:4096",
    ],
)
def test_loopback_urls_are_detected(url: str) -> None:
    assert is_loopback_url(url) is True
    assert trust_env_for_url(url) is False


@pytest.mark.parametrize(
    "url",
    [
        "https://api.example.com/v1",
        "http://192.168.1.10:4096",
        "https://relay.flygpt.cc",
        "http://localhost.example.com:4096",
        "ws://example.com:8080",
        "not a url",
        "",
    ],
)
def test_remote_and_junk_urls_keep_proxy_behaviour(url: str) -> None:
    assert is_loopback_url(url) is False
    assert trust_env_for_url(url) is True


def test_public_loopback_is_not_mistaken_for_local() -> None:
    assert is_loopback_url("http://128.0.0.1:4096") is False
    assert is_loopback_url("http://100.64.0.1:4096") is False
