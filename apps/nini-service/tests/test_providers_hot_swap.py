"""Provider writes must reach the runtime that owns ``providers.json``.

用户反馈（2026-12-09）：「模型供应商编辑，修改SK保存不了」—— 保存成功、文件也写了，
但聊天继续报鉴权失败。根因是多 agent 模式下 daemon 的 runtime 是 ``AgentRouter``，
而 ``providers.json`` 属于内置引擎；热切换打在 router 上（它没有
``set_default_model``）等于什么都没做，旧 provider 实例（旧 SK）继续被每一轮使用，
只有重启才生效。这里钉住「热切换的目标是 core runtime」。
"""

from __future__ import annotations

from types import SimpleNamespace

from nini_service.providers_api import _provider_runtime


def _request(runtime: object) -> object:
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(runtime=runtime)))


def test_multi_agent_mode_targets_the_core_runtime() -> None:
    core = SimpleNamespace(name="core")
    router = SimpleNamespace(core_runtime=core, name="router")
    assert _provider_runtime(_request(router)) is core


def test_single_agent_mode_uses_the_daemon_runtime() -> None:
    runtime = SimpleNamespace(name="core")
    assert _provider_runtime(_request(runtime)) is runtime
