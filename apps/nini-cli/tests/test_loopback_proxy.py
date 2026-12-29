"""CLI HTTP helpers talking to the daemon must bypass proxies for loopback URLs."""

from __future__ import annotations

import asyncio

import pytest
from nini_cli import import_api, mcp_api, relay_api
from nini_cli.config import Config


def _poison_proxy_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(name, "http://127.0.0.1:9")
    for name in ("http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.setenv(name, "http://127.0.0.1:9")


@pytest.mark.parametrize("module", [relay_api, mcp_api, import_api])
def test_loopback_service_clients_bypass_proxy(
    monkeypatch: pytest.MonkeyPatch, module: object
) -> None:
    _poison_proxy_env(monkeypatch)
    loop_client = module.client(Config(service_url="http://127.0.0.1:4096"))
    assert not loop_client._mounts
    asyncio.run(loop_client.aclose())

    remote_client = module.client(Config(service_url="https://svc.example.com"))
    assert remote_client._mounts
    asyncio.run(remote_client.aclose())
