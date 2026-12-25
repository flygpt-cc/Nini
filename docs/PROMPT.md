# Prompt engineering

Status: implemented 2026-12-17 (`packages/nini-core/nini_core/prompts.py`,
wired in `packages/nini-core/nini_core/agent.py` and `runtime.py`,
tool contracts in `packages/nini-core/nini_core/tools/`, summary rules in
`packages/nini-core/nini_core/autocompact.py`).

Nini's built-in agent assembles its **system prompt** from stable layers, picks
a small model-family variant for the session's model, renders tool guidance only
for the tools registered in that turn, and appends a cache-safe environment
block. The design follows the prompt-engineering patterns of OpenCode (sectioned
base prompt, dynamic tool guidance rendered from the actual tool set, per-model
addenda, explicit boundaries for delegation/destructive actions/autonomy,
structured compaction hand-over) adapted to Nini's runtime layers and its
provider prefix-cache rules.

## Layer order

The system prompt is sent as one `system` message. Layers are ordered from
most stable to most specific:

| # | Layer | Source | Changes | Notes |
| --- | --- | --- | --- | --- |
| 1 | **base prompt** | `prompts.build_base_prompt(profile)` | prompt release only (`PROMPT_VERSION`) | identity/workspace, harness rules, communication, codebase conventions, safety/autonomy, delegation |
| 2 | **identity files** | `IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md` | next turn after an edit (docs/IDENTITY-FILES.md) | appended to the base prompt exactly as before |
| 3 | **tool guidance** | `prompts.render_tool_guidance(registry.names)` | when the tool registry changes (e.g. MCP) | one line per tool actually present; absent tools have no line |
| 4 | **environment** | `prompts.render_environment(...)` | next turn (session `cwd` change) | `workspace`, `cwd`, `platform`; no clock/hostname/username |
| 5 | **AGENTS.md** | `instructions.py` | **frozen at session start**; edits arrive as layer 11 deltas (docs/AGENTS.md) | runtime project instructions: only the initial snapshot, re-frozen on compaction |
| 6 | **skill index** | `skills.py` | next turn / skill install | ≤300-token index, bodies stay behind the `skill` tool |
| 7 | **session role** | subagent identity | session-scoped | subagent sessions only |
| 8 | **compaction summary** | `autocompact.py` | compaction boundary | structured nine-section note |
| 9 | **working state** | `workstate.py` | next turn | inherited project conclusions + session ledger |
| 10 | **turn append / directive** | checkpoint directive | per turn | never persisted; rides as a trailing wire system message |
| 11 | **synthetic `<system-update>`** | `@skill:` guidance and `instructions` deltas, persisted as a `role="synthetic"` message | once, at its position | not a system-prompt append: the model reads it as a `user` message where it was created, so later requests keep the prefix (R6) |

Steps 1–4 are snapshotted **once at turn start** by the agent. Every provider
request inside one turn carries the same system-prompt bytes, so provider prefix
caches keep hitting even if a tool edits `AGENTS.md`, the cwd changes or an MCP
connector appears mid-turn. The next turn re-resolves the model profile, tool
set, cwd and files — except layer 5, which is the session's frozen snapshot
(below).

## Prefix stability (R6)

The invariants below keep the *middle* of the request stable too, so a turn only
pays for the tokens it appends:

- **History floor** (`Agent._pin_history_floor`, `sessions.metadata.context.floor`):
  the count window (`context.messages`, default 60) drops from the front only
  when the kept rows outgrow the budget, and then slides in one 70% chunk. A
  turn that fits re-sends the same history prefix instead of shifting it. When a
  compaction summary exists, its floor is the request's left edge and the count
  floor is aligned to it, so consecutive turns keep the same first kept unit
  until the next compaction.
- **Pre-request compaction** (`Agent._compact_before_request`, T1385): when the
  estimated next request crosses the watermark, compaction runs synchronously
  before the provider call and lands below the trigger with headroom; below the
  watermark nothing runs, so the summary, floor and prefix bytes stay unchanged
  between compactions (contract §42).
- **Synthetic rows instead of system-prompt appends**: the `@skill:` guide is a
  persisted `role="synthetic"` message (`Agent.SYNTHETIC_ROLE`) written right
  after the opener. It replays to the provider as a `user` message at its
  position (never edited later), so it does not rewrite the system prompt for
  one turn. Layer 10 (checkpoint directive) still rides as a trailing wire
  system message because it is per-turn and never persisted. Base prompt tells
  the model that `<system-update>` blocks are harness instructions.
