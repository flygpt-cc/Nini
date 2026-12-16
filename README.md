<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/png/lockup-dark-1200.png">
    <img src="./docs/brand/png/lockup-light-1200.png" alt="Nini — remote control for coding agents" width="560">
  </picture>
</p>

<p align="center">
  <a href="https://demo.flygpt.cc"><img alt="Live demo" src="https://img.shields.io/badge/live_demo-demo.flygpt.cc-5B5BF5?style=flat-square"></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-yellow?style=flat-square"></a>
  <a href="./docs/protocol/contract-v1.md"><img alt="Protocol v1" src="https://img.shields.io/badge/protocol-v1-5B5BF5?style=flat-square"></a>
  <a href="./docs/ARCHITECTURE.md"><img alt="Clients" src="https://img.shields.io/badge/clients-5-2F2F2F?style=flat-square"></a>
  <a href="./README.md"><img alt="Tests" src="https://img.shields.io/badge/tests-1359%20passing-2F2F2F?style=flat-square"></a>
  <a href="./README.zh-CN.md">中文</a>
</p>

<p align="center"><strong>Your agent stays on your machine. The session goes with you.</strong></p>

<p align="center">
  <img src="./docs/assets/readme/hero-web.png" alt="Nini web console: session sidebar, streaming markdown answer, tool card and permission toast" width="920">
</p>
<p align="center"><sub>The web console on a running session — sidebar, streaming answer, tool call and an approval waiting in the corner.</sub></p>

Nini is the remote control plane for the coding agent you already run. One local daemon
owns the session — events, tool calls, approvals, files, PTYs and sqlite. CLI, web,
iOS/Android and macOS/Windows shells are thin clients over the same protocol. Clients
reconnect from the exact `seq`; an approval can be delegated for one call, one turn or one
session; a machine behind NAT is reached through a relay that only sees ciphertext.

Nini is not a fork of opencode: it imports opencode sessions and local configuration (MCP
servers and a default-model suggestion), and leaves the agent itself in place.

```bash
curl -fsSL https://raw.githubusercontent.com/flygpt-cc/Nini/main/scripts/install-cli.sh | bash -s -- --from-git
```

Then start the daemon in your project and take over from any client:

```bash
nini serve --detach --workspace ~/code/your-project
nini status
nini pair          # only after the daemon is connected to a relay
```

Nini is MIT licensed. It does not ship a model and does not host your code.

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#five-ends-one-protocol">Clients</a> ·
  <a href="#what-it-does">Features</a> ·
  <a href="#security-model">Security</a> ·
  <a href="#status-limits-and-roadmap">Limits</a> ·
  <a href="#repository">Repository</a>
</p>

---

## Why this is not just another agent

**It is not only another agent.** Nini includes a small built-in runtime — an agent loop,
tools and permissions — so the stack can run on its own. But the product is the control
plane: it can host a PTY running opencode, it imports opencode history, and it does not ask
you to adopt a new agent ecosystem. The agent can be opencode, a script you wrote, or the
built-in runtime.

**It does not ask you for every step.** Tool calls are not a binary “allow everything /
allow nothing”. An approval can last for one call, for the rest of the turn, or for the
whole session. The daemon enforces the scope and records the decision as `by=policy`
instead of interrupting you again.

**It does not ask you to move.** Your files, shell, model keys and history stay where they
are. `nini import opencode` brings over existing sessions and local configuration without
creating duplicates; providers can come from opencode or cc-switch; keys are yours.

