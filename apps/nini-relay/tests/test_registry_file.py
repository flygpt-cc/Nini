"""`FileRegistry`: the relay keeps its state on disk, so a restart is harmless.

用户要求（2026-12-09）：「可以写本地文件吗？」。中继原来只有 memory 后端，容器一重启
就丢掉机器绑定、配对码和**客户端令牌**，远端客户端于是永远停在「重连中」。这个文件
钉住：写进 SQLite 的令牌/机器键在进程重启后仍然有效，且语义与 memory 后端一致。
"""

from __future__ import annotations

import pytest
from nini_relay.registry import FileRegistry, PairingCodeTaken, build_registry


@pytest.fixture()
def path(tmp_path):
    return tmp_path / "relay" / "registry.db"


def test_a_client_token_survives_a_new_registry_instance(path) -> None:
    import asyncio

    async def scenario() -> None:
        first = FileRegistry(path)
        await first.register_machine("m1", "key-1")
        await first.register_client_token("m1", "hash-1", ttl=0)  # never expires
        await first.aclose()

        # A restarted relay (new process) reads the same file.
        second = FileRegistry(path)
        try:
            assert await second.machine_key("m1") == "key-1"
            assert await second.resolve_client_token("hash-1") == "m1"
            assert second.token_count() == 1
        finally:
            await second.aclose()

    asyncio.run(scenario())


def test_pairing_codes_are_single_use_and_superseded_per_machine(path) -> None:
    import asyncio

    async def scenario() -> None:
        registry = FileRegistry(path)
        try:
            await registry.register_code("m1", "code-a", ttl=300)
            await registry.register_code("m1", "code-b", ttl=300)  # replaces code-a
            assert await registry.resolve_code("code-a") is None
            assert await registry.consume_code("code-b") == "m1"
            assert await registry.resolve_code("code-b") is None
        finally:
            await registry.aclose()

    asyncio.run(scenario())


def test_a_code_bound_to_another_machine_is_refused(path) -> None:
    import asyncio

    async def scenario() -> None:
        registry = FileRegistry(path)
        try:
            await registry.register_code("m1", "shared", ttl=300)
            with pytest.raises(PairingCodeTaken):
                await registry.register_code("m2", "shared", ttl=300)
        finally:
            await registry.aclose()

    asyncio.run(scenario())


def test_dropping_a_machine_revokes_its_tokens_and_codes(path) -> None:
    import asyncio

    async def scenario() -> None:
        registry = FileRegistry(path)
        try:
            await registry.register_machine("m1", "key-1")
            await registry.register_code("m1", "code-a", ttl=300)
            await registry.register_client_token("m1", "hash-1", ttl=0)
            assert await registry.drop_machine("m1") is True
            assert await registry.machine_key("m1") is None
            assert await registry.resolve_client_token("hash-1") is None
            assert await registry.resolve_code("code-a") is None
        finally:
            await registry.aclose()

    asyncio.run(scenario())


def test_build_registry_selects_the_file_backend(path) -> None:
    registry = build_registry("file", redis_url="", env="test", path=str(path))
    assert isinstance(registry, FileRegistry)
    assert "registry.db" in registry.describe()
