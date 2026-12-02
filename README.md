# Nini

[github.com/xusai2014/Nini](https://github.com/xusai2014/Nini)

Nini is a remote control plane for coding agents. A daemon owns all state; a CLI,
a web console and a mobile app are thin clients over one protocol.

> Status: **M1 skeleton**. Only health endpoints, packaging and tooling exist today.
> Session/event/tool logic lands in later milestones (see `docs/adr/0001-architecture.md`).

## Architecture

```
                 ┌──────────────────────────────┐
                 │        nini-service          │
                 │  FastAPI daemon (:4096)      │
                 │  sessions · events · tools   │
                 │  PTY · files · permissions   │
                 └───────┬──────────────┬───────┘
                         │              │
              REST + WS  │              │  REST + WS
                         │              │
        ┌────────────────┴───┐   ┌──────┴───────────────┐
        │     nini-cli       │   │   nini-relay (:4097) │
        │  serve/status/...  │   │  stateless NAT relay │
        └────────────────────┘   └──────┬───────────────┘
                                        │
                          ┌─────────────┴─────────────┐
                          │                           │
                   ┌──────┴──────┐             ┌──────┴──────┐
                   │   apps/web  │             │ apps/mobile │
                   │ React + Vite│             │ Expo RN     │
                   └─────────────┘             └─────────────┘
```

Shared packages:

| Package         | Language | Purpose                                               |
| --------------- | -------- | ----------------------------------------------------- |
| `nini-protocol` | Python   | pydantic models + `PROTOCOL_VERSION`, source of truth |
| `nini-core`     | Python   | session engine, event bus, tools, permissions         |
| `nini-client`   | Python   | Python SDK used by CLI and relay                      |
| `@nini/sdk-ts`  | TS       | TypeScript SDK used by web and mobile                 |

## Repository layout

```
apps/
  nini-service/   FastAPI daemon (single source of truth)
  nini-cli/       Typer CLI: nini serve/status/ls/run/attach/token/doctor
  nini-relay/     stateless public relay for NAT traversal
  web/            React + Vite console
  mobile/         Expo React Native app
packages/
  nini-protocol/  pydantic protocol models
  nini-core/      engine (skeleton)
  nini-client/    Python client SDK (skeleton)
  nini-sdk-ts/    TypeScript client SDK
docs/adr/         architecture decision records
scripts/dev.sh    runs service + web together
```

## Requirements

- Python 3.12 managed by [uv](https://docs.astral.sh/uv/) (`.python-version` pins 3.12)
- Node >= 24 and pnpm 10
- No global Python packages needed

## 5-minute setup

```bash
git clone https://github.com/xusai2014/Nini && cd Nini
uv sync                       # creates .venv, installs all Python workspace members
pnpm install                  # installs web/mobile/sdk dependencies

cp .env.example .env          # optional local overrides

make lint                     # ruff + eslint + prettier
make test                     # pytest + TS typecheck
make dev                      # service :4096 and web :5173
```

Then open http://127.0.0.1:5173 and click **Check service**. Ctrl-C stops both
processes.

Run the pieces individually:

```bash
uv run python -m nini_service --port 4096
uv run nini --version
uv run nini status
pnpm -C apps/web dev
pnpm -C apps/mobile start
```

## Commands

| Command      | What it does                                                 |
| ------------ | ------------------------------------------------------------ |
| `make dev`   | service (:4096) + web (:5173), one Ctrl-C stops both         |
| `make lint`  | `ruff check`, `ruff format --check`, `eslint`, `prettier -c` |
| `make test`  | `pytest` + workspace TS typecheck                            |
| `make build` | Vite/SDK builds + Python wheels in `dist/`                   |
| `make clean` | remove venv, node_modules, caches and build output           |

## Protocol

`packages/nini-protocol` is the single source of truth. `PROTOCOL_VERSION = 1`
is mirrored in `packages/nini-sdk-ts`; later the Python models export JSON Schema
and the TS SDK generates types from it.

Every event carries a per-session monotonic `seq`, so any client can reconnect and
replay from the last seen sequence. The relay never stores state.

## License

TBD.
