# Runtime project instructions (`AGENTS.md`)

Status: implemented 2026-12-15 in core (`packages/nini-core/nini_core/instructions.py`,
wired in `packages/nini-core/nini_core/runtime.py` and `agent.py`); session-frozen
sections + `<system-update>` deltas since 2026-12-17 (P1, docs/PROMPT.md R6).

Nini's runtime natively loads `AGENTS.md` project instruction files and appends
them to the engine's **system prompt** as plain text. They are how a repository
tells the assistant how to work in it — build commands, conventions, review
rules — without editing Nini's code, workspace identity files, or the database.

> Workspace identity files (`IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md`)
> are a separate layer: see [`docs/IDENTITY-FILES.md`](./IDENTITY-FILES.md).
> `AGENTS.md` is the per-project instruction layer.

## Discovery and sources

At the start of **every turn** the runtime resolves the files that apply to the
session's `cwd` (default: the daemon workspace):

| Order | Source | Path | Notes |
| --- | --- | --- | --- |
| 1 | global | `<identity_home>/AGENTS.md` | `NINI_HOME`-level file (the same home that holds `IDENTITY.md` etc.) |
| 2 | project (outermost) | `<root>/AGENTS.md` | the project root / workspace root that contains `cwd` |
| 3 | project (nested) | `…/<subdir>/AGENTS.md` | every directory from the root down to `cwd`, outermost first |
| last | project (innermost) | `<cwd>/AGENTS.md` | the most specific file |

- Merge order is **global → outermost → innermost**; later (more specific)
  files come last and the fixed lead-in tells the model to prefer them where
  they conflict.
- The project walk is bounded by the most specific writable root that holds
  `cwd` — the workspace or a registered project root (`RootSet.root_for`). The
  runtime **never** reads a path above that boundary, and it never guesses a
  path from `.git`.
- Duplicate paths (compared by real path) are loaded once. If the global home
  is the same directory as the project root, that `AGENTS.md` appears once.
- `CLAUDE.md` fallback: a directory with no `AGENTS.md` of its own falls back to
  `CLAUDE.md` (same limits, same statuses). With both files, only `AGENTS.md`
  is read, and `InstructionFileStatus.name` / `path` record the filename that
  was actually used.
- Content is inserted **verbatim** as plain text (only surrounding whitespace
  is stripped). There is no templating, no variable interpolation and no code
  execution.
- Only the session's **initial** section lives in the system prompt. The text
  the model is first told is frozen in `instruction_blob`; later edits are
  delivered as a persisted `role="synthetic"` `<system-update key="instructions">`
  message (see "Refresh and per-turn stability"), which *is* part of the
  transcript and its budget. The file body itself is never logged.

## Budgets and truncation

| Limit | Value | Behaviour |
| --- | --- | --- |
| One file | 8192 bytes | Content past the cap is cut; the file ends with `\n…[truncated at 8192 bytes of <original-len>; full text: <path>]` |
| One session (all files) | 24576 bytes | Once spent, later files are **not** loaded and a closing note names every skipped path: `…[instructions budget of 24576 bytes exhausted; not loaded: <path>, …]` |
| Empty / whitespace-only | — | Skipped (`skipped_empty`) |
| Not a regular file (e.g. a directory) | — | Skipped (`skipped_not_file`) |
| Missing | — | Skipped (`skipped_missing`) |
| Unreadable (permissions, I/O, dangling symlink) | — | Skipped with a log warning (`skipped_unreadable`) |
| Symlink resolving outside the boundary | — | Not read (`skipped_outside`) |
| `AGENTS.md` above the boundary | — | Not read (`skipped_outside`, nearest outside candidate only) |

Files are decoded as UTF-8 with `errors="replace"`. A read failure never blocks
daemon startup or a turn: the problem becomes a per-file status and the other
files still load.

## Refresh and per-turn stability

There is no watcher and no restart:

1. At the start of each turn the runtime resolves the files for that session's
   current `cwd` (session `cwd` is re-read from the store, so a `PATCH
   /api/sessions/{id} {"cwd"}` applies to the next turn).
2. On the session's **first** turn the rendered section becomes system-prompt
   layer 5 and is **frozen**: `session_instruction_state` keeps the `section`
   hash (`instruction_blob` holds the text) plus one `agents:<absolute path>`
   hash per source (`SCHEMA_VERSION 21`).
3. Every later turn compares this turn's discovery with those hashes. Layer 5
   stays the frozen section, so **the system prompt does not change when a file
   is edited**. Edits, creations, deletions and `mtime`/`size` changes appear on
   the next turn as one persisted `role="synthetic"` message
   `Agent._append_system_update(…, kind="instructions")`:
   `<system-update key="instructions">` carrying only the changed files (new
   text under `## <absolute path>`, deleted files as `removed`), ordered by
   path, deterministic bytes. The source hash advances so the same delta is
   sent once; an unchanged turn appends nothing.
4. The result is snapshotted for the whole turn: every provider request inside
   one turn carries the exact same system prompt bytes, so provider prefix
   caches keep hitting even if a tool edits `AGENTS.md` mid-turn.
5. When a compaction summary replaces the transcript (the earlier deltas are
   gone with it), `section` is re-frozen to the files on disk and every source
   hash is re-baselined; no delta is stacked on top of the summary.
6. Instructions are keyed per session, so sessions in different projects (or
   parallel subagents) never see each other's files.

## Explicit `system_prompt` keeps full control

Same rule as workspace identity files:

- A caller that constructs the runtime with an explicit `system_prompt`
  (embedding, tests, a custom front-end) gets **exactly** that string; no
  `AGENTS.md` is loaded or appended, and `/api/info.instructions` reports
  `{"files": [], "chars": 0}`.
- To force it off even for the default prompt, pass `instructions=False`.
- To explicitly opt a custom prompt in, pass `instructions=True`; the runtime
  then appends the resolved `AGENTS.md` section after the custom prompt.
- The daemon never passes an explicit `system_prompt`, so a stock install always
  uses the files (`instructions=None` → enabled when `system_prompt` is omitted).

## Observability

`runtime.info()` adds an `instructions` object (the daemon's `/api/info`
surfaces it once the service route forwards it). It exposes metadata only —
the file body is never returned by the API, logs, or events:

```json
{
  "instructions": {
    "files": [
      {
        "name": "AGENTS.md",
        "path": "/home/me/.nini/workspaces/default/AGENTS.md",
        "source": "global",
        "status": "loaded",
        "bytes": 512
      },
      {
        "name": "AGENTS.md",
        "path": "/home/me/proj/AGENTS.md",
        "source": "project",
        "status": "truncated",
        "bytes": 8192
      }
    ],
    "chars": 9310
  }
}
```

`status ∈ loaded | truncated | skipped_missing | skipped_empty |
skipped_not_file | skipped_unreadable | skipped_budget | skipped_outside`.
`source ∈ global | project`, and `name` is the file that was actually read
(`AGENTS.md`, or `CLAUDE.md` where the fallback applied). `bytes` counts the
bytes of *that file* included in the prompt (0 when skipped, exactly 8192 when
truncated). `chars` is the
rendered section size appended to the system prompt (`0` when nothing loaded).
Because `runtime.info()` is a daemon-level view, `files`/`chars` reflect the
most recently resolved session (or the workspace at construction); per-session
behaviour is isolated inside the agent.

## Security notes

- `AGENTS.md` text is sent to the configured model provider as part of the
  system prompt. Do not put secrets or anything you would not paste into the
  chat in it.
- Only regular files inside the allowed boundary are read. Symlinks whose
  target resolves outside the boundary are refused (`skipped_outside`).
- Content is never executed, evaluated, or interpolated.
