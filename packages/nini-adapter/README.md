# nini-adapter

Runtime Adapter SDK: expose *your* personal agent to Nini over JSON-RPC 2.0, so it
shows up as a runtime the daemon can drive (contract §25).

```bash
pip install nini-adapter           # protocol + websockets only
pip install "nini-adapter[core]"   # pull in nini-core for the host side helpers
```

Implement the handler methods (session, prompt, tool calls, approvals) and the SDK
takes care of framing, capability negotiation and reconnects. The adapter never
owns session state — the daemon does, which is what lets approval policy live in
one place.

Docs: <https://github.com/xusai2014/Nini> · License: MIT
