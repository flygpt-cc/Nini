"""T930/T1292: service's legacy no-channel closer uses the shared settle seam."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any


def test_close_without_channel_and_the_in_memory_stub_use_the_shared_seam() -> None:
    root = Path(__file__).resolve().parents[1] / "nini_service"
    routes = (root / "routes.py").read_text(encoding="utf-8")
    stub = (root / "runtime_stub.py").read_text(encoding="utf-8")
    closer = routes.split("async def _close_without_channel", 1)[1].split("\n\nasync def ", 1)[0]
    assert "settle_conditionally(" in closer
    memory = stub.split("class MemoryRuntime", 1)[1]
    for name in ("resolve_permission", "resolve_question"):
        block = memory.split(f"async def {name}", 1)[1].split("\n    async def ", 1)[0]
        assert "settle_conditionally(" in block, f"runtime_stub.{name} must use the seam"


def test_close_without_channel_announces_only_when_its_conditional_write_lands() -> None:
    from nini_service import routes

    class Store:
        async def get_question(self, request_id: str) -> dict[str, Any] | None:
            return {
                "id": request_id,
                "session": "ses_1",
                "status": "pending",
                "questions": [{"question": "?", "options": []}],
                "tool_call_id": "call_1",
            }

        async def resolve_question(self, *args: Any, **kwargs: Any) -> bool:
            return False  # lost / lying write: the row is still pending

    published: list[str] = []

    class Bus:
        async def publish(self, kind: str, *args: Any) -> None:
            published.append(kind)

    class Runtime:
        store = Store()
        bus = Bus()
        questions = None

    async def scenario() -> None:
        await routes._close_without_channel(Runtime(), "qst_lost", "cli")
        assert published == []

    asyncio.run(scenario())
