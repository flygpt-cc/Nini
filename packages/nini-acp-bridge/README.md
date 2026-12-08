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
