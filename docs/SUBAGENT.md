# Subagent mode: why it was unusable and what changed

Status: implemented 2026-12-30 in `packages/nini-core/nini_core/permission.py`
(`PermissionManager.inherited_scope`, `match_scope` hook) plus the child-side
prompt append in `packages/nini-core/nini_core/subagent.py`
(`SUBAGENT_SYSTEM_PROMPT`).

## 1. What was already there

Subagent orchestration was not missing. All the pieces of ADR-0014 / 0020 /
0021 / 0024 exist and are wired:

| Piece | Where |
| --- | --- |
| `task` tool in the model-visible registry | `nini_core/tools/__init__.py` (`TaskTool`) |
| Spawner: child session, budgets, fan-in, depth cap, cancellation | `nini_core/subagent.py` (`SubagentOrchestrator`) |
| Child creation + per-child caps + system append | `nini_core/runtime.py` `_spawn_child` (`mark_unattended`, `register_child`, `set_turn_budget`, `set_session_system`) |
| Events / API surface | `docs/API.md` §13 (`session.subagents`, `/children`, `sessions.subagents`) |

## 2. The break

A child session has **no attached client**, so `_spawn_child` marks it
`permissions.mark_unattended(child.id)`, and `PermissionManager.request` denies
every call that reaches the dialog branch immediately with
`reason = "no_approval_channel"` (`UNATTENDED_REASON`).

Before this change the scope tables were keyed by the session id only, so a
child body inherited **nothing** from its parent except the `/loop` bypass
(`in_bypass` already walked `_lineage`). Consequence:

* read / glob / grep style calls (`auto_allow`) worked;
* `write` / `edit` / `bash` were denied for the child even when the user had
  already granted that tool to the parent session (`scope="session"`);
* the parent's summary then read "denied: no approval channel", which looks like
  a broken tool rather than a policy answer — the reason "subagent mode does not
  work" was reported against.

## 3. How the other agents avoid this (design reference)

Checked on this machine on 2026-12-31 against the installed packages (quotes are
verbatim from them; the paths say exactly how far the evidence goes):

* **opencode** — `~/.opencode/bin/opencode` (Bun bundle). Its embedded OpenAPI
  text for session creation says: *"Opaque to OpenCode. Child sessions inherit
  the parent's metadata unless you pass your own."* and *"Applied on top of the
  agent's rules. Child sessions inherit the parent's rules unless you pass your
  own."* A config `permission` is *"Ordered tool permission rules applied to
  agent tool use"*. The child is a linked session (`A parentID creates a linked
  child session at its parent's location.`) whose completion returns as a
  `<background-result kind="subagent">` message, and asks travel as server
  events (`permission.asked` / `permission.replied`) — so a client attached to
  the tree still sees the child.
* **pi** — `@earendil-works/pi-coding-agent` 1.11.0, `docs/security.md`:
  *"Pi can read, change, and execute files with the permissions of the account
  that started it, and it does not ask for approval before every tool call.
  Extensions, package installers, language servers, and other child processes
  run with those same permissions unless an operating-system or virtualization
  boundary restricts them."* `docs/settings.md` and `docs/usage.md` contain no
  permission/approval key at all: the boundary is the OS/container, so there is
  no interactive grant for a child to miss. pi's subagent
  (`examples/extensions/subagent/index.ts:388`) spawns a real
  `pi --mode json -p --no-session` process and narrows it with `--tools` from
  the agent frontmatter (`agents.ts:97`) — narrowing is explicit, nothing asks.
* **Cursor** — `/Applications/Cursor.app/Contents/Resources/app/out/main.js`,
  protobuf descriptor `agent.v1`: `CustomSubagent` is
  `{ name, full_path, tools[], model, prompt, permission_mode, is_background }`
  and `CustomSubagentPermissionMode = { UNSPECIFIED, DEFAULT, READONLY,
  AGENT_ONLY }`. A subagent therefore runs under a *configured* mode (defaulting
  to the run's default) plus its own tool allow-list, not under a per-session
  interactive grant. Only the client wire schema was inspected here — Cursor's
  behaviour was not exercised, so the UI semantics are inferred.

Common shape: the answering policy is never a live dialog inside the child — it
is an inherited ruleset (opencode), an OS boundary with no dialog anywhere
(pi), or a configured mode on the subagent definition (Cursor). Nini had none
of the three: its dialog is per-session and nobody is attached to the child, so
the only thing that can answer is a grant already standing in the parent.

## 4. The fix

Bring the child up to parity with the mechanism the repo already trusted for
`/loop`: **a standing grant travels down the lineage**.

* `PermissionManager.inherited_scope(session, tool)` walks `_lineage`
  (`register_child(parent, child)`, already called in `_spawn_child`) and
  answers `"session"` when any ancestor holds a **session**-scoped grant for
  that tool (or `"*"`).
* `match_scope` keeps its order: turn table → own session table → ancestors, so
  the `permission.resolved` event still attributes the allow to `by="policy"`
  with `scope="session"`.
* Only **session** scopes are inherited. A `turn` grant names one turn id of the
  parent, which the child's own turns never match and which dies with that turn
  — inheriting it would silently widen it to session-wide.
* Inheritance is a lookup, not a copy: `session_scopes(child)` stays empty, and
  nothing new is persisted or published besides the usual `permission.resolved`.
* The unattended deny is unchanged for everything the parent has **not**
  granted: the call still fails fast with `no_approval_channel` and no dialog
  waits for the timeout.
* Note (2026-12-31): inside trusted roots (the data home and registered project
  roots) a child's call — e.g. default-cwd `bash` in the workspace — is
  auto-approved *before* this gate; set `NINI_PROJECT_WRITES=ask` to disable
  trusted-root auto-approval and keep the unattended deny reachable.
* The child is told this in `SUBAGENT_SYSTEM_PROMPT` ("do not retry a refused
  call — report what you needed and why"), so a real denial comes back as an
  actionable summary instead of a retry loop.

Tests (`packages/nini-core/tests/test_permission.py`): a child inherits the
parent's session grant without a dialog; a grandchild inherits, an unrelated
session does not; `"*"` covers every tool; a parent `turn` grant does not travel;
a child with no parent grant is still denied as `no_approval_channel`.

## 5. What is still open

* **The child's own request is invisible in the UI.** An allow inherited this
  way emits `permission.resolved` with `by="policy"`; there is no dialog to
  show, which is intended, but a `permission.requested` card is what the desktop
  UI uses to make a subagent's refusal visible — a refused child currently shows
  up only in its own summary.
* **Grants made *after* the child starts** work (the lookup is live), but they
  are not announced to the child session.
* **Deliberate asymmetry**: the child inherits grants, not refusals. A tool the
  parent denied session-scoped is still not remembered as a deny anywhere in
  `PermissionManager`, so the child re-asks (and is refused as unattended).
