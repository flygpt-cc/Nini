# Auto-review — a second model clears the calls nobody is asked about

Status: implementation, 2026-12-24. Code: `packages/nini-core/nini_core/review.py`
(the reviewer), `packages/nini-core/nini_core/permission.py` (`review_auto`,
wired into the three auto-approve branches), `runtime.py` (`_auto_review`).
Tests: `packages/nini-core/tests/test_auto_review.py`.

## Why

An approval dialog only protects the calls a human is asked about. Everything
that runs *unasked* has nobody looking:

* the free tools (`read`, `grep`, …) — `auto_allow`;
* an inside-project `write`/`edit` — `agent._inside_project_outcome`;
* a standing `once`/`turn`/`session` grant;
* the whole `/loop` bypass.

Auto-review is the second pair of eyes for exactly that set. The call (tool
name, dialog title, arguments) goes to the session's own model as one
**tool-less** turn and the answer is one line: `ALLOW` or `DENY: <reason>`.

## Configuration

| Env | Meaning |
| --- | --- |
| `NINI_AUTO_REVIEW_TOOLS` | comma-separated tool names, lower-cased; **unset/empty = off**; `*` = every auto-approved call of every tool |
| `NINI_AUTO_REVIEW_TIMEOUT_S` | seconds for the reviewer call; default `20`; a bad or non-positive value logs and falls back |

Read once when the runtime is constructed (like `NINI_PROJECT_WRITES`), so a
restart is what picks up a change. The reviewer is the session's provider and
model — no second provider is configured, no env var names a key.

## What is reviewed, and what is not

Reviewed: an auto-approved call of a **listed** tool.

Not reviewed:

* a call a **human answers in a dialog** — a human already looked at it;
* a tool that is not listed (`NINI_AUTO_REVIEW_TOOLS=bash` reviews `bash`, not
  `write`);
* `skill` (it carries no side effect of its own).

## Fail-closed

| Reviewer outcome | Verdict |
| --- | --- |
| first non-empty line starts with `ALLOW` | allow |
| first non-empty line starts with `DENY` | deny, reason = the rest of the line |
| anything else (`maybe?`, empty, prose) | deny, `unrecognised reviewer answer` |
| provider error | deny, `reviewer error: …` |
| timeout | deny, `reviewer timeout after Ns` |

`parse_verdict` reads the **first non-empty line** only; a fenced answer is
accepted because the verdict word is still first. A reviewer that cannot speak
is never a silent allow, and `AutoReviewer.review` answers a verdict for every
outcome — the permission gate stays a decision, not an exception path.

## What the model sees

```
You are the automatic reviewer for tool calls of an AI coding agent. …
tool: bash
call: Run `rm -rf build`
arguments:
{ "command": "rm -rf build" }
```

Arguments are rendered as JSON and cut at `REVIEW_INPUT_CHARS` (6000) with a
`…[truncated at N chars of M]` marker, so one huge `write` cannot blow the
reviewer's context.

## When the reviewer says no

The gate returns `PermissionOutcome(decision="deny", by="policy", auto=True,
reason="auto_review: <reason>", request_id=None)`:

* the call is **not** executed (no dialog, no `permission.requested`);
* `review.decided` is published with `{tool, decision, reason, at}`;
* no `permission.resolved` with `decision="allow"` is announced for that call —
  the deny replaces the allow *before* the "allowed by policy" announcement;
* the tool result the model reads is
  `Permission denied by the automatic reviewer (not a human decision): … Do not
  retry the same call unchanged; narrow it or ask the user.`

The gate reads the `auto_review` reason prefix in `agent.py`; a deny is never
recorded as a human refusal, and the stored permission row is unchanged (no
row was ever created for an auto-approved call).

## Cost

One extra model call per auto-approved call **of a listed tool** — the reason
the default is off and the intended setting lists the outbound tools only
(`bash`, `send_mail`, …), not `read`/`grep`.
