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
