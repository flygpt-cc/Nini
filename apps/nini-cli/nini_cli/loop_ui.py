"""`/loop` 托管模式 — TUI 的纯规则层（设计 §5 / §6.1）。

不导入 Textual：解析、文案、chip 折叠、状态归并与请求体全部放在这里，
`tests/test_loop_ui.py` 可以直接调用，app 只负责把结果画出来 / 发出去。

三端同名语义（Web / 手机 / TUI 最终一致）：

    entry    能力位 ``loop`` 缺失 ⇒ 不显示入口，`/loop` 降级为普通消息；
    start    必须 ``acknowledged: true``；输入 ``yes`` 之前不发 POST；
    chip     ``⏳ 托管 3/30 · 0→1``，窄屏折成 ``⏳ 3/30``；
    stop     `/loop stop` 二次确认，确认后恰好一次 DELETE；
    events   `loop.started|round|phase|paused|finished` 增量归并。
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

LOOP_CAPABILITY = "loop"
LOOP_AUDIT_CAPABILITY = "loop.audit"

#: 窄于这个宽度时 chip 丢掉「托管」和阶段，只留 `⏳ N/M`。
NARROW_WIDTH = 72

SUBCOMMANDS = frozenset({"status", "pause", "resume", "stop", "done", "audit", "budget"})


def normalize_capabilities(value: object) -> set[str]:
    """`/api/info.capabilities` → a set of bits (list, or a server dict)."""

    if isinstance(value, Mapping):
        raw = value.get("capabilities")
        return normalize_capabilities(raw)
    if isinstance(value, (list, tuple, set, frozenset)):
        return {str(item) for item in value if isinstance(item, str)}
    return set()


def loop_capable(capabilities: object) -> bool:
    return LOOP_CAPABILITY in normalize_capabilities(capabilities)


def audit_capable(capabilities: object) -> bool:
    return LOOP_AUDIT_CAPABILITY in normalize_capabilities(capabilities)


def parse_loop_args(argument: str) -> tuple[str, str]:
    """`status` → `("status", "")`; a goal stays one opaque string.

    The first token is a subcommand only when it is one of the closed set;
    everything else is a goal (it is never interpreted or rewritten — §1.1).
    """

    body = (argument or "").strip()
    if not body:
        return "status", ""
    head, _, rest = body.partition(" ")
    if head in SUBCOMMANDS:
        return head, rest.strip()
    return "start", body


def start_body(goal: str, *, acknowledged: bool = True) -> dict[str, Any]:
    return {"goal": goal.strip(), "acknowledged": bool(acknowledged)}


def _int(value: object, fallback: int = 0) -> int:
    return max(0, int(value)) if isinstance(value, (int, float)) else fallback


def phase_label(phase: object) -> str:
    return "1→100" if phase == "converge" else "0→1"


def chip_prefix(state: Mapping[str, Any] | None, width: int) -> str:
    """The `TurnStatus` prefix chip. Empty when no loop is active."""

    if not state:
        return ""
    status = str(state.get("status") or "")
    if status not in {"running", "paused"}:
        return ""
    budgets = state.get("budgets") if isinstance(state.get("budgets"), Mapping) else {}
    cap = max(1, _int(budgets.get("rounds") if budgets else None, 30))
    round_no = min(_int(state.get("round")), cap)
    head = f"⏳ {round_no}/{cap}"
    if width > 0 and width < NARROW_WIDTH:
        return head
    return f"⏳ 托管 {round_no}/{cap} · {phase_label(state.get('phase'))}"


def status_lines(state: Mapping[str, Any] | None) -> list[str]:
    """`/loop status` panel: phase / round / spent / reason / checks."""

    if not state:
        return ["没有正在运行的托管。"]
    budgets = state.get("budgets") if isinstance(state.get("budgets"), Mapping) else {}
    spent = state.get("spent") if isinstance(state.get("spent"), Mapping) else {}
    checks = state.get("checks") if isinstance(state.get("checks"), list) else []
    cap = max(1, _int(budgets.get("rounds") if budgets else None, 30))
    elapsed = _int(spent.get("elapsed_ms")) / 1000
    elapsed_label = f"{round(elapsed / 60)}min" if elapsed >= 60 else f"{round(elapsed)}s"
    passed = sum(1 for item in checks if isinstance(item, Mapping) and item.get("state") == "pass")
    lines = [
        f"目标：{state.get('goal') or '—'}",
        f"状态：{state.get('status') or '—'} · 阶段 {phase_label(state.get('phase'))}",
        f"轮次：{min(_int(state.get('round')), cap)}/{cap}",
        f"已花：{_int(spent.get('rounds'))} 轮 · "
        f"无进展 {_int(spent.get('no_progress'))} · {elapsed_label}",
        f"最近原因：{state.get('last_reason') or '—'}",
        f"验收：{passed}/{len(checks)} 通过",
    ]
    return lines


def round_divider(round_row: Mapping[str, Any]) -> str:
    """`第 3 轮 · 0→1 · 12s` — a separator, never a user bubble."""

    ordinal = _int(round_row.get("round"))
    parts = [f"第 {ordinal} 轮", phase_label(round_row.get("phase"))]
    seconds = _int(round_row.get("wall_s"))
    if seconds > 0:
        parts.append(f"{seconds}s")
    return " · ".join(parts)


def finish_line(state: Mapping[str, Any] | None) -> str:
    if not state:
        return ""
    status = str(state.get("status") or "")
    if status not in {"done", "stopped"}:
        return ""
    if status == "done":
        checks = state.get("checks") if isinstance(state.get("checks"), list) else []
        total = len(checks)
        passed = sum(
            1 for item in checks if isinstance(item, Mapping) and item.get("state") == "pass"
        )
        return f"已收工 · {passed}/{total}" if total else "已收工"
    reason = str(state.get("last_reason") or "")
    mapping = {
        "no_progress": "连续 3 轮无进展",
        "repeat_failure": "重复失败",
        "budget_rounds": "轮次预算用尽",
        "budget_tokens": "token 预算用尽",
        "budget_wall": "时间预算用尽",
        "no_criteria": "没有可执行的验收项",
        "interrupted": "被中断",
        "error": "运行出错",
    }
    return f"已停 · {mapping.get(reason, reason or '已停止')}"


def apply_event(
    current: Mapping[str, Any] | None, event_type: str, data: object
) -> dict[str, Any] | None:
    """Fold one `loop.*` frame into the cached state.

    A full `loop` object in the payload replaces it; otherwise counters and the
    round list move in place (same shape the HTTP GET returns).
    """

    if not event_type.startswith("loop."):
        return dict(current) if current else None
    body = data if isinstance(data, Mapping) else {}
    full = body.get("loop") or body.get("state")
    if isinstance(full, Mapping):
        return dict(full)
    if current is None:
        return None
    next_state = dict(current)
    rounds = [dict(item) for item in current.get("rounds", []) if isinstance(item, Mapping)]
    if event_type == "loop.started":
        next_state["status"] = "running"
        if isinstance(body.get("goal"), str):
            next_state["goal"] = body["goal"]
    elif event_type == "loop.round":
        ordinal = _int(body.get("round"))
        if ordinal > 0:
            row: dict[str, Any] = {"round": ordinal}
            for key in ("phase", "message", "message_id", "turn", "wall_s"):
                if key in body:
                    row["message" if key == "message_id" else key] = body[key]
            rounds = [item for item in rounds if _int(item.get("round")) != ordinal] + [row]
            rounds.sort(key=lambda item: _int(item.get("round")))
            next_state["round"] = ordinal
            if "phase" in body:
                next_state["phase"] = "converge" if body["phase"] == "converge" else "explore"
    elif event_type == "loop.phase":
        next_state["phase"] = "converge" if body.get("phase") == "converge" else "explore"
    elif event_type == "loop.paused":
        next_state["status"] = "paused"
    elif event_type == "loop.stopped":
        next_state["status"] = "stopped"
    elif event_type == "loop.finished":
        reason = body.get("reason")
        next_state["status"] = "done" if reason == "done" or body.get("done") is True else "stopped"
        if isinstance(reason, str):
            next_state["last_reason"] = reason
    next_state["rounds"] = rounds
    return next_state


def loop_path(session_id: str, suffix: str = "") -> str:
    return f"/api/sessions/{session_id}/loop{suffix}"


__all__ = [
    "LOOP_CAPABILITY",
    "LOOP_AUDIT_CAPABILITY",
    "NARROW_WIDTH",
    "SUBCOMMANDS",
    "apply_event",
    "audit_capable",
    "chip_prefix",
    "finish_line",
    "loop_capable",
    "loop_path",
    "normalize_capabilities",
    "parse_loop_args",
    "phase_label",
    "round_divider",
    "start_body",
    "status_lines",
]
