#!/usr/bin/env python3
"""A fake ACP agent used by the bridge tests.

It speaks the same stdio NDJSON JSON-RPC 2.0 as ``opencode acp`` but has no model:
every frame is deterministic, which is what lets the tests assert exact event
order instead of "something happened".

Modes
-----
``normal``      prompt → thought + two text chunks + usage, then ``end_turn``
``cancel``      prompt waits for ``session/cancel``, then answers ``cancelled``
``permission``  prompt asks the client for permission, then answers ``end_turn``
``fail``        prompt answers ``-32000 Authentication required``
``not_found``   prompt answers ``-32602 Invalid params: session not found: <id>``
                (what opencode answers for an id its process does not hold)
``slow``        prompt "thinks" for ``--prompt-delay`` seconds, emitting one
                ``session/update`` every ``--progress-interval`` seconds, then
                answers — a healthy turn that outlives the flat request budget
``silent``      prompt (and unknown methods) never answer — for timeout tests
``exit``        the process exits immediately after spawn

Flags
-----
``--log PATH``        append one JSON line per received frame (tests read it)
``--no-list``         do not advertise/implement ``session/list``
``--own-sessions N``  pre-seed N sessions that belong to the agent's own history
                      (what ``session/list`` returns before Nini creates any)
``--child-sessions N`` pre-seed N *subagent* sessions, tagged the way opencode
                      tags them (``_meta["opencode/child-session"]``)
``--history N``       keep one archived session (``ses_hist_1``) with N messages;
                      ``session/load`` replays them as ``session/update`` frames
``--no-load``         do not advertise ``loadSession`` / answer ``session/load``
``--load-any``        ``session/load`` succeeds for *any* session id (opencode
                     accepts its own ids after a restart)
``--load-frames N``   with ``--load-any``: replay N agent chunks on load, so a
                     test can assert a load that writes nothing
``--fail-new``        answer ``session/new`` with ``-32000`` (create must 502)
``--die-once FILE``   exit(3) on the first launch, create FILE, succeed on retry

Auth flags (WorkBuddy / CodeBuddy Code shape)
---------------------------------------------
``--advertise-auth LIST``  comma-separated ``authMethods[].id`` (default: fake-login)
``--require-auth``         ``session/prompt`` answers ``-32000 Authentication required``
                           (``data.category == "auth"``) until ``authenticate`` succeeded
``--auth-url``             ``authenticate`` first notifies ``_codebuddy.ai/authUrl``
                           with a login URL, then succeeds
``--auth-block``           with ``--auth-url``: never answer ``authenticate`` (login hung)
``--auth-delay S``         with ``--auth-url``: answer ``authenticate`` S seconds later
                           (a browser login that completes, just not instantly)
``--auth-fail``            ``authenticate`` answers ``-32000`` (login rejected)
``--reject-prompts N``     reject the first N prompts with the auth error even when
                           authenticated (a credential that expired mid-flight)
``--silent-methods LIST``  comma-separated methods that never answer (a stall
                           on one method only, e.g. ``session/new``)
``--record-calls PATH``    append one received method name per line, in order
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections.abc import Mapping
from typing import Any

HISTORY_SESSION = "ses_hist_1"


class FakeAcpAgent:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.next_session = 1
        self.sessions: dict[str, dict[str, Any]] = {}
        self.config: dict[str, list[dict[str, Any]]] = {}
        self.pending_prompt: dict[str, Any] | None = None
        self.permission_for: dict[int | str, str] = {}
        # The agent's own history (``opencode`` CLI sessions): present in
        # ``session/list`` but never created through the bridge.
        own_cwd = args.own_cwd
        for index in range(max(0, int(args.own_sessions))):
            session_id = f"ses_own_{index + 1}"
            self.sessions[session_id] = {
                "sessionId": session_id,
                "title": f"agent own history {index + 1}",
                "cwd": own_cwd,
                "updatedAt": f"2026-12-0{index + 1}T00:00:00.000Z",
                # ACP agents may report a message count; the bridge passes it on.
                "messages": (index + 1) * 2,
            }
        for index in range(max(0, int(args.foreign_sessions))):
            session_id = f"ses_foreign_{index + 1}"
            self.sessions[session_id] = {
                "sessionId": session_id,
                "title": f"another project {index + 1}",
                "cwd": "/tmp/other",
                "updatedAt": f"2026-12-09T00:00:0{index}.000Z",
            }
        # opencode's global ``session/list`` also carries every *delegated child*
        # session (a subagent's task): tagged ``_meta["opencode/child-session"]``
        # and newer than the user's own chats, so they dominate the raw list.
        for index in range(max(0, int(args.child_sessions))):
            session_id = f"ses_child_{index + 1}"
            self.sessions[session_id] = {
                "sessionId": session_id,
                "title": f"subagent task {index + 1}",
                "cwd": own_cwd,
                "updatedAt": f"2026-12-1{index}T00:00:00.000Z",
                "_meta": {
                    "opencode/child-session": {
                        "id": session_id,
                        "parentID": "ses_parent",
                        "title": f"subagent task {index + 1}",
                    }
                },
            }
        for index in range(max(0, int(args.no_cwd))):
            session_id = f"ses_nocwd_{index + 1}"
            self.sessions[session_id] = {
                "sessionId": session_id,
                "title": f"cwd-less session {index + 1}",
                "updatedAt": f"2026-12-08T00:00:0{index}.000Z",
            }
        if args.history:
            self.sessions[HISTORY_SESSION] = {
                "sessionId": HISTORY_SESSION,
                "title": "archived history",
                "cwd": "/tmp/agent-archive",
                "updatedAt": "2026-12-05T00:00:00.000Z",
            }
        self.authenticated = False
        self.authenticate_calls = 0
        self.prompt_calls = 0
        self.prompts_rejected = 0

    # ------------------------------------------------------------------ output
    def send(self, frame: Mapping[str, Any]) -> None:
        sys.stdout.write(json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()

    def log(self, kind: str, frame: Mapping[str, Any]) -> None:
        if not self.args.log:
            return
        row = {"kind": kind, **dict(frame)}
        with open(self.args.log, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")

    def result(self, request_id: Any, value: Any) -> None:
        self.send({"jsonrpc": "2.0", "id": request_id, "result": value})

    def error(self, request_id: Any, code: int, message: str, data: Any = None) -> None:
        error: dict[str, Any] = {"code": code, "message": message}
        if data is not None:
            error["data"] = data
        self.send({"jsonrpc": "2.0", "id": request_id, "error": error})

    def notify(self, method: str, params: Mapping[str, Any]) -> None:
        frame = {"jsonrpc": "2.0", "method": method, "params": dict(params)}
        self.send(frame)
        # `--log` records what we send too (`kind == "sent"`), so a test can prove
        # a replay reached us without instrumenting the bridge.
        self.log("sent", frame)

    def update(self, session_id: str, update: Mapping[str, Any]) -> None:
        self.notify("session/update", {"sessionId": session_id, "update": dict(update)})

    def request(self, request_id: int, method: str, params: Mapping[str, Any]) -> None:
        self.send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": dict(params)})

    # ------------------------------------------------------------------- model
    def model_options(self, current: str = "default/model") -> list[dict[str, Any]]:
        return [
            {
                "id": "model",
                "type": "select",
                "currentValue": current,
                "options": [
                    {"value": current, "name": current},
                    {"value": "deepseek-mainland/deepseek-flash", "name": "deepseek-flash"},
                ],
            }
        ]

    def capabilities(self) -> dict[str, Any]:
        session_caps: dict[str, Any] = {"close": {}, "delete": {}, "fork": {}, "resume": {}}
        if not self.args.no_list:
            session_caps["list"] = {}
        return {
            "loadSession": not self.args.no_load,
            "promptCapabilities": {"embeddedContext": True, "image": True},
            "sessionCapabilities": session_caps,
        }

    # ------------------------------------------------------------------ frames
    def handle(self, frame: dict[str, Any]) -> None:
        method = frame.get("method")
        request_id = frame.get("id")
        params = frame.get("params") or {}
        if not isinstance(params, dict):
            params = {}
        if not isinstance(method, str):
            self.handle_response(request_id, frame)
            return
        if request_id is not None:
            self.log("request", frame)
        else:
            self.log("notification", frame)
        if self.args.record_calls:
            with open(self.args.record_calls, "a", encoding="utf-8") as handle:
                handle.write(method + "\n")
        silent = {
            item.strip() for item in (self.args.silent_methods or "").split(",") if item.strip()
        }
        if method in silent:
            return
        handlers = {
            "initialize": self.on_initialize,
            "authenticate": self.on_authenticate,
            "session/new": self.on_new,
            "session/prompt": self.on_prompt,
            "session/set_config_option": self.on_set_config,
            "session/list": self.on_list,
            "session/load": self.on_load,
            "session/delete": self.on_delete,
            "session/cancel": self.on_cancel,
        }
        handler = handlers.get(method)
        if handler is None:
            if self.args.mode == "silent":
                return
            if request_id is not None:
                self.error(request_id, -32601, f"method not found: {method}")
            return
        handler(request_id, params)

    def initialize(self, request_id: Any, params: dict[str, Any]) -> None:
        method_ids = [item for item in (self.args.advertise_auth or "").split(",") if item.strip()]
        self.result(
            request_id,
            {
                "protocolVersion": 1,
                "agentCapabilities": self.capabilities(),
                "authMethods": [
                    {"id": method_id.strip(), "name": f"Login with {method_id.strip()}"}
                    for method_id in method_ids
                ]
                or [{"id": "fake-login", "name": "Login with fake", "description": "none needed"}],
                "agentInfo": {"name": "Fake ACP", "version": "0.0.1"},
            },
        )

    def on_initialize(self, request_id: Any, params: dict[str, Any]) -> None:
        self.initialize(request_id, params)

    def on_authenticate(self, request_id: Any, params: dict[str, Any]) -> None:
        """WorkBuddy shape: (a) immediate userinfo, or (b) authUrl + long block."""
        self.authenticate_calls += 1
        if self.args.auth_fail:
            self.error(request_id, -32000, "Authentication failed", {"category": "auth"})
            return
        if self.args.auth_url:
            self.notify(
                "_codebuddy.ai/authUrl",
                {
                    "authUrl": self.auth_url(),
                    "provider": "external",
                },
            )
            if self.args.auth_block:
                return  # a human is still in the browser: never answer
        if self.args.auth_delay:
            time.sleep(float(self.args.auth_delay))  # "browser finished after N s"
        self.authenticated = True
        self.result(
            request_id,
            {
                "_meta": {
                    "codebuddy.ai/userinfo": {
                        "userId": "u_fake_1",
                        "userName": "fake-user",
                        "authType": "personal",
                    }
                },
                "methodId": params.get("methodId"),
            },
        )

    def auth_url(self) -> str:
        return "https://www.workbuddy.cn/login?platform=workbuddy&state=state_fake&version=2.190.0"

    def on_new(self, request_id: Any, params: dict[str, Any]) -> None:
        if self.args.fail_new:
            self.error(
                request_id, -32000, "Authentication required: provider authentication required"
            )
            return
        session_id = f"ses_acp_{self.next_session}"
        self.next_session += 1
        self.sessions[session_id] = {
            "sessionId": session_id,
            "title": "fake session",
            "cwd": params.get("cwd") or "/tmp",
            "updatedAt": "2026-12-06T00:00:00.000Z",
        }
        self.config[session_id] = [] if self.args.no_model_config else self.model_options()
        self.result(request_id, {"sessionId": session_id, "configOptions": self.config[session_id]})

    def on_set_config(self, request_id: Any, params: dict[str, Any]) -> None:
        if self.args.no_model_config:
            # An agent with no model option: the whole method is missing.
            self.error(request_id, -32601, "method not found: session/set_config_option")
            return
        session_id = params.get("sessionId")
        value = params.get("value")
        options = self.model_options(value if isinstance(value, str) else "default/model")
        if isinstance(session_id, str):
            self.config[session_id] = options
        self.result(request_id, {"configOptions": options})

    def on_list(self, request_id: Any, params: dict[str, Any]) -> None:
        if self.args.no_list:
            self.error(request_id, -32601, "method not found: session/list")
            return
        self.result(request_id, {"sessions": list(self.sessions.values())})

    def on_load(self, request_id: Any, params: dict[str, Any]) -> None:
        """Replay an archived session, like `opencode acp` does.

        Real behaviour (opencode v2.2.5): the whole transcript is emitted as
        ``session/update`` notifications **before** the result frame, and only
        the last ``available_commands_update`` trails it.
        """
        session_id = params.get("sessionId")
        if self.args.no_load:
            self.error(request_id, -32601, "method not found: session/load")
            return
        if session_id == HISTORY_SESSION and self.args.history:
            for update in self.history_updates():
                self.update(HISTORY_SESSION, update)
            self.result(request_id, {"configOptions": self.model_options("default/model")})
            return
        # Any id the agent itself holds (its own history, or one `session/new`
        # made) can be loaded; the replay is what makes it promptable again.
        known = isinstance(session_id, str) and (self.args.load_any or session_id in self.sessions)
        if known:
            for index in range(max(0, int(self.args.load_frames))):
                self.update(
                    session_id,
                    {
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": f"msg_replay_{index}",
                        "content": {"type": "text", "text": f"replayed {index}"},
                    },
                )
            self.result(request_id, {"configOptions": self.model_options()})
            return
        # opencode's exact wording for an id this process does not hold.
        self.error(request_id, -32602, f"Invalid params: session not found: {session_id}")

    def history_updates(self) -> list[dict[str, Any]]:
        """``--history N`` messages: user/assistant alternating, chunk-per-message."""
        updates: list[dict[str, Any]] = []
        for index in range(max(0, int(self.args.history))):
            role = "user" if index % 2 == 0 else "assistant"
            message_id = f"msg_hist_{index}"
            updates.append(
                {
                    "sessionUpdate": "user_message_chunk"
                    if role == "user"
                    else "agent_message_chunk",
                    "messageId": message_id,
                    "content": {"type": "text", "text": f"{role} message {index}"},
                }
            )
        return updates

    def on_delete(self, request_id: Any, params: dict[str, Any]) -> None:
        session_id = params.get("sessionId")
        if isinstance(session_id, str):
            self.sessions.pop(session_id, None)
        self.result(request_id, {})

    # ------------------------------------------------------------------ prompt
    def reject_auth(self, request_id: Any) -> None:
        """The exact WorkBuddy frame: -32000 + ``data.category == "auth"``."""
        self.error(request_id, -32000, "Authentication required", {"category": "auth"})

    def on_prompt(self, request_id: Any, params: dict[str, Any]) -> None:
        session_id = params.get("sessionId") or "ses_unknown"
        mode = self.args.mode
        if mode == "silent":
            return
        self.prompt_calls += 1
        if self.args.require_auth and not self.authenticated:
            self.reject_auth(request_id)
            return
        if self.prompts_rejected < max(0, int(self.args.reject_prompts)):
            self.prompts_rejected += 1
            self.reject_auth(request_id)
            return
        if mode == "not_found":
            # opencode's exact shape after a restart / an agent-side delete.
            self.error(request_id, -32602, f"Invalid params: session not found: {session_id}")
            return
        if mode == "fail":
            self.error(
                request_id, -32000, "Authentication required: provider authentication required"
            )
            return
        if mode == "slow":
            self.work_slowly(session_id)
            self.emit_prompt_updates(session_id)
            self.result(
                request_id,
                {"stopReason": "end_turn", "usage": {"inputTokens": 7, "outputTokens": 2}},
            )
            return
        if mode == "cancel":
            self.pending_prompt = {
                "request_id": request_id,
                "session_id": session_id,
                "mode": "cancel",
            }
            return
        if mode == "permission":
            self.pending_prompt = {
                "request_id": request_id,
                "session_id": session_id,
                "mode": "permission",
            }
            self.permission_for[9001] = session_id
            self.request(
                9001,
                "session/request_permission",
                {
                    "sessionId": session_id,
                    "toolCall": {
                        "toolCallId": "tc1",
                        "title": "bash",
                        "kind": "execute",
                        "status": "pending",
                        "rawInput": {"command": "ls"},
                    },
                    "options": [
                        {"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
                        {"optionId": "allow_always", "name": "Always", "kind": "allow_always"},
                        {"optionId": "reject_once", "name": "Reject", "kind": "reject_once"},
                    ],
                },
            )
            return
        if mode == "reasoning":
            self.emit_reasoning_tool_updates(session_id)
            self.result(
                request_id,
                {
                    "stopReason": "end_turn",
                    "usage": {"inputTokens": 5, "outputTokens": 4},
                },
            )
            return
        self.emit_prompt_updates(session_id)
        self.result(
            request_id,
            {
                "stopReason": "end_turn",
                "usage": {
                    "inputTokens": 11,
                    "outputTokens": 2,
                    "totalTokens": 13,
                    "thoughtTokens": 3,
                    "cachedReadTokens": 4,
                },
            },
        )

    def work_slowly(self, session_id: str) -> None:
        """Burn ``--prompt-delay`` seconds without silence.

        ACP streams progress *during* a turn, so a real agent is never quiet for
        a whole turn; this reproduces that (a model thinking / tools running)
        while the flat request timeout would already have expired.
        """
        total = max(0.0, float(self.args.prompt_delay))
        interval = float(self.args.progress_interval or 0.0)
        started = time.monotonic()
        ticks = 0
        if interval <= 0:
            time.sleep(total)  # a stall: no frames at all
            return
        while True:
            remaining = total - (time.monotonic() - started)
            if remaining <= 0:
                return
            time.sleep(min(interval, remaining))
            ticks += 1
            self.update(
                session_id,
                {
                    "sessionUpdate": "agent_thought_chunk",
                    "messageId": "msg_slow_1",
                    "content": {"type": "text", "text": f"working {ticks} "},
                },
            )

    def emit_prompt_updates(self, session_id: str, text: str = "ok") -> None:
        self.update(
            session_id,
            {
                "sessionUpdate": "agent_thought_chunk",
                "messageId": "msg_acp_1",
                "content": {"type": "text", "text": "think"},
            },
        )
        for index, chunk in enumerate(text):
            self.update(
                session_id,
                {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "msg_acp_1",
                    "content": {"type": "text", "text": chunk},
                },
            )
            _ = index
        self.update(
            session_id,
            {
                "sessionUpdate": "usage_update",
                "used": 100,
                "size": 1000,
                "cost": {"amount": 0.0, "currency": "USD"},
            },
        )

    def emit_reasoning_tool_updates(self, session_id: str) -> None:
        """opencode-style chunked ids: same base id, per-part suffixes."""
        message_id = "msg_fake_1:reasoning:0"
        self.update(
            session_id,
            {
                "sessionUpdate": "agent_thought_chunk",
                "messageId": message_id,
                "content": {"type": "text", "text": "think"},
            },
        )
        self.update(
            session_id,
            {
                "sessionUpdate": "agent_message_chunk",
                "messageId": message_id,
                "content": {"type": "text", "text": "ok"},
            },
        )
        self.update(
            session_id,
            {
                "sessionUpdate": "tool_call",
                "messageId": "msg_fake_1:tool:0",
                "toolCallId": "tc_reasoning",
                "title": "read",
                "kind": "read",
                "status": "pending",
                "rawInput": {"path": "README.md"},
            },
        )
        self.update(
            session_id,
            {
                "sessionUpdate": "tool_call_update",
                "messageId": "msg_fake_1:tool:0",
                "toolCallId": "tc_reasoning",
                "title": "read",
                "kind": "read",
                "status": "completed",
                "content": [{"type": "content", "content": {"type": "text", "text": "hello"}}],
            },
        )

    def on_cancel(self, request_id: Any, params: dict[str, Any]) -> None:
        if self.pending_prompt is None:
            return
        session_id = self.pending_prompt["session_id"]
        self.emit_prompt_updates(session_id, text="stopped")
        self.result(self.pending_prompt["request_id"], {"stopReason": "cancelled"})
        self.pending_prompt = None

    # -------------------------------------------------------------- responses
    def handle_response(self, request_id: Any, frame: dict[str, Any]) -> None:
        self.log("response", frame)
        if request_id != 9001 or self.pending_prompt is None:
            return
        pending = self.pending_prompt
        self.pending_prompt = None
        outcome = (frame.get("result") or {}).get("outcome") or {}
        option = outcome.get("optionId") if isinstance(outcome, dict) else None
        text = "ok" if isinstance(option, str) and option.startswith("allow") else "denied"
        self.emit_prompt_updates(pending["session_id"], text=text)
        self.result(
            pending["request_id"],
            {
                "stopReason": "end_turn",
                "usage": {"inputTokens": 1, "outputTokens": 1},
            },
        )

    # -------------------------------------------------------------------- run
    def run(self) -> int:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                frame = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(frame, dict):
                self.handle(frame)
        return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="fake-acp-agent")
    parser.add_argument(
        "--mode",
        default="normal",
        choices=[
            "normal",
            "cancel",
            "permission",
            "fail",
            "silent",
            "slow",
            "exit",
            "reasoning",
            "not_found",
        ],
    )
    parser.add_argument("--log", default=None)
    parser.add_argument("--no-list", action="store_true")
    parser.add_argument("--own-sessions", type=int, default=0)
    parser.add_argument("--own-cwd", default="/tmp/agent-history")
    parser.add_argument("--child-sessions", type=int, default=0)
    parser.add_argument("--foreign-sessions", type=int, default=0)
    parser.add_argument("--no-cwd", type=int, default=0)
    parser.add_argument("--history", type=int, default=0)
    parser.add_argument("--no-load", action="store_true")
    parser.add_argument("--load-any", action="store_true")
    parser.add_argument("--load-frames", type=int, default=0)
    parser.add_argument("--no-model-config", action="store_true")
    parser.add_argument("--fail-new", action="store_true")
    parser.add_argument("--die-once", default=None)
    parser.add_argument("--advertise-auth", default=None)
    parser.add_argument("--require-auth", action="store_true")
    parser.add_argument("--auth-url", action="store_true")
    parser.add_argument("--auth-block", action="store_true")
    parser.add_argument("--auth-delay", type=float, default=0.0)
    parser.add_argument("--auth-fail", action="store_true")
    parser.add_argument("--reject-prompts", type=int, default=0)
    parser.add_argument(
        "--prompt-delay",
        type=float,
        default=0.0,
        help="``slow`` mode: how long the 'model' works before answering",
    )
    parser.add_argument(
        "--progress-interval",
        type=float,
        default=0.0,
        help="``slow`` mode: seconds between two agent_thought_chunk frames (0 = silent)",
    )
    parser.add_argument(
        "--silent-methods",
        default=None,
        help="comma-separated methods that never answer",
    )
    parser.add_argument("--record-calls", default=None)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.die_once:
        from pathlib import Path

        marker = Path(args.die_once)
        if not marker.exists():
            marker.write_text("died once\n", encoding="utf-8")
            return 3
    if args.mode == "exit":
        return 0
    return FakeAcpAgent(args).run()


if __name__ == "__main__":
    raise SystemExit(main())
