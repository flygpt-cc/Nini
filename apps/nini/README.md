# nini

**Remote control for the coding agent you already run.** One local daemon owns the
session; the CLI, web console and mobile apps are thin clients over the same protocol.

`nini` is the one-package install: it pulls in the CLI (`nini-cli`) and the daemon
(`nini-service`), so a single command is all you need.

```bash
pipx install nini            # or: uv tool install nini
nini --version
nini serve --detach --workspace ~/code/your-project
nini status
```

- Clients reconnect from the exact `seq`, so nothing is lost on a dropped link.
- An approval can be delegated for one call, one turn or one session.
- Machines behind NAT are reachable through a relay that only sees ciphertext.
- MIT licensed. No model is bundled and no code is hosted.

Docs: <https://github.com/xusai2014/Nini> · Downloads: <https://nini.flygpt.cc>
