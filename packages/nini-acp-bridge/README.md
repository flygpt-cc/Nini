# nini-acp-bridge

Expose an [Agent Client Protocol](https://agentclientprotocol.com) agent (for
example `opencode acp`) to Nini as a built-in Personal Agent.

The bridge is a Nini *adapter* (contract §25): the daemon drives it over
newline-delimited JSON-RPC 2.0, and the bridge translates every call into ACP
frames on the agent's stdio. Sessions, messages, events and approvals all land
back in Nini, so all five clients drive the ACP agent like any other runtime.

```bash
# from the repo root (workspace member)
uv run python -m nini_acp_bridge --acp-command "opencode acp"

# or drive an agent that serves ACP over streamable HTTP (WorkBuddy)
uv run python -m nini_acp_bridge --acp-http http://127.0.0.1:7789 \
  --acp-connect /api/v1/acp/connect --acp-header "x-codebuddy-request: 1" --name WorkBuddy
```

Point `~/.nini/config.toml` at it:

```toml
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "opencode"
name = "OpenCode"
command = ["nini-acp-bridge", "--acp-command", "opencode acp", "--model", "deepseek-mainland/deepseek-flash"]
```

Docs: [`docs/ACP-BRIDGE.md`](../../docs/ACP-BRIDGE.md). License: MIT.

<<<<<<< HEAD
## Agents without `session/list`

An agent may keep its history in a local sqlite file and still not implement ACP
`session/list` — WorkBuddy (CodeBuddy CLI) answers `-32601 Method not found`
there, so `initialize` advertises only `loadSession: true`. Without help the
bridge computes `sessions.remote = false` and the host can only answer
`GET /api/agents/workbuddy/sessions` with `501 agent_history_unsupported`, even
though `session/load` accepts any id it is given.

`--session-db PATH` closes that gap: the bridge reads the agent's own index
read-only and treats its rows as `session/list` rows.

```bash
nini-acp-bridge \
  --acp-command "$HOME/.nini/cli/bin/workbuddy-cli.sh --acp" \
  --acp-auth internal \
  --session-db "$HOME/.workbuddy/workbuddy.db" \
  --cwd /path/to/project --name WorkBuddy
```

What it expects (fixed columns; a missing column only empties that field):

```sql
sessions(id, cwd, title, custom_title, status, created_at, updated_at, deleted_at)
```

* `deleted_at` — `NULL` **or a negative sentinel** means live; only a real
  timestamp (`>= 0`) means deleted (`WHERE deleted_at IS NULL OR deleted_at < 0`).
* `created_at` / `updated_at` — epoch **milliseconds**; emitted as ISO-8601 UTC.
* title — `coalesce(nullif(custom_title, ''), title)`.
* `cwd` — an empty string falls back to the bridge's workspace, otherwise the
  default `scope=workspace` filter would drop the row.
* `status` — the agent's own vocabulary never reaches the wire: `error` maps to
  Nini's `error`, everything else is `idle`.

Promises:

1. **Read-only.** The URI is `file:…?mode=ro` and the SQL is a module constant —
   the bridge only ever `SELECT`s, and no request string is spliced into it.
2. **Never a 500.** The file is probed once at startup (exists + `sessions`
   readable). A bad probe leaves `sessions.remote` at `-32601` with one warning;
   a file deleted or locked later yields an **empty page** and one warning.

Rows from sqlite are merged with real `session/list` rows (ACP wins on a shared
id, sqlite only fills blanks) and then go through the existing ordering, cursor
and `limit` code — so paging never repeats or drops a row. Resuming needs no new
code: `sessions.adopt` already replays `session/load`, and any id in the list can
be adopted.

Note: `sessions.remote` still requires `loadSession` (list ∧ load); the sqlite
index supplies *which* ids exist, never the ability to replay them.

=======
## Where sessions and transcripts live

- **The agent is the only source of truth for sessions.** `sessions.list` is the
  agent's own `session/list` (plus sessions this bridge process just created), so
  an agent session shows up without an "import" step. A local row the agent no
  longer reports is filtered out.
- **Transcripts live in memory only.** The bridge keeps the last 200 sessions
  (LRU), 2000 messages and 4000 parts per session in a process-local cache and
  answers `messages.list` / `snapshot` from it. Nothing is written to disk, and
  no `transcripts.db` is created or read.
- `--state-dir` still holds `seq.json` and `sessions.json`. The latter is **UI
  metadata only**: pins (`pinned_at`), a user title override, and the last model
  the agent reported. A pin or a rename therefore survives a restart, while the
  transcript does not.
- **Restart cost:** the first open of a session after a bridge restart replays
  ACP `session/load` again (a few hundred ms for a short chat, ~1s for thousands
  of messages). After that, reads hit the cache.
- An existing `transcripts.db` from an older version is left in place, untouched
  and unused: the bridge neither migrates nor deletes it.
>>>>>>> feat/agent-no-local-store