- **Instruction state** (`Agent._apply_instruction_state`,
  `session_instruction_state` / `instruction_blob`, SCHEMA_VERSION 21): layer 5
  is the section the session was **first** told (`instruction_blob` behind the
  `section` state row), not the file on disk. `resolve_instructions` still runs
  every turn, but an edited / created / removed `AGENTS.md` (or a cwd move) is
  delivered as one `<system-update key="instructions">` synthetic row — the same
  `agents:<absolute path>` keys are hashed (`session_instruction_state`), only
  changed keys are rendered, and the state row advances so the delta is sent
  once. A compaction summary re-freezes layer 5 to the files on disk (the old
  deltas are gone from the transcript) and re-baselines every source hash.

## Base prompt

The base prompt is sectioned and shared by every profile:

- **Role and workspace** — Nini works inside one workspace; tool paths resolve
  inside it or require explicit approval.
- **Harness and tools** — prefer dedicated tools over shell, batch independent
  calls, investigate before changing, read failure `code`/`hint`.
- **Communication** — lead with the outcome, concise, workspace-relative paths,
  quote exact commands/errors, finish with what changed and how it was verified.
- **Working in codebases** — match nearby style, inspect before replacing, never
  claim an unrun test passed.
- **Safety and autonomy** — never reset/discard edits you did not make; ask
  before destructive/irreversible actions; stay in task scope.
- **Delegation** — do not spawn subagents unless the user, `AGENTS.md` or a
  skill asks, or the work is clearly separable and large.

The base prompt (with any variant addendum) is kept within the architecture's
P0 budget of **≤600 tokens** (measured with `nini_core.tokens.tokens_est_hi`).
There are no raw placeholders: guidance for a missing tool is omitted rather than
left unfilled.

## Model-family variants

`prompts.resolve_profile(model)` maps a provider/model reference to a profile
and `build_base_prompt(profile)` appends that profile's short addendum. The
matching is case-insensitive and accepts bare ids, `provider/model`,
aggregator paths (`openrouter/openai/gpt-5`) and `#variant` / `:tag` suffixes.
The model segment (after the last `/`) is checked first, provider prefixes are a
fallback, and **anything unknown returns `default`** (the base prompt
byte-for-byte).

| Profile | Current addendum focus |
| --- | --- |
| `default` | none (unknown models land here) |
| `anthropic` | comment density: comment non-obvious logic only; plain-prose final explanation |
| `gpt` | harness adherence: concise tool-call batches with exact names/arguments; result-first final answer |
| `gemini` | rely on tool results; small verifiable edits; cite exact paths |
| `deepseek` | explicit tool arguments; verify results; short final summary with paths and test outcomes |
| `qwen` | brief plan then verify with tools; concrete final answer |
| `kimi` | step-by-step explicit tool arguments; outcome-first summary |

The profile is resolved from the **session's actual routed model** (per-session
`model` ref + provider router), not only the daemon default. Calling
`PUT /api/sessions/{id}` / `set_session_model` and running the next turn switches
the profile.

## Environment block

The environment block is intentionally cache-safe:

```text
# Environment
- workspace: /abs/workspace/root
- cwd: /abs/session/cwd
- platform: darwin
```

- No timestamp, hostname or username; identical inputs produce identical bytes.
- `cwd` comes from the session row at turn start; a `cwd` change applies on the
  next turn.
- Frozen inside a turn with the rest of the auto layers.

## Explicit `system_prompt` keeps full control

A caller that constructs the runtime with an explicit `system_prompt` gets
**exactly** that string. No model variant, tool guidance or environment block is
added, and identity files are not loaded (same rule as docs/IDENTITY-FILES.md).
`AGENTS.md` stays opt-in via `instructions=True`. The daemon never passes an
explicit `system_prompt`, so a stock install always uses the layered prompt.

## Tool descriptions and failure hints

Every built-in tool's `description` is capped at **≤400 characters** and states
both its output shape (`Output: ...`) and its failure semantics (`Fails ...`).
Tool schemas and behavior are unchanged.

Failed tool calls carry an optional `hint` derived from the structured error
code (`nini_core.tools.base.ERROR_HINTS`):

