# nini-core

The Nini session engine: the event bus, the tool registry, approvals and the
sqlite persistence layer that the daemon is built on.

```bash
pip install nini-core
```

- Sessions are append-only event logs; every state a client sees is derived.
- Tools and permissions live here, so policy is enforced once, server-side.
- Used by `nini-service`; import it directly only if you are embedding the engine.

Part of Nini — remote control for the coding agent you already run.

Docs: <https://github.com/xusai2014/Nini> · License: MIT