What it is not: a cloud IDE, an expert marketplace, a team account system, or a model
gateway. See [Status, limits and roadmap](#status-limits-and-roadmap) for the honest edges.

## Install

One package, `nini`, contains the CLI and the local daemon (`nini serve`). The only language
prerequisite is [uv](https://astral.sh/uv); the script prepares Python 3.12 itself and also
needs `git` and `curl` for the `--from-git` path.

```bash
# Install from the repository (recommended while there is no package registry release)
curl -fsSL https://raw.githubusercontent.com/flygpt-cc/Nini/main/scripts/install-cli.sh | bash -s -- --from-git

# Or from a clone
git clone https://github.com/flygpt-cc/Nini.git && cd Nini
./scripts/install-cli.sh
```

The script builds the wheels, installs them into an isolated venv at `~/.nini/cli`, and
symlinks `nini` into `~/.local/bin`. Upgrade by re-running it.

### Install channels are mutually exclusive

`~/.local/bin/nini` can be owned by only one installer. This script links it to
`~/.nini/cli/bin/nini`; `uv tool install nini` / `pipx install nini` create their own
shim. Mixing them fails in two different ways:

```text
# uv tool install nini — refuses, exit 2, symlink untouched:
error: Executable already exists: nini (use `--force` to overwrite)

# pipx install nini — exits 0, warns, and leaves the existing link in place:
⚠️  File exists at ~/.local/bin/nini and points to ~/.nini/cli/bin/nini. pipx leaves it
    in place instead of linking it to ~/.local/pipx/venvs/nini/bin/nini.
```

With `pipx install nini` the package is installed into pipx's own venv, but `nini` on
your PATH still runs the previous channel (`pipx list` reports
`nini (symlink missing or pointing to unexpected location)`). The installers only look
at the executable in `~/.local/bin`; they do not delete what another channel put there.

- **Upgrading an `install-cli.sh` install**: re-run the same script. There is no
  `uv tool upgrade nini` for this channel — do not run `uv tool install nini` on that
  machine.
- **Switching to the uv / PyPI channel**: `uv tool install --force nini`, or remove the
  symlink first (`rm ~/.local/bin/nini && uv tool install nini`). To switch back, run
  `uv tool uninstall nini` (it removes `~/.local/bin/nini`) and re-run `install-cli.sh`.
- **Switching to pipx**: `pipx install --force nini` (it replaces `~/.local/bin/nini`
  with pipx's link), or remove the symlink then `pipx reinstall nini`. Plain
  `pipx install nini` is not enough when another channel already owns the symlink.
  To switch back, run `pipx uninstall nini` (it removes only the link pipx owns) and
  re-run `install-cli.sh`.
- The script itself also refuses to overwrite a `nini` it does not own (for example a
  `uv tool` or `pipx` shim) and exits 1 with the same choice; remove that channel first
  or pass `--prefix <other-dir>`.

> A self-hosted relay is a separate component (`nini-relay`); ordinary users do not need
> it. PyPI, Homebrew and standalone binaries are not published yet.

## Five minutes

```bash
# 1. Start the daemon against the project you want the agent to work in.
nini serve --detach --workspace ~/code/your-project

# 2. Check health, protocol version, token and workspace.
nini status
nini doctor

# 3. Run a first turn. Without a provider this uses the built-in echo runtime;
#    configure a real model with NINI_BASE_URL / NINI_API_KEY / NINI_MODEL,
#    or import your existing providers.
nini run "read the README and summarize this project"

# 4. Open the full-screen TUI (same daemon, same session).
nini

# 5. Optional: connect another device through a relay. The daemon dials the
#    official relay (relay.flygpt.cc) by default, so `nini pair` just works.
#    Self-host with NINI_RELAY_URL=wss://your-relay; turn it off with
#    NINI_RELAY_URL=off (see docs/OPERATIONS.md).
nini pair
#    pairing code: 7K3QF-M9XZ2   (valid for 300 s by default)
```

For the web console from source:

```bash
git clone https://github.com/flygpt-cc/Nini.git && cd nini
uv sync && pnpm install
make dev            # nini-service :4096 + web :5173
cat ~/.nini/token   # paste this into the connect page
```

If `:4096` is already taken by the daemon from the quickstart, start only the frontend with
`pnpm -C apps/web dev` and connect it to the running daemon.

The connect page supports direct (`http://127.0.0.1:4096` + token) and relay (relay URL +
pairing code). `?mock=1` runs the UI against an in-memory service for design work only.

<p align="center">
  <img src="./docs/assets/readme/web-connect.png" alt="Nini connect page with direct and relay tabs, server URL and token fields" width="420">
</p>
<p align="center"><sub>Two ways in: a local URL and token, or a relay URL and a 10-character pairing code.</sub></p>

## Five ends, one protocol

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/architecture-dark.svg">
    <img src="./docs/assets/readme/architecture-light.svg" alt="Architecture: four clients reach one local nini-service over direct REST and WebSocket, or through an optional end-to-end encrypted relay; the daemon owns sqlite, workspace files, providers and MCP" width="920">
  </picture>
</p>
<p align="center"><sub>Thin clients, one state owner. The relay is optional and never holds plaintext.</sub></p>

| End | What it is | Transport | Status |
| --- | --- | --- | --- |
| **CLI / TUI** | Typer CLI plus a full-screen Textual TUI; `nini` with no subcommand opens the TUI | Direct REST + WS, or relay | Available |
| **Web** | React + Vite console: sessions, streaming, approvals, files/diff, terminal | Direct REST + WS, or relay (REST becomes WS RPC) | Available from source |
| **iOS** | Expo React Native client | Direct, or relay | Dev build; no App Store package yet |
| **Android** | Same Expo codebase | Direct, or relay | Dev build; no Play package yet |
| **macOS** | Tauri 2 shell embedding the web console; tray, notifications, shortcuts, deep links | Reuses the web transport | Debug build; unsigned and not notarized |
| **Windows** | Same Tauri 2 shell; NSIS/MSI installers, tray and autostart | Reuses the web transport | Preview; unsigned, no code-signing certificate |

The relay is not an end. It is a stateless forwarder: the daemon dials out to it, clients
join with a pairing code, and it routes opaque frames by `code_hash`.

### One session, five surfaces

<table>
  <tr>
    <td colspan="2">
      <a href="./docs/assets/readme/tui-dark.png"><img src="./docs/assets/readme/tui-dark.png" alt="Nini TUI in the archive dark theme, with session sidebar, streaming markdown and tool cards" width="900"></a>
    </td>
  </tr>
  <tr>
    <td colspan="2"><sub><b>CLI / TUI</b> — full-screen terminal, no browser needed. Same daemon, same session, same approvals.</sub></td>
  </tr>
  <tr>
    <td width="34%" valign="top">
      <a href="./docs/assets/readme/mobile-chat.png"><img src="./docs/assets/readme/mobile-chat.png" alt="Nini on iPhone rendering markdown: headings, lists, inline code, code block and a link" width="300"></a>
    </td>
    <td width="66%" valign="top">
      <a href="./docs/assets/readme/ipad.png"><img src="./docs/assets/readme/ipad.png" alt="Nini on iPad in landscape with a two-column session list and conversation layout" width="560"></a>
    </td>
  </tr>
  <tr>
    <td><sub><b>iOS / Android</b> — streaming markdown, approvals, files, and a real PTY.</sub></td>
    <td><sub><b>iPad</b> — two-column layout, keyboard shortcuts, no stretched phone UI.</sub></td>
  </tr>
  <tr>
    <td colspan="2">
      <a href="./docs/assets/readme/desktop.png"><img src="./docs/assets/readme/desktop.png" alt="Nini desktop app on macOS with the embedded web console and native window chrome" width="900"></a>
    </td>
  </tr>
  <tr>
    <td colspan="2"><sub><b>macOS / Windows</b> — a Tauri shell around the same console: tray, native notifications, deep links, autostart.</sub></td>
  </tr>
</table>

## What it does

### Keep every byte of state on your machine

`nini-service` is the only source of truth: sessions, messages, parts, events, tool calls,
permission decisions, file tree/content/diff, PTYs, providers and MCP processes. It stores
them in local sqlite and a workspace directory. Kill any client and restart it: nothing
business-critical is lost, because the client owned none of it.

### Reconnect from the exact sequence number

Every event carries a globally monotonic `seq` and is written before it is pushed. A cold
client asks for a session snapshot, then connects with `?since=<last_seq>`; the daemon
replays the gap and switches to live. If the gap exceeds the replay limit, the client gets
`resync.required` and rebuilds from a snapshot instead of silently skipping. Message history
loads as a tail first (`limit`) and pages backwards (`before`), so a 100k-message session
opens at the newest turn, not at the beginning.

### Approve once, for a turn, or for a session

`read` / `grep` / `glob` run without asking; `write` / `edit` / `bash` ask. The request is
broadcast to every connected client. The answer carries a scope:

- `once` — this call only;
- `turn` — this tool for the rest of the turn;
- `session` — this tool until the session ends or the daemon restarts;
- `turn` with `tool="*"` — every tool for the rest of the turn.

When a scope matches, the daemon allows the call and emits
`permission.resolved{by:"policy"}`. A timeout is `by:"system", reason:"timeout"`, never
disguised as a human approval. The default tool-round limit is 32 per turn and is
overridable with `NINI_MAX_ITERATIONS`.

<p align="center">
  <img src="./docs/assets/readme/web-approval.png" alt="Approval dialog in the web console: tool name, parameters, allow/deny and scope choices for this call or the rest of the turn" width="820">
</p>
<p align="center"><sub>One request, several scopes: this call, this tool for the turn, every tool for the turn, or the whole session.</sub></p>

### Reach a machine behind NAT without opening a port

The daemon makes an outbound WebSocket to a relay. A client joins with a 10-character
Crockford code (300 s by default), or with a 7-day `client_token` issued after the first
route. No inbound port, no dynamic DNS, no self-signed certificate.

The relay does not get plaintext. The daemon and the client negotiate a fresh
end-to-end key when they connect, and every frame is sealed before it leaves the
machine. The relay only forwards opaque ciphertext: it cannot read prompts, files
or tool output, does not persist frames, and does not store client IPs (IPs are
used only for rate limiting). A failed or tampered handshake is rejected; there is
no plaintext fallback. PTYs use the same channel.

### Review files and diffs, and open a real terminal

The file API exposes a tree, file content and the uncommitted diff. Saves use an
`expected_hash` optimistic lock: if the file changed elsewhere, the write returns 409
instead of overwriting. The web/desktop consoles render the tree, preview, editor and diff;
the mobile client browses read-only in V1.

PTYs are real shells. Direct mode uses `POST /api/pty` plus a PTY WebSocket; relay mode
uses `pty.open/input/resize/close` control frames on the same encrypted bridge. A single
connection can hold four PTYs, and each frame is capped at 32 KiB.

<p align="center">
  <img src="./docs/assets/readme/mobile-terminal.png" alt="A real shell inside the Nini mobile app: ls output, echo hi, Ctrl+C button and a command line above the keyboard" width="300">
</p>
<p align="center"><sub>The same PTY from a phone: real shell, real output, <code>Ctrl+C</code> one tap away.</sub></p>

### Keep workspaces and identities apart

A workspace profile is a directory under `~/.nini/workspaces/<name>` with its own token,
sqlite database and identity files (`IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`).
Each project can also carry `AGENTS.md` instruction files (global home, project root,
subdirectories up to the session cwd); see [`docs/AGENTS.md`](./docs/AGENTS.md).
The layered system prompt, model-family variants, tool contracts/hints and compaction
rules are described in [`docs/PROMPT.md`](./docs/PROMPT.md).
Open skills live in the project's `.nini/skills/<name>/SKILL.md` or
`<NINI_HOME>/skills/<name>/SKILL.md` (priority `project > nini > remote`, no opencode
import); `@skill:<name>` only guides the model to load the body through the `skill`
tool, and `nini skill list|validate|new` plus `nini agents init|validate` manage both
locally (see [`docs/CLI.md`](./docs/CLI.md)).
Switching a workspace means restarting the daemon against that `NINI_HOME`; the CLI and the
macOS shell read the same layout. This is file-system isolation, not an account system.

### Bring your own MCP servers and models

MCP connectors are managed by the daemon (`/api/mcp/**`, `~/.nini/mcp.json`, mode 0600),
with CLI and desktop management UIs. A connector speaks either stdio (`command`) or MCP
Streamable HTTP (`url` + optional `headers`); the two are mutually exclusive. OAuth, GET
streams and resumability are not implemented — auth headers come from the config.

Models are OpenAI-compatible. `~/.nini/providers.json` holds providers and a default model;
the resolution order is environment variables, then `providers.json`, then the built-in
echo runtime. The web and mobile pickers call `PUT /api/providers/default`, which persists
the choice and hot-swaps the runtime for **new** sessions. `nini model use` writes the same
file and asks you to restart the daemon. Keys are never required to be stored: an
`api_key_env` reference is the default.

<table>
  <tr>
    <td width="52%"><a href="./docs/assets/readme/web-provider.png"><img src="./docs/assets/readme/web-provider.png" alt="Add a provider in the web console: name, base URL, API key, model ids and a connection test" width="100%"></a></td>
    <td width="48%"><a href="./docs/assets/readme/web-model.png"><img src="./docs/assets/readme/web-model.png" alt="Model picker grouped by provider, showing context and output limits" width="100%"></a></td>
  </tr>
  <tr>
    <td><sub><b>Bring a provider</b> — name, base URL, key and model ids; test before saving.</sub></td>
    <td><sub><b>Switch a model</b> — grouped by provider, with context and output limits; new sessions pick it up.</sub></td>
  </tr>
</table>

### Import opencode instead of migrating by hand

`nini import opencode` reads `~/.local/share/opencode/opencode.db` read-only and maps
sessions, messages and parts into Nini. It is idempotent: a second run creates zero new
sessions and zero new messages, and a cursor keeps incremental imports incremental.
Configuration import covers local MCP servers and a default-model suggestion; auth tokens
and keys are not imported. `nini provider import opencode|ccswitch` imports providers
without storing plaintext keys unless you explicitly pass `--store-key`.

A local run imported 685 sessions and 108,994 messages (100,797 mapped after skipping
non-conversation records) in 14.9 s; re-importing added 0 rows. See
[`docs/IMPORT_OPENCODE.md`](./docs/IMPORT_OPENCODE.md).

### Compose with commands and context

The composer is a command line, not a form. `/` lists commands inline (`/new`, `/model`,
`/sessions`, `/clear`, `/stop`, `/import`…), `@` lists files, and `!cmd` runs a one-shot
command in the session's PTY. The list sits above the input, is never modal, and closes on
`Esc`; `Enter` sends, `Shift+Enter` adds a line. In the TUI, `@` also lists **Skills**, and
`@skill:<name>` injects a short guide to call the `skill` tool (the body is loaded on
demand, never injected eagerly); `#note` appends to the workspace `MEMORY.md`.

<p align="center">
  <img src="./docs/assets/readme/web-at.png" alt="Web composer with an inline @ file list showing directories, files and keyboard hints" width="860">
</p>
<p align="center"><sub><code>@</code> opens an inline file list above the composer. No modal, no lost draft.</sub></p>

### Work in a TUI that speaks opencode's keys

`nini` with no subcommand opens a full-screen TUI: sessions sidebar, streaming markdown,
tool cards, command palette, model and agent lists. The action IDs and default keymap are
aligned with opencode (MIT), and every binding can be overridden in `~/.nini/config.toml`.
The TUI is implemented in this repository, not copied from opencode.

It is lazy by design: startup fetches the session list and nothing else, opening a session
fetches its newest 50 messages, and scrolling up pages backwards while keeping the reading
position. Three sessions are cached in memory and one session is capped at 500 loaded
messages. On a library of 703 sessions and 103k messages, cold start to a usable prompt is
**168 ms** with a 56 MB RSS.

<table>
  <tr>
    <td width="50%"><a href="./docs/assets/readme/tui-slash.png"><img src="./docs/assets/readme/tui-slash.png" alt="TUI dark theme with an inline slash command list" width="100%"></a></td>
    <td width="50%"><a href="./docs/assets/readme/tui-light.png"><img src="./docs/assets/readme/tui-light.png" alt="TUI paper light theme with streaming markdown and a tool card" width="100%"></a></td>
  </tr>
  <tr>
    <td><sub><b>Dark</b> — <code>/</code> completes commands inline.</sub></td>
    <td><sub><b>Paper</b> — the same session in the light palette; <code>NINI_THEME</code> or config.</sub></td>
  </tr>
</table>

The TUI diff viewer and the persistent terminal panel are still stubs; `!cmd` runs a
one-shot PTY, and the web/desktop console has the full diff and terminal panels.

### Let the agent drive macOS, opt-in

`nini-computer-use` is a stdio MCP server with 9 tools: screenshot, list windows, mouse
move, click, double click, drag, type text, key and scroll. It is macOS-only, requires
Accessibility and Screen Recording permissions, refuses protected apps, and writes one
audit line per call to `~/.nini/computer-use/audit.jsonl` (0600). It is not enabled by
default, and the desktop screen-preview window is still planned.

### Get told when a decision is waiting

The macOS shell listens on `/ws` and shows native notifications for
`permission.requested` and for `message.completed` when the window is not in front. The web
console has in-page toasts only. The mobile app has no push channel in V1: it drops the
event stream in the background to save power and resumes from the cursor when you return;
a local notification is possible only if you add `expo-notifications` and wire the adapter.

## Security model

**Enforced:**

- A single long-lived token at `~/.nini/token` (0600), sent as `Authorization: Bearer` or
  `?token=`; `nini token` rotates it.
- The daemon binds `127.0.0.1` by default. Binding `0.0.0.0` prints a warning and a URL
  containing the token; anyone who can reach the port and has the token can read the
  workspace and run commands.
- File APIs and tool paths are resolved and confined to the workspace; escapes return 403.
  Writes use `expected_hash`; conflicts return 409.
- Relay traffic is end-to-end encrypted between the daemon and the client. A failed or
  tampered handshake is rejected; there is no plaintext fallback. The construction and its
  threat model live in [`docs/adr/0002-relay-security.md`](./docs/adr/0002-relay-security.md).
- Pairing codes are generated by the daemon; the relay stores only a one-way fingerprint,
  never the code itself. The relay has no database, no payload store and no IP store.

**Not protected — read this before trusting the word “encrypted”:**

- E2E protects against the relay reading traffic. **Anyone holding the pairing code or a
  `client_token` is a legitimate client and can decrypt.** Treat a code like a password.
- The threat model documents the remaining limits (session-key lifetime, replay handling
  and availability). E2E protects confidentiality, not availability.
- The relay can drop, delay or close connections.
- E2E does not protect a compromised endpoint (a malicious process in your user session, a
  compromised phone, or a tampered build).
- The workspace boundary is **not** an OS sandbox. The `bash` tool runs commands with your
  user's permissions; approval scopes decide whether it runs, not what it can reach.

Full threat model: [`docs/adr/0002-relay-security.md`](./docs/adr/0002-relay-security.md).

## Relationship to opencode

Nini is not a fork of opencode and does not embed it. It is a control plane that can sit in
front of the agent you already use:

- `nini import opencode` imports sessions/messages and local MCP configuration;
- `nini provider import opencode` and `nini provider import ccswitch` import providers;
- the TUI's action IDs and default keys are aligned with opencode's keymap (MIT), with an
  independent implementation;
- you can run opencode itself inside a Nini PTY if you want its terminal UI, while Nini
  keeps the session state and approvals.

Nini does not copy opencode's hosted free-model offering, and does not claim to be a better
agent. If you only work at one terminal and never leave it, opencode alone is enough. Nini
is for the case where the agent must keep running while you are somewhere else.

## Status, limits and roadmap

Version `0.1.0`, first public snapshot. The numbers below were produced on 2026-12-03 unless
noted; every command is in the repository.

| Evidence | Result | Source |
| --- | --- | --- |
| Python tests | **1359 passed**, 142.05 s | `uv run pytest -q` (2026-12-03) |
| Three-end relay E2E | **8/8 steps**, 4.8 s; reconnect 0 missing / 0 duplicate | `scripts/e2e_three_ends.py` (2026-12-03) |
| Relay E2E crypto | **13/13 checks**; 22 relay-side payloads, 0 leak; handshake 7.2 ms; seal 0.002 ms / open 0.001 ms | `scripts/e2e_e2e_crypto.py` (2026-12-03) |
| PTY over relay | **11 checks**; 5th PTY rejected, socket stays usable | `scripts/e2e_pty_relay.py` (2026-12-03) |
| Idempotent writes | 5 concurrent prompts → 1 message; 20 reconnects, 231 frames, `seq` 1..231 | `scripts/e2e_dedupe.py` (2026-12-03) |
| opencode import | 685 sessions / 108,994 messages / 100,797 mapped in 14.9 s; re-import 0 new | `scripts/e2e_import_opencode.py` (2026-12-03) |
| Web real-chain E2E | **54/54 checks** (direct + relay, permission modal, files, PTY) | `node apps/web/scripts/e2e-real-service.mjs` (2026-12-03) |
| Web responsive E2E | **151/151 checks** at 390 / 430 / 768 / 1024 / 1440 | `node apps/web/scripts/e2e-responsive.mjs` (2026-12-03) |
| TUI cold start | **168 ms** to a usable prompt, 56 MB RSS, 2 requests / 0 snapshots (703 sessions, 103k messages) | `apps/nini-cli/scripts/tui_lazy_bench.py` (2026-12-03) |
| Mobile tests | **13 suites / 98 tests**, 0 failures; `tsc` and `expo export` clean | `pnpm -C apps/mobile test` (2026-12-03) |

**Known limits (not roadmap promises):**

| Area | Limit |
| --- | --- |
| Windows | Preview: the same Tauri shell with NSIS/MSI installers, tray and autostart; unsigned, so SmartScreen warns. No code-signing certificate yet. |
| Mobile | Expo project only; no App Store / Play package, no push channel. Local notifications require adding `expo-notifications`. |
| macOS app | Unsigned and not notarized; open with right-click → Open or clear the quarantine attribute. |
| Team use | No accounts, roles or per-user isolation. Anyone with the same token/code has the same access. |
| Relay | No PFS rekey, no crypto-layer replay rejection, can be DoS'd. Multi-instance registry works with Redis, but live connections are not routed across instances. |
| Web files | Files over 2 MiB are not rendered in the browser; use the CLI or desktop app. |
| TUI | Diff viewer and embedded terminal are stubs; queued prompts and session fork/share are not implemented. Rename is display-only. |
| CLI | No `nini stop`, no standalone file or PTY subcommand. |
| Protocol types | TypeScript types are hand-mirrored from the pydantic models; schema-driven codegen is planned. |

**Planned, not shipped:** schema-generated TS types; relay frame counters; cross-instance
relay routing; a relay bridge in the TypeScript SDK; mobile store builds and push. These are
listed so they are not mistaken for current features.

## Repository

```text
apps/
  nini-service/   FastAPI daemon: the only state owner
  nini-cli/       Typer CLI and the Textual TUI
  nini-relay/     stateless relay: pairing hashes, channels, heartbeats
  web/            React + Vite console
  mobile/         Expo React Native client (iOS + Android)
  desktop/        Tauri 2 macOS shell
  nini-computer-use/  stdio MCP server for macOS screen/input
packages/
  nini-protocol/  pydantic models + JSON Schema (single definition)
  nini-core/      agent runtime: event bus, sqlite store, providers, tools, permissions
  nini-client/    Python client SDK
  nini-sdk-ts/    TypeScript client SDK
docs/
  protocol/       frozen contract v1
  adr/            architecture and security decisions
  product/        feature descriptions
  brand/          positioning, copy, brand system
```

Read [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) for the state boundary,
[`docs/protocol/contract-v1.md`](./docs/protocol/contract-v1.md) for the wire contract, and
[`docs/FAQ.md`](./docs/FAQ.md) for the questions that come up first.

## License

MIT. See [`LICENSE`](./LICENSE). Copyright (c) 2026 Nini contributors.

Contributions: [`CONTRIBUTING.md`](./CONTRIBUTING.md). Security reports:
[`SECURITY.md`](./SECURITY.md).
