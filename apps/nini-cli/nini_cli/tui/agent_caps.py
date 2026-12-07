"""Per-agent capability gate for the TUI (ADR-0006).

``/api/info.capabilities`` (and ``app.capabilities``) is the **daemon union**:
it says "some agent behind this daemon can steer / pin / switch models". The
truth for *this conversation* lives on ``/api/info.agents`` — one row per agent
with a ``capabilities`` map — and every session row names its ``agent``.

The TUI has no "hide" state for a command: a disabled entry stays visible and
explains itself in the status line. :func:`has_agent_cap` therefore answers
"may this feature be offered?", and the app turns a ``False`` into one readable
sentence instead of a 501 after the fact.

Compatibility is the first rule:

* no catalogue (older daemon / no ``agents`` on ``/api/info``) → every bit `True`;
* the session's ``agent`` is not in the catalogue → every bit `True`;
* a catalogue row with no / empty capability map → every bit `True`.

Only a map that names other bits while omitting one hides that entry.  This is
deliberately the same rule as ``apps/web/src/lib/agentCaps.ts`` and
``apps/mobile/src/sessions/agentCaps.ts``.

Dependency-free (plain data structures) so ``tests/test_agent_caps.py`` can
drive it without a service or a running app.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

#: Wire capability bit behind each user-facing feature.
FEATURE_BITS: dict[str, str] = {
    "model": "sessions.model",
    "pin": "sessions.pin",
    "rename": "sessions.rename",
    "subagents": "sessions.subagents",
    "steer": "prompt.steer",
    "queue": "prompt.queue",
    # The wire has no dedicated loop bit; core's supervised loop and its
    # subagent tree are one core-only family, so `sessions.subagents` is the
    # marker an external agent (opencode) never declares.
    "loop": "sessions.subagents",
}


def _items(agents: Any) -> list[Mapping[str, Any]]:
    """`{items: [...]}` / a bare list → the usable rows (never raises)."""

    source: Any
    if isinstance(agents, Mapping):
        source = agents.get("items")
    elif isinstance(agents, Sequence) and not isinstance(agents, (str, bytes)):
        source = agents
    else:
        return []
    if not isinstance(source, Sequence) or isinstance(source, (str, bytes)):
        return []
    return [row for row in source if isinstance(row, Mapping)]


def _cap_map(row: Mapping[str, Any]) -> dict[str, bool] | None:
    """One row's `capabilities` as a bool map, or `None` when it says nothing."""

    caps = row.get("capabilities")
    if isinstance(caps, Mapping):
        clean = {str(key): bool(value) for key, value in caps.items() if str(key)}
        return clean or None
    if isinstance(caps, Sequence) and not isinstance(caps, (str, bytes)):
        clean = {str(item): True for item in caps if isinstance(item, str) and item}
        return clean or None
    return None


def caps_for_agent(agents: Any, agent_id: str | None) -> dict[str, bool] | None:
    """The agent's capability map, or `None` meaning "unknown → all supported"."""

    if not isinstance(agent_id, str) or not agent_id:
        return None
    for row in _items(agents):
        if str(row.get("id") or "") != agent_id:
            continue
        return _cap_map(row)
    return None


def has_agent_cap(agents: Any, agent_id: str | None, bit: str) -> bool:
    """One bit for one agent; unknown agent / missing data ⇒ `True`."""

    caps = caps_for_agent(agents, agent_id)
    if caps is None:
        return True
    return caps.get(bit) is True


def feature_bit(feature: str) -> str | None:
    """Wire bit for a named feature (`model` / `pin` / `loop` / …)."""

    return FEATURE_BITS.get(feature)


def feature_supported(agents: Any, agent_id: str | None, feature: str) -> bool:
    """`has_agent_cap` addressed by feature name; unknown feature ⇒ `True`."""

    bit = feature_bit(feature)
    if bit is None:
        return True
    return has_agent_cap(agents, agent_id, bit)


def agent_id_of(session: Any) -> str | None:
    """`session.agent` across the TUI's dataclass and raw dict rows."""

    if session is None:
        return None
    if isinstance(session, Mapping):
        value = session.get("agent")
    else:
        value = getattr(session, "agent", None)
    return value if isinstance(value, str) and value else None


__all__ = [
    "FEATURE_BITS",
    "agent_id_of",
    "caps_for_agent",
    "feature_bit",
    "feature_supported",
    "has_agent_cap",
]