| Code | Hint theme |
| --- | --- |
| `path_escape` | use a workspace-relative path; locate files with `glob`/`grep` |
| `not_found` | check spelling with `glob`; copy `old_string` exactly for `edit` |
| `bad_arguments` | check the schema: required args, types, non-empty values |
| `binary_file` | not text; inspect with `bash` (`file`, `xxd`) |
| `timeout` | output before the deadline is kept; rerun once with a larger `timeout_s`, no `sleep` polling, or split the work |
| `ambiguous_match` | add context or pass `replace_all=true` |
| `is_directory` | list with `glob`/`ls`, then read a file inside it |
| `bad_pattern` | fix the regex or pass `literal=true` |
| `exit_code` | read the output/stderr, fix the command, then rerun |

Also covered: `external_path_denied`, `not_a_directory`, `unknown_tool`,
`internal_error`, `workstate_unavailable`, `question_unavailable`,
`skill_unavailable`, `skill_not_found`, `skill_denied`, `subagent_unavailable`.

The hint is additive and backward compatible:

- `ToolResult.hint` (optional field; `to_dict()` includes it only when present);
- the persisted tool part carries `state.hint` and the `tool.result` event
  includes `hint` when present;
- the model sees it in the tool message after the error: `…\nHint: …`;
- a failed call's output is sent with it, so a non-zero `bash` exit or a timed-out
  command keeps its stdout/stderr: the wire message is
  `error\nOutput:\n<output so far>\nHint: <hint>` (error and hint stay first, the
  output block is omitted when empty);
- `error` and `code` keep their existing shapes, so existing clients and tests
  are unaffected.

## Compaction summary prompt

`SUMMARY_SYSTEM` keeps the fixed Chinese sections (`目标 / 需求 / 已完成 / 关键事实 /
决策 / 死路 / 相关文件 / 未决 / 下一步` — `需求 / 决策 / 相关文件` were added in
v3 from opencode's template; an older note simply leaves them empty) and the
existing merge/parse logic, plus the exclusion rule: never restate what the
system prompt or AGENTS.md says, never quote raw tool output. It also carries
the six preservation rules:

1. file paths, symbol names, commands, error strings and URLs are verbatim;
2. unanswered user requests / open questions keep the user's exact wording;
3. workflow state carries status + id (`uncommitted` / `committed` / `pushed` /
   `in review` / `merged`, plus commit or PR id);
4. a new checkpoint supersedes older facts; drop an old item only when refuted
   or resolved;
5. over budget, progressively shorten old items to one `id + status` line and
   mark it `OMITTED` — never drop silently;
6. never invent facts; label inference/uncertainty as `推测:`.

`COMPACTION_PROMPT_VERSION` (currently `3`) versions these rules.

## Versions

| Constant | Location | Bump when |
| --- | --- | --- |
| `PROMPT_VERSION` | `nini_core.prompts` | base prompt, model-family addenda or tool guidance change (currently `3`: `bash`/`task` guidance — `timeout_s`, no `sleep` polling, `detach=true`) |
| `COMPACTION_PROMPT_VERSION` | `nini_core.autocompact` | summary rules / section template change |

## Observability

`runtime.info()["prompt"]` and `GET /api/info.prompt` expose metadata only —
never prompt text or identity file contents:

```json
{
  "prompt": {
    "prompt_version": 3,
    "profile": "default",
    "base_chars": 1819,
    "tool_guidance_chars": 1200,
    "environment_chars": 89,
    "compaction_prompt_version": 3,
    "auto": true
  }
}
```

The `profile`/`base_chars`/`*_chars` values reflect the most recently resolved
turn (or the default model before the first turn). `auto` is `false` when an
explicit `system_prompt` disables auto assembly. A stub or adapter runtime that
does not compose prompts reports `"prompt": null`, while the key is always
present. After a compaction, `compaction_info(session)` also reports the
`prompt_version` that wrote the summary.

## Relationship to OpenCode

Nini took the following patterns from OpenCode's prompt package and adapted them
to its own layers:

- sectioned base prompt (harness / communication / codebases / boundaries);
- tool guidance rendered conditionally from the tools that actually exist,
  with no unresolved `${...}` placeholders;
- per-model-family addenda and a safe `default` fallback;
- workspace/environment facts in the system prompt;
- explicit delegation and destructive-action boundaries;
- structured compaction hand-over with verbatim preservation rules.

Nini's differences: the base prompt stays compact (≤600 tokens + short
addendum), the environment block is deliberately free of volatile data so the
provider prefix cache stays valid, and identity/AGENTS.md/skills/workstate keep
their existing fixed order and protection semantics (docs/IDENTITY-FILES.md,
docs/AGENTS.md, docs/WORKSTATE.md).
