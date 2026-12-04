# `task` tool — live demo (no install)

The `task` tool ships in the **default tool registry** (`nini_core/tools/__init__.py`),
so every runtime already has it. You do not need a new app, a new client or a config
flag to try it — this directory drives the same `nini_core` runtime the daemon runs,
in-process.

> The implementation is commented against ADR-0014 (fan-out budgets), ADR-0020
> ("agent as tool") and ADR-0021 (abort cascade). Those numbers appear only in code
> comments; `docs/adr/` stops at 0003, so the constants below are the checkable
> contract — `nini_core/subagent.py:30-51` is the whole set.

```bash
uv run python examples/subagent-task/demo.py            # real model
uv run python examples/subagent-task/demo.py --offline   # scripted, no network
```

The real-model run uses whatever `provider_from_env()` resolves — `~/.nini/providers.json`
first, then `NINI_BASE_URL` / `NINI_API_KEY` / `NINI_MODEL`, then the local echo stub.
`--offline` pins the echo stub, so it works on a plane.

## What to look for

```
0.01s ⚙ task {"tasks": [{"prompt": "…", "label": "config"}, …]}
0.01s   ＋ child session 'config' is born (parent = root)
0.01s · parent sees 3 child(ren): config(running), cache(running), orders(running)
```

Three things happen that a plain "call the model again" loop would not do:

1. **A real session per child.** Each child gets its own row in sqlite, its own
   turn, its own tools and its own permission prompts. You can open it later
   (`/api/sessions/{id}`) — the work is not a hidden inner loop.
2. **Only a summary comes back.** The parent's tool card carries
   `{ok, label, conclusion, files_touched, open_questions}`, capped at 500 tokens
   per child by `fit()`. The child's transcript stays in the child.
3. **The parent stream shows collapsed rows.** `session.subagents` fires on the
   *parent's* stream as each child changes status, so a UI can render the fan-out
   without copying the children's events into the parent timeline.

The last lines of the report prove (2) numerically:

```
root       messages= 4  text_chars=2182
Cache usage messages= 8  text_chars=1983
the parent's tool card holds 4486 chars of summary. The children wrote 5237
chars of transcript into their own sessions — the parent's context never sees
one of them.
```

On a five-file toy workspace the 500-token cap can exceed the transcript, so the
demo says so rather than pretending the split always saves tokens. The property
that holds at any size is the one that matters: **the parent's context cannot grow
with what a child read.**

## The limits, visible in the same run

- **Fan-out cap** — at most 3 children run at once per parent
  (`SUBAGENT_MAX_PARALLEL_PER_PARENT`); the rest queue. A global window of 4
  keeps a fan-out from opening more provider streams than the daemon allows.
- **Depth cap** — `SUBAGENT_MAX_DEPTH = 2` counts the *child's own* depth, so
  root → child → grandchild is allowed and the grandchild's `task` call is the
  one refused (`status: error`, `"depth"` in the message). A child spawning a
  child is fine; a third generation is not.
- **Parent dies ⇒ child dies** — abort the root and the children are cancelled
  and forced back to `idle` (`ABORT_CONFIRM_TIMEOUT_SECONDS = 10` before the
  force), never left as orphans.

## Verified against a real daemon

The in-process demo is the cheap check; this is the same prompt through the real
`nini serve` + `nini run` path, on a throwaway `NINI_HOME` with a real provider
(4m17s wall clock, 3.7k in / 1.3k out on the *root* turn — the children's tokens
never appear in that count):

```
$ nini run -y "…delegate each question with the task tool…"
→ ses_001a241c6325f4b67a415 · <model>

$ sqlite3 $NINI_HOME/nini.db "select label,kind,parent_id,status from sessions"
root            root      parent=None           idle
load_config     subagent  parent=ses_001a241c…  idle
Cache TTL       subagent  parent=ses_001a241c…  idle
order total     subagent  parent=ses_001a241c…  idle
```

Three `subagent` rows, one parent, each its own session you can open later with
`nini attach <id>`. The root's answer cited all three conclusions — including a
finding no single child had ("`load_config` has no callers, so the cache's TTL is
never actually configured") — which is the composition working: the parent saw
summaries, not transcripts, and still had room to reason over them.

## Want the UI instead of a terminal?

No install either — the console is in this repo:

```bash
pnpm install
pnpm dev:service                 # daemon + API
pnpm -C apps/web dev             # http://localhost:5173
```

Ask it something that needs three searches ("find where X is defined, where Y is
used, and how Z is computed") and the fan-out shows up as collapsed child rows
under the `task` tool card.

## Tests

`packages/nini-core/tests/test_subagent_task_tool.py` covers the six contracts
above (summary-only, fan-out order, concurrency cap, depth cap, cascade abort,
and `subagent_unavailable` when no orchestrator is wired).
