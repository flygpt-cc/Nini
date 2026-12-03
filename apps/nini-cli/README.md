# nini-cli

The `nini` command line interface and TUI for Nini: start and inspect the local
daemon, stream a session, answer approvals, and take over from a terminal.

```bash
pip install nini-cli
nini --help
nini serve --detach --workspace ~/code/your-project
nini status
```

Commonly installed through the meta package instead, which brings the daemon too:

```bash
pipx install nini
```

Parts: `typer` + `rich` for the commands, `textual` for the TUI, `httpx` and
`websockets` to talk to the daemon over REST + WS. The CLI speaks the same frozen
protocol (v1) as every other client; nothing about the session lives in the CLI.

Docs: <https://github.com/xusai2014/Nini> · License: MIT
