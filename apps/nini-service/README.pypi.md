# nini-service

The Nini daemon: the single source of truth for sessions, messages, events, files
and PTYs. It exposes the frozen v1 contract over REST + WebSocket and is normally
started for you by `nini serve`.

```bash
pip install nini-service
nini-service --port 4096          # loopback only; prints the token URL
```

- First start writes `~/.nini/token` (32 random bytes, mode 0600); rotate it by
  rewriting the file — the daemon re-reads it without a restart.
  `/health` is the only unauthenticated route.
- `--workspace` scopes the file API and PTYs; `--home` moves the state dir.
- State is sqlite; events replay from any `seq`, so clients reconnect cheaply.

Most users install the meta package instead: `pipx install nini` (CLI + daemon).

Docs: <https://github.com/flygpt-cc/Nini> · License: MIT
