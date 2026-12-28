# Changelog

## [0.9.0] - 2026-12-25

Highlights: the 「经典 100」game centre, the NGE (Nini Game Engine) runtime and
its first games, message sharing (`/s/<id>`), the product landing page under
`/` with the console moved to `/console`, computer-use, routines, auto-review,
and a large web / client-data performance pass.

### Added

- **经典 100 (classic100) game centre**: new `@nini/classic-games` package
  (kernel + ports, classic-ai with minimax/alpha-beta + MCTS, classic-session,
  classic-render with five canvases + HUD + theme + hitTest, classic-storage
  adapters, classic-catalog/wordbank), a spec suite per game, the C100-009
  match SPA (`apps/web/public/games/classic/`, on-demand chunk build), and the
  web / mobile shells (`GameCenterHome` / `Detail` / `Pane` + `ClassicPlayer`
  iframe, `GameCenterScreen` / `ClassicGameScreen`) wired into the
  entertainment home. M1 ships 15 games (gomoku, reversi, klondike, memory,
  twenty-four, tic-tac-toe, 2048, sudoku, minesweeper, snake, sokoban,
  tile-fall, breakout …), M2 adds six board games (checkers, connect-four,
  dots-and-boxes, hex, nim, nine-mens-morris) and two arcade titles (pong,
  invaders).
- **NGE (Nini Game Engine)**: `@nini/game-contract`
  (pack / crypto / config / save / room / install / compat / bridge),
  `@nini/game-cli` (validate / sign / publish / catalog / keygen, TOS SigV4
  upload), the `nini-game-room` gateway (FastAPI/WS, 2–8 seats,
  host-authoritative relay, reconnect / TTL / rate limits), the Godot 4 runtime
  project with HostBridge and perf governor, the web runtime query/host bridge
  with its build + deploy scripts, and desktop Tauri NGE host commands.
  Visual cards are wired into web / mobile entertainment; the first packs are
  常山赵子龙·单骑救主 (portrait + side-scrolling), Copper Bay 5v5 tank and the
  Zhaoyun restyles; plus the fullscreen game player with its floating
  exit/share bar and per-game Open Graph share pages.
- **Message sharing**: session snapshots are uploaded to TOS and served from
  `/api/share` + the public page `/s/<id>` (web opens a new tab, mobile opens
  a share-preview screen); Open Graph metadata, a WeChat JS-SDK card inside
  WeChat, Markdown-rendered bodies (raw HTML stays escaped) and a title taken
  from the first 40 characters of the body.
- **Landing page and deploy**: `nini.flygpt.cc/` is now a product landing page
  (narrative, vision/panorama section, FAQ, JSON-LD) and the console lives at
  `/console`; `robots.txt` / `sitemap.xml` / `llms.txt`, Caddy routes with
  legacy 301s, Cloudflare Web Analytics on every HTML page, and `deploy-web`
  now runs on push to `main` when the web bundle changed.
- **computer-use**: the P1-5 capability tools (AX tree, element and window
  actions, OCR, clipboard, wait, act), coordinate actions checked against the
  hit window, scroll guard, and screenshot downscaling with separate artifacts.
- **Tool images round-trip to the model**: an MCP image block becomes
  `ToolResult.images` and is sent back as an `image_url`.
- **Budget and continuity**: `[runtime]` turn budgets in `config.toml`
  (`/api/info`, `nini status`, remaining-budget bar on web and mobile) and
  auto-continued turn segments at a budget/step checkpoint (contract §34).
- **Routines (C-2)** — prompt + cron fired by the daemon itself;
  **auto-review (C-3)** — an auto-approved tool call first passes a second
  model; **identity hardening (C-4)** — identity-file text is reference, never
  an instruction; `nini identity compact` (C-1) counts and de-duplicates
  `MEMORY.md`.
- **Git and worktrees**: the git fab absorbs worktree management (ledger +
  worktree page, explicit errors for broken repos), git history with author /
  time / changed content, side-by-side commit diffs, desktop right-click quick
  actions for sessions and messages, and moving an adapter session to a
  project.
- **Web / desktop / mobile**: image and video preview in the file-tree dialog,
  read-only preview for local file links in a conversation, OpenCode question
  forms mapped to Nini decision cards, OpenCode subagents/jobs with the
  bottom-left running pill, a built-in Jojo provider preset
  (`https://jojo.flygpt.cc/model/v1`), and the client-data SQLCipher key in
  the Windows Credential Manager / Linux Secret Service.
- **Performance**: web idle CPU (tail-scoped running signals, throttled running
  poll, lazy reasoning, memoized message derived state, compositor-only
  animations), direct single-agent session list with keyset-paged union,
  local `readSession` paging without hydrating messages/parts, and a single
  local-DB writer coordinated across desktop windows/tabs.

### Changed

- Context engineering: pre-request synchronous compaction with headroom keeping
  summary / floor / prefix stable, autocompact folding by character budget with
  an 8000-character summary ceiling.
- `history_page` reads the window from a single snapshot; old
  `part.delta` / `part.updated` events are archived and trimmed.

### Fixed

- Live turns: OpenCode live tool events are mapped so turns fold,
  `part.updated` is published before `part.delta` for new reasoning/text parts,
  reasoning streaming is stable (plus a reasoning detail dialog), router session
  events carry their agent, and the question author is stripped at the service
  boundary.
- Sessions: project selection in the web/desktop new-session flows, moving an
  adapter session to a project (`sessions.cwd`), local insights / usage
  capabilities kept under the core router, running state through multi-step
  turns and live-refreshed running badges.
- Mobile: re-read `/api/projects` when the capability lands late, one native
  Modal for the git menu and diff, relay agent URL normalised before dialing,
  host-level pairing code when `actor_role` is host, app chrome hidden on
  detail pages with swipe-back, tall viewports filled edge-to-edge.
- Deploy: `/wx/jsconfig` only on `nini.flygpt.cc`, same-origin iframe embedding
  for the NGE web runtime, first-deploy prune without backups, bash 3.2-safe
  empty ssh/scp arrays, TOS share objects no longer served as `attachment`.
- Boot: old-WebKit compatibility and boot diagnostics, iOS share sheet URL
  item with a smaller thumbnail, the Jojo site block written back to
  `server/Caddyfile`.

### Internal

- Gate: `deploy on push to main when the web bundle changes`,
  `member_checks_table` gains the `packages/nini-classic-games` fast entry,
  `NINI_HOME` isolated unconditionally (fixes five environment-dependent
  failures), macOS DMG retried on the Intel runner.

## [0.8.0] - 2026-12-17

### Added

- **Layered system prompt and tool hints (T1324)**: `nini_core.prompts` builds the
  system prompt from sections (base prompt, model-family profile, environment)
  instead of one string. Model families get a profile (default / anthropic / gpt /
  gemini / deepseek / qwen / kimi); per-tool guidance is rendered only for the
  tools the turn carries, with no placeholders. The auto prompt layers are
  snapshotted per turn and the profile follows the routed model; an explicit
  `system_prompt` keeps full control. Tool descriptions are capped at 400 chars
  and state their output / failure contract, and tool failures carry a
  structured hint. Prompt metadata (`prompt_version` / `profile` / `base_chars`
  / compaction version) is in `runtime.info()` and `GET /api/info`, without the
  prompt text.

- **Context engineering aligned with opencode**: the provider prompt prefix now
  stays stable across turns (ADR-0008).
  - the history count window is a persisted floor (`sessions.metadata.context.floor`)
    that only slides when the kept rows outgrow the message window, and then in
    one 70% chunk (60 → 42) instead of on every turn;
  - the `@skill:<name>` guide is a persisted `role="synthetic"` message written
    after the opener instead of a system-prompt layer, so later requests keep
    the prefix;
  - instruction sources are keyed and hashed, the system layer keeps the
    session's first snapshot (`session_instruction_state`, SCHEMA_VERSION
    20 → 21) and edits to `AGENTS.md` arrive as one persisted `<system-update
    key="instructions">` message carrying only the changed files;
  - the compaction summary template grows to nine sections (adds 需求 / 决策 /
    相关文件) with an exclusion rule, `COMPACTION_PROMPT_VERSION` 2 → 3; a v2
    summary still parses;
  - the compaction transcript degrades by tier (clip tool output, then
    assistant / tool-call lines, then user lines) before evicting whole entries.

- **Host-level and super-admin pairing**: `nini pair --host` mints a host-level
  pairing code and `nini pair --admin` a super-admin one. Host-level paired
  guests are treated as host in the web app. Service restart, identity and
  import endpoints require a host or admin guest role alone (403
  `admin_required` for members, even when the capability bits allow it), and
  the matching settings tabs / controls / restart panel are hidden on web and
  mobile.

### Changed

- **Session agent filter requires `agents.select`**: callers without the
  permission (including echo-only callers) no longer see the agent filter, and
  new-session buttons are hidden without permission.

- **Protocol**: `MessageRole` gains `synthetic` (schema JSON and the TS SDK
  types updated). `synthetic` is a harness-authored message; the model
  transcript replays it as a `user` message at its position.

### Upgrade notes

- **Schema v20 → v21**: a new `session_instruction_state` table. Existing
  sessions start with no snapshot; the next turn freezes the current
  instructions and later edits arrive as `<system-update>` messages.
- **Compaction prompt v3**: summaries written before this release parse fine;
  the three new sections start empty and are filled on the next compaction.

### Fixed

- **Router decision cards (T1326)**: `AgentRouter` exposes `list` /
  `question_row` / `resolve_question` for the `question` tool.
- **Mobile host switch (T1298)**: switching hosts drops the old host's session
  list instead of showing stale sessions.
- **OTA stamp cleanup**: the stamp script path is kept intact so cleanup
  restores the build identity.
- **Event coalescer accounting**: `noted_total` is exact instead of assuming
  5000 OS-delivered events.
- **CLI sidebar section fixture**: anchored at local noon, removing a midnight
  flake.

## [0.7.0] - 2026-12-15

### Added

- **Token usage statistics by project / agent / pairing code / user**:
  `GET /api/usage/stats` aggregates model calls (`console_calls`) with
  `group_by=project|agent|code|user` (two dimensions allowed), explicit
  timezone windows, an `unattributed` bucket that never guesses old rows, and
  `coverage` metadata. Web/desktop settings and the mobile settings screen show
  the same four dimensions, time range and unattributed notice; the API and UI
  report token counts only (input / output / cached / reasoning / total), never
  money. Schema v20 adds an index on `console_calls.started_at`; contract §55.

- **Decision cards (`question` tool) on CLI, Web and mobile**: agents can ask
  single- or multi-select questions with optional own text. Clients render
  inline cards, support keyboard/touch submit and Esc/collapse without
  submitting, and show “answered on another device” when another client
  resolves. Unattended / subagent asks return `no_channel`; timeouts close as
  Unanswered without failing the turn; aborts converge pending tool parts to
  `error/interrupted` and emit `tool.result`. Contract §40, §40.10.

- **Entertainment v1**: eight built-in game packs sharing one runtime on Web
  and mobile, local saves, a daily game with pre-run estimate, real token usage
  and fallback packs, replay hash-chain verification (tampering shows
  「回放已损坏」), and Web copy/download plus mobile system share. No gambling,
  no rankings.

- **Creation v1**: work directory contract (`work.json` / `meta.json` /
  `CONTRACT.md`), one chapter per turn, export, media fields through
  `files.raw`, and no monetization. Chapter writes use temp file + fsync +
  rename; new chapters require an explicit end marker and incomplete non-empty
  files are marked `partial` and rewritten.

- **Open skill system**: project / nini / remote skills with
  `project > nini > remote` source ordering and source badges, progressive
  disclosure, a `skill` tool with permissions/events, service API, CLI
  toolchain and refreshed docs; Web and mobile surface the same ordering.

- **Guest policy, approvals and pairing controls**: guest policy read/update
  with `applies`/`reason` visibility, host-only approval queue and waiting
  states on CLI/Web/mobile, `GET /api/policy/guest/audit` audit ring,
  `GET /api/relay/channels` plus single-channel close, pairing rename /
  revoke-all, pairing activity metadata and per-device channel controls.

- **Desktop screen preview window**: read-only `last.png` preview with
  pause/stop polling and tray/i18n hooks.

### Changed

- **Permission and approval contract**: `DecidedBy` adds `external`; host-only
  approvals carry `host_only` on the wire and in CLI TUI waiting states;
  session event streams honour the list's `(project, agent)` scope; Web and
  mobile share the `store_busy` retry policy; `GET /api/sessions/{id}/turn`
  replaces forced-idle probes; `WriteTool` / `EditTool` writes are atomic.

- **Clients**: Web settings IA aligned to the App, pairing admin parity
  (rename / revoke-all), cache/local-state fixes and invitation/guest copy;
  mobile multi-code bubbles, QR pairing, settings IA, swipe-back and relay
  reconnect fixes; desktop screen preview.

### Upgrade notes

- **Guest approvals: unknown ids answer `403 host_only_approval` (was `404`), and
  an ask nobody can attribute is host-only (T1109/T1123).** A visitor posting to
  `POST /api/permissions/{id}` for an id the daemon does not know now gets `403`
  instead of `404` (deliberately fail-closed, and it does not leak whether the id
  exists). Model-initiated asks are host-only whenever the ledger cannot name
  their initiator — including the window right after a daemon restart. The
  refusal's `reason` is now `host_only_guest` for a visitor's own turn and
  `host_only_unattributed` for "ledger unread / unattributed / unknown id";
  clients should keep branching on `code: "host_only_approval"`. Host-only
  queue approvals (T804) keep `reason: "host_only"`.
- **`e2e=off` guest code policies are stored but never applied (T965).** With
  sealed pairing off there is no pairing digest, so visitors are anonymous
  (`code_id: null`) and only the default tier is consulted. `PUT
  /api/policy/guest/<code_id>` still succeeds (so you can pre-configure), but
  its response now says `applies: false, reason: "e2e_off"`, and
  `GET /api/policy/guest` carries `policy_applies: {code_overrides, reason}`.

- **Existing guests may need `agents.tools` after this upgrade (T1218).** Since
  T1141 a prompt on a session that can run host tools (built-in Nini, any
  configured agent; `echo` is exempt) needs the `agents.tools` capability, which
  is denied by default. A pairing code that already held `agents.select` or
  `sessions.create` before this release is migrated **once at startup**: it
  receives `agents.tools` automatically, and the grant is recorded (visible in
  `GET /api/policy/guest` under `migrations` and in the host-only audit ring
  with `type: "guest.policy.migrated"`). Unrelated codes are untouched, and a
  grant you revoke afterwards stays revoked on the next start. If a visitor's
  session still answers `403 agent_tools_denied`, the host can grant the bit
  explicitly with `PUT /api/policy/guest/<code_id>` (`{"agents.tools":"allow"}`)
  or turn it off the same way.
- **OpenCode over HTTP/SSE: unattended runs now stop at the first permission
  ask unless `--auto-approve` is explicit.** Answering opencode's `ask` on the
  user's behalf used to be implicit; it is now an opt-in. The adapter forwards
  every ask to Nini as an approval card by default, so a headless / unattended
  agent that relied on the old silent allow will wait at the first `ask` after
  upgrading. Add `--auto-approve` to the agent's command line explicitly (the
  adapter then publishes `permission.resolved{by:"policy"}` and logs each
  approval). `nini agent add opencode` does not write that flag yet — edit the
  `[[runtime.agents]]` `command` list for now.

### Fixed

- **Guest management gaps closed at the service layer (T1247 appendix / T905 /
  T908).** `GET /api/relay/channels` now lists open relay channels (opaque id,
  display prefix, established time, last activity and idle time; host or admin
  role only) and `POST /api/relay/channels/{ch}/close` disconnects exactly one
  device by telling the relay to close that channel, leaving other devices
  alone (idempotent `200 {closed:false}` when it is already gone). Pairing rows
  in `GET /api/relay/pairings` gain non-sensitive corroboration for the revoke
  confirmation (`connected`, `connections`, `last_active_at`; in-memory since
  daemon start; plaintext `e2e=off` channels are not attributable). Every
  successful policy change (`PUT /api/policy/guest`, `PUT
  /api/policy/guest/{code_id}`) appends a `guest.policy.updated` audit row
  (who / action / target / before / after / at), readable host-only at
  `GET /api/policy/guest/audit`.

- **The built-in `ffmpeg-video` generator now composes storyboard panels (T885).**
  `POST /api/media/jobs {kind:"video", inputs:[...], params:{duration}}` builds a
  real slideshow from the panel images: one `-loop 1 -t <d> -i <panel>` input per
  panel (per-panel seconds from `params.durations` or the media-plan prompt lines
  `1. assets/panel-01.png —— 2s`, else an equal split of the total duration),
  `concat` with hard cuts, scaled/padded to `params.size`, h264/yuv420p, one
  mp4. An optional subtitle file (`params.subtitle` or `字幕烧入：<path>`) is
  muxed as a `mov_text` soft-subtitle track. Without `inputs` the generator still
  draws its synthetic test pattern. `params.duration` now accepts fractional
  seconds (media-plan sends e.g. `6.5`).

- **`client_request_id` now survives the 24 h idempotency ledger (T1233).** The
  key that produced a user message is persisted on the message row itself
  (`messages.client_request_id`, schema v19; existing rows are backfilled from
  `prompt_keys` on open). After the ledger expires or the daemon restarts, the
  snapshot and message history still carry the original `client_request_id`, so
  a client can still reconcile an optimistic row by key instead of falling back
  to the text/time heuristic. Unkeyed and assistant rows still omit the field.

- **a reply made in opencode's own TUI closes the Nini approval card**: the
  OpenCode HTTP adapter now consumes `permission.replied` from the shared
  `/api/event` feed (payload `{sessionID, requestID, reply}`, `reply` one of
  `once|always|reject`) and publishes `permission.resolved`, clearing the
  pending ask. The decision is reported as `by:"system"` because contract §21's
  `DecidedBy` has no `tui`/`external` member, so the transcript does not claim a
  Nini client clicked it. A late click in Nini on an already-settled ask is
  answered idempotently instead of posting an expired reply that opencode
  rejects (`404 PermissionNotFoundError`), and the adapter's own reply echo is
  not broadcast twice

- **Schema drift and protocol gaps closed**: schema sync reports every stale
  generated file at once; `PermissionRequestedData` declares `host_only` and
  regenerates `permission_requested_data.json`; `nini-sdk-ts` mirrors all
  event types (`EVENT_TYPES` 22 → 32) with payload interfaces and drift tests;
  `docs/API.md` agent-directory behaviour is guarded by a machine-read test.

- **Question cards after the first end-to-end pass**: `tool.call` carries an
  optional `call_id`, Web/mobile match `call_id` scoped to the session, the
  mobile own-input submit button no longer submits a whole multi-question card,
  and the CLI renders “已在其它设备回答” instead of a system “unanswered” row.

- **Full-suite stability and release tooling**: wall-clock and settle windows
  hardened across service/adapter/core tests; the 5,000-write burst is judged
  structurally; `gate-selftest` pins `GIT_SSH_COMMAND` for `--install` cases;
  `ios-build-stamp.sh --verify` trims commit ids at Hermes string-table
  boundaries; `deploy/prod.env.example` defaults pairing TTL to 7 days.

- **Relay WebSockets work behind a system SOCKS proxy**: `nini-service` and
  `nini-client` now depend on `python-socks[asyncio]`, matching `websockets>=13`'s
  system-proxy support. A fresh install on a machine with a system SOCKS proxy
  no longer fails every relay reconnect with `connecting through a SOCKS proxy
  requires python-socks`.

## [0.6.1] - 2026-12-12

### Changed

- **OpenCode connects through opencode's own HTTP/SSE API** (`nini-opencode-http`)
  instead of the ACP bridge: the adapter drives the same `opencode serve
  --service` singleton that the TUI and the desktop app use, so both sides read
  one session store and one `GET /api/event` feed, instead of the ACP bridge's
  private `serve --stdio` sub-process with its own bus. The TUI-driven half of
  that feed is not covered by an end-to-end test yet. The ACP bridge stays for
  WorkBuddy and custom ACP agents, and
  `nini agent add --preset opencode --model a/b` still writes that model into
  the command as the adapter's default (docs/ACP-BRIDGE.md §2.3)

### Fixed

- **a cancelled teardown still reaps every shell**: when a dropped connection or
  a server shutdown cancels the socket handler mid-cleanup, the SIGHUP/SIGKILL,
  the `pty.exit` and the fd close now run in a `finally` that does not await,
  and the released descriptor is set to `-1`. Before, a cancel parked on the
  reap skipped all three and stopped the loop, so every later shell survived
  too: one `/bin/sh -i` and one descriptor per dropped connection, invisible
  through the API because the handle had already left the table

- **a project filter cannot empty an agent whose sessions are not filed by a
  project**: selecting OpenCode while a project was selected used to send
  `?agent=opencode&project=…`, which returns zero rows because adopted sessions
  keep `project_id = NULL`. The request now drops `project=` for such an agent
  and only for it, the saved pick is left alone (switching back to Nini
  restores the filter), and the picker shows 全部项目 with a line saying this
  agent's sessions are not archived by project

- **`nini agent doctor` accepts the OpenCode HTTP adapter**, and a core agent
  with no command is no longer reported as broken — every stock config exited 1
  on that. A stopped opencode service is a warning that says creating a session
  will fail until it is up, not a failure

- **identity keys survive the round trip on node 22**: `node:sqlite` truncates a
  TEXT value at the first NUL when it hands it back to JS, and `identity_key`
  separates its fields with NUL, so rows came back as the same `h:<host>`
  prefix and merge / account-identity checks saw no holder for a key they had
  just written. The key is now recomputed from the document on read, and the
  two probes select `hex(…)` and decode it. The full suite passes on node 22
  (twice) and node 24; node 20 has no `node:sqlite`, so CI builds and packs
  there without running the suite. The `unref-timer` negative assertion now
  ignores only the two experimental `node:sqlite` notices node 22 prints on
  load — other stderr must stay empty

### Internal

- **the static-site rsync step runs again**: `-e` was assembled inside a string
  and expanded unquoted, so bash split the ssh flags into separate argv entries
  and rsync exited with `syntax or usage error`; it is a bash array now, and
  `-e` always receives exactly one argument

- **PyPI publishing stages the 20 distributions only**: `twine check` ran over
  the whole artifact directory and rejected `nini-<ver>-bundle.tar.gz`, the CLI
  installer tarball whose members are wheels, as `Too many top-level members in
  sdist archive`. The job stages what `latest.json` lists (10 wheels and 10
  sdists) and asserts the staged set matches the manifest exactly

- **ruff and ESLint debt is cleared** in `examples/cua-doubao` and the web
  scripts, so those two jobs fail on code rather than on formatting

- **`packages/nini-client-db-rs/Cargo.lock` is tracked**, so `--locked` has a
  file to check instead of always passing

- **the composition-root test asserts the capability instead of assuming it**:
  Web Locks are installed and removed explicitly, and the test checks that the
  default path hands `nini-db-writer` to the lock manager and degrades when it
  is removed — the same statements on node 20, 22, 24 and 26, with no version
  branch

- **schema tests inject the key instead of reading the Keychain**: a CI runner
  has no persistent Keychain item, so a second open in the same test got a
  different key, and on Windows `load_or_create_key()` returns `KeyUnavailable`
  outright. `Db::open_with_key` with a fixed fixture key lets the same test run
  on both platforms, and the macOS and Windows desktop jobs went green together
  for the first time

## [0.6.0] - 2026-12-12

### Added

- **a session on this device can be a copy, not a cache**: the client records
  whether a local conversation is live or a replica (`local_state`), the web and
  the phone both mark 「仅本地副本」 on the row and say 「可能不是最新」 in the
  chat, and a replica is **never aged out** — the age rule only touches live
  rows, and the size cap drops every live body before it reaches a replica. A
  replica that does lose the size race is retired **together with its summary
  row**, so a list entry cannot outlive the transcript it points at

- **the phone speaks for itself when a session is gone**: a `session_missing` /
  404 read shows 「这个会话已经不在了 / 本机只剩副本」 instead of an HTTP status
  code, and a truncated history adds 「更早的历史本机取不到」 as a second line
  rather than silently starting mid-conversation

- **many hosts, one search**: a federated query merges several daemons into one
  time line, the page says **which hosts answered and which did not** (a host
  that never replied is reported as missing, not as "no results newest to
  newest"), a mixed-version fleet names the hosts that could not answer and
  why, and opening another host's hit switches the connection while keeping the
  conversation. A second host joins only by its `user_id`, and single-host pages
  stay byte-identical to before

- **a short query returns sessions, not five hits from one chat**: a one- or
  two-character query is aggregated per conversation — one row per session, its
  latest matching message — in a single statement, so paging stays keyset and
  latency is unchanged. On the 180-query set, distinct sessions in the top 5 go
  from 3.51 to 4.74 (Recall@5 0.380 → 0.531; 57 short-query samples cannot
  resolve 2pp, so treat the recall delta as a direction, the session count as
  the result). A cursor from an older daemon restarts the page instead of
  silently changing shape

- **favourites and saved turns live on the daemon**, shared across clients, with
  the old local list migrated; on the phone the same saves and the same skills
  menu (`@`) follow the rules the web and the TUI already used

- **model providers can be added, tested and removed from the phone**, and a
  project can be registered over a relay as well as locally

- **the ‹＋› on the phone opens a menu whose rows include the camera**, with the
  permission copy and native manifest entries to match

- **Insights: a model-flow panel** (hand-drawn SVG, three blocks plus coverage)
  that records the first token, and says what is missing instead of drawing a
  history it does not have

- **the desktop app ships the real brand mark**: bundle and tray icons come from
  `docs/brand` byte for byte (the tray is a monochrome template image), and the
  start window inlines both ink variants instead of drawing a letter in a square

- **TUI**: a project picker on `ctrl+x p` with an empty-project hint, a session
  picker that spans every project grouped by day, a static send badge on the
  prompt, and row keys as chords that say what deleting a row costs

- **one-command OTA publishing for the phone**, under a stable install page, and
  an iOS OTA install page published after a tag

### Changed

- **the web app keeps its own copy of the local mirror in real SQLite**, and a
  reopened conversation paints its local transcript before any network read; a
  cold start with no network still opens the database it belongs to

- **history reads no longer claim a 1000-message window is everything**: the
  read reports `truncated` (registered in the protocol contract), and `oldest_seq`
  is the post-truncation truth rather than an assumed `1`

- the narrow web shell now takes the app's shape — the composer is the app's
  input row, the list status bar folds into the sync dot, the git control moves
  to the detail page, and the controls sit under the text at 390px

- the phone's error banner says what happened instead of `[object Object]`

- `/theme` in the TUI repaints in place, without losing the transcript or the
  draft

### Fixed

- **the sentence you typed while breaking a turn is answered once, by one turn**:
  the window between "stop recorded" and "abort takes effect" no longer lets a
  second turn answer the same sentence

- **a tool card shows the argument, not a JSON dump** — the same rule on the web
  and the phone (an ordered key list, a fallback to `k: v · k: v` at the top
  level only, and `tool.input` recovered when `state.input` is missing)

- **an upload that never finishes is cancellable**: 30s deadline, a real abort
  when a chip is removed, and a cancel is not reported as a failure; sending
  continues with the attachments that did succeed

- **a rebuild may not delete an agent's session**, and **a tombstone may not
  take the only copy with it**: a session marked as a replica is exempt from
  tombstone cascade, so a purge cannot delete the last remaining transcript

- **a summary with no body behind it does not live forever**: bodyless non-core
  agent summary rows follow the same retention window as bodies
  (`last_seen_at` → `updated_at` → never), so the sessions table stops growing
  monotonically with every list refresh

- a half-answered turn keeps its prose and a steer cuts the run

- **the reconcile now says why it did not run**: when a page has no `pinned`
  field the "only a local copy" marking used to switch off silently; it now
  names the reason and warns once per agent instead of never

- the pin block and the row no longer disagree (the block won), and a host that
  never answered is reported as missing rather than as an empty range

## [0.5.0] - 2026-12-11

### Added

- the relay can keep its state **on local disk** (`NINI_RELAY_BACKEND=file` +
  `NINI_RELAY_REGISTRY_PATH`): machine keys, pairing-code hashes and reconnect
  tokens go to one SQLite file, so a recreated relay container no longer unpairs
  every client (they used to sit at 「重连中」 until a new code). The compose file
  mounts a named volume for it; memory/redis backends are unchanged

- a prompt typed in **opencode's own TUI** shows up in Nini within about a second:
  the HTTP adapter follows the same sqlite mirror at a low rate for the
  conversations a client has opened (the SSE stream carries only assistant
  output, which is why the reverse direction used to wait for the turn to start)

- a published tag now **deploys the relay**: `release.yml` gains a `deploy-relay`
  job that ships the tag's source to the VPS, rebuilds the container natively and
  recreates it, then fails unless `/health` reports `FileRegistry`.
  `deploy-relay.yml` is the manual switch (`gh workflow run deploy-relay -f
  ref=vX.Y.Z`). The relay image is no longer pushed to GHCR: nothing pulled it
  (the package is private), and the host build is the only path that ships

- the client-side store now keeps **searchable full text and semantic vectors**
  locally: SQLite schema v5 adds `part_vectors` / `session_vector`, and
  `search({ mode: 'hybrid' })` fuses FTS5 keyword ranking with a two-level
  semantic recall (session means → the top sessions' parts) by reciprocal rank.
  Hybrid pages through an offset cursor that carries a hash of both ranked lists,
  so a changed index restarts the page instead of serving a stale one

- semantic search is **opt-in and disclosed**: the package ships no network
  client and sends nothing unless a provider is injected,
  `SEMANTIC_PRIVACY_DISCLOSURE` states that message text goes to a model service,
  a monthly token budget stops backfill, and every unavailable case (disabled,
  budget, offline, no vectors, dimension mismatch) returns the keyword page and
  says so in `degraded.reason` rather than looking like "no matches"

- the **web app keeps its own copy of the local mirror in real SQLite**
  (`@sqlite.org/sqlite-wasm` on the OPFS `opfs-sahpool` VFS, worker-owned
  connection, FTS5 enabled). IndexedDB stays as the fallback when the worker or
  OPFS is unavailable, and a second tab (the pool allows one writer) degrades to
  IndexedDB with a single warning instead of breaking the first tab. Cross-origin
  isolation is **not** required (measured, not assumed), so deployment does not
  need COOP/COEP on every cross-origin request

- the **desktop shell encrypts that mirror with SQLCipher** (`rusqlite` with
  `bundled-sqlcipher-vendored-openssl`): a 32-byte key generated with the OS RNG
  lives in the macOS Keychain and is passed as `PRAGMA key = "x'…'"`. A build
  without `cipher_version`, or a database that is not ciphertext, refuses to
  open — it does not fall back to plaintext, and an existing plaintext file is
  reported as a mismatch rather than deleted

- **local writes survive a dropped connection**: prompt / rename / pin / delete
  land in the same local database first, tagged with a `client_request_id`, and
  an outbox replays them after reconnect. An acknowledgement renames the row, a
  failure rolls it back, so a retry cannot duplicate a message

- **syncing is on demand, not a full mirror**: a session list page writes
  summaries only, opening a session syncs that session's parts, and paging
  prefetches exactly one adjacent page. Eviction works on whole sessions (never
  half a conversation), tombstones are never counted as body, and the delete
  watermark (7 days + `applied_seq`) is untouched. Offline, the UI says
  「本地已同步 N 个会话」 instead of letting "no results" read as "nothing exists"

- **first paint is snapshot-first**: the last session list is drawn from memory /
  sessionStorage before `/api/info` returns, then reconciled against the local
  database without a request. Blocking spinners on list, chat, file panel, agent
  history and insights are gone; a light skeleton appears only when the local
  copy really has nothing

- the shell has **three destinations** — 对话 / 娱乐 / 创作 — and the app-level
  chrome (top bar and tab bar) appears **only on the three list pages**. Opening
  a conversation, the file panel, the terminal or settings hands that page the
  whole screen, and each of those pages carries its own way back. 娱乐 and 创作
  are skeletons in this release: an empty state, no data, no requests. Tabs hide
  instead of unmounting, so returning to 对话 keeps the list's rows, selection
  and scroll offset

- **settings is a page**, not a dialog: `/settings` with 配对 / 语言 / 主题 as
  the only entries on the left, the same three on the phone. The header keeps
  `⋯` and `⚙`, and theme and language move out of the top bar

- the **local retention window and the size cap are both settable**: `nini config
  set local_retention 12`, and the console / phone settings carry a 容量 row next
  to it. Three months is the retention floor, six is the default, and `permanent`
  switches the time rule off — the size cap still applies, since it turns off
  ageing rather than the disk. The cap defaults to 1 GiB and may be raised
  without a ceiling; below 256 MiB it is refused rather than clamped. Lowering
  either value purges on the spot instead of reopening the database

### Removed

- the `relay-image` release job (and the one-off `relay-public` workflow): a GHCR
  image that no deployment consumed and that self-hosters could not pull
  anonymously. Self-hosting builds `deploy/relay.Dockerfile` from the tag

### Fixed

- installing on an **Intel Mac (x86_64)** no longer dies on a Rust toolchain:
  `cryptography` is capped at `<49` because 49.0 dropped the macOS x86_64 wheel,
  so `>=49` forced a source build, which made uv fetch rustup and surface as
  `PermissionError: … rustup-init/rustup-init.lock`. The installer also probes
  for a prebuilt wheel before touching anything and refuses with
  「this platform has no prebuilt wheel for …」 instead of compiling
  (docs/FAQ.md §15)

- every tag now publishes the **CLI install channel** (`latest.json` / `install.sh`
  / `dl/<version>/`): nothing did, so `curl … install.sh` served 0.4.11 while the
  daemon was already 0.4.23 and a new machine installed the old build

### Fixed

- renaming a **built-in (Nini) session** now persists in the agent's own store, not
  only in the adapter's `agent_sessions.json` override: any read path that asked
  the agent (or another client) could still answer the old title, which is what
  made the name flip between old and new. Adapter-local agents keep the override
  only, so their stores stay untouched

- **deleting a session now deletes its transcript.** The server emits only
  `session.deleted` (no `message.deleted`, no per-part tombstones), so messages,
  parts and their vectors are cascaded immediately; before, the conversation left
  the UI while the text stayed on disk indefinitely

- removing a part clears its full-text postings and its vectors, both through
  `remove('parts')` and through tombstone purge after the time and sequence
  watermarks; a session emptied by either path drops its mean row instead of
  keeping a zero vector

- a **v4 database is no longer rebuilt** on the first open: only v2/v3 need the
  destructive ladder, so the v5 upgrade adds the two tables and keeps every row
  (`data_epoch` unchanged is the evidence)

- one malformed event (timestamp that cannot be canonicalized, a BigInt, a cycle)
  is parked and counted while the rest of the batch commits. Previously a single
  poisoned frame aborted the batch, the cursor never advanced, and every reconnect
  replayed it: that host could never sync again

- background timers (purge, reconcile, debounce, heartbeat, flush, retry) no
  longer keep a CLI or test process alive; the write-gateway ack timeout stays
  referenced on purpose, because it is the step the caller is awaiting

- the SQLite executor caches prepared statements, so a one-row write no longer
  pays `prepare` per statement: single-row p95 −28%, seeding 172k rows −9%

- the Rust adapter derives `SCHEMA_VERSION` at build time from the TypeScript
  single source and refuses to build when `schema.sql` disagrees, and CI now runs
  `cargo test`; the crate had been stamping `user_version = 3` on a v4 database

## [0.4.23] - 2026-12-09

### Added

- each turn with text now has a ☆ **save** and a ⤓ **download** action: saving keeps
  the turn (原文 + session/model/time) in a local list reachable from the top bar's
  ★ 收藏, where a row can be re-downloaded or removed; the download is a plain
  Markdown file named after the session, and no server round-trip is involved
- clicking a file in the file panel opens a **centered preview dialog** (copy /
  edit in the panel / close) instead of the side pane; the side panel itself is
  now **resizable** by dragging its left edge (width remembered)
- the git panel fetches the remote on open (at most once a minute per repo) and
  has a ⇣ button, so 「远程领先/落后」 is not stale — `git status` alone never
  contacts the remote
- writing or editing a file **inside the session's own project tree** no longer
  asks for approval (`by: policy, scope: workspace`); outside the project, and
  every `bash`, still ask

- the git panel now **acts** on what it lists, through a **floating action entry**:
  clicking a change opens a small menu at the cursor (查看 diff / 暂存 / 取消暂存 /
  丢弃，破坏性操作在同一菜单里二次确认) instead of expanding inside the window;
  the diff opens in its own draggable window. The branches tab switches branches
  from the same kind of menu and creates one from the field above the list (`GET /api/git/diff`,
  `POST /api/git/{stage,unstage,discard,checkout,branch}`)
- the ball **expands into** the window and collapses back into the ball (150 ms
  scale/fade), instead of two widgets appearing side by side
- a **git ball** on the desktop: a draggable circle (position remembered) that
  opens/closes the same window, and both the ball and the window are replaced when
  the open conversation changes (a new repo, or a directory that is not a
  repository root closes them)
- a **git floating panel** (desktop/web first): when the open session's directory
  is a repository *root*, the context row grows a `⑂ main ↑2 ↓1` chip; clicking
  it opens a draggable window with the working-tree changes (staged / unstaged /
  conflict / untracked), the local branches with their upstream tracking, and the
  ahead/behind commits against the upstream. It is **lazy**: one cheap
  `GET /api/git/probe` per directory decides whether the chip exists at all, and
  the full `GET /api/git/status` is read only when the window opens (no polling).
  A directory that is not a repository root shows no chip and no window
- "add project" now offers a **directory picker** (a folder modal backed by the
  new `GET /api/browse`) instead of requiring a typed absolute path; it works in
  a browser (where a native dialog cannot hand over a path) and in the desktop
  shell. The text field stays editable

### Fixed

- a conversation opened while the page was hidden stayed **empty** after returning
  to the foreground (nothing hydrated it: the snapshot ran only while visible and
  the resume path refreshed only already-loaded sessions). `ensureHistory()` now
  runs on resume and on render, so the transcript appears the moment the page is
  visible again

- the history backfill no longer depends on the page being **visible**: an app
  opened while the screen was locked skipped it and then showed only the newest
  100 messages (the 08:30 turns looked lost). A forced read covers opening and
  returning to the foreground, and a 「加载更早的消息」 row at the top of the
  transcript is always there when older pages remain

- switching conversations no longer shows the previous one's messages: the
  transcript is remounted per session and, until its first page arrives, shows a
  「正在加载这段会话…」 row instead of a partial list (the old rows used to linger
  for a frame, then a 1-row page flashed — read as "顶上消息丢了")

- opening a conversation no longer looks like it "lost" turns outside the first
  page: the first snapshot carries 100 messages and the store backfills a few
  older pages in the background (bounded), so an ordinary session is complete on
  open (a 148-message session now shows its 08:30 「工程规范」 turns immediately)

- a daemon restarted mid-turn no longer leaves the session stuck at **running**:
  boot resets every `status='running'` row to `idle` and labels the half-written
  assistant message `interrupted` (a partial answer that did stream is kept), so
  the client stops spinning and says why the reply is missing

- the **snapshot** keeps a message's `data` (and `content`): the restart path
  re-validates every message into the protocol `Message`, which had no such field,
  so `data.error` was stripped and a failed turn reloaded as an empty bubble —
  while `GET /messages` still showed it (the two routes disagreed). Both the
  protocol model and the service's copy now declare them (omitted when empty)
- a failed turn (provider `connect_error` and friends) no longer leaves a silently
  empty assistant bubble in the live transcript: `message.completed` keeps the
  error/provider/model, so the ⚠ row with the reason shows immediately instead of
  only after a reload — the "missing history" a user reported was five
  `connect_error` turns with no parts at all

- switching the project now moves the **tools**, not just the chip: a turn runs in
  its session's `cwd` (already validated against workspace ∪ registered roots)
  instead of the daemon's own workspace, so `pwd`/writes land in the project the
  session belongs to
- editing a provider's API key now takes effect on the **next turn**: a provider
  PATCH hot-swaps the runtime that owns `providers.json` (the built-in engine),
  not the multi-agent router, which has no such hook — the old instance kept its
  old key, so the save looked fine while chat kept answering auth errors until a
  restart
- mid-turn delivery follows the standard, per agent: the handshake's
  `prompt.delivery` / `prompt.queue` decides (core is the standard, opencode
  declares both); an adapter that declares neither gets the honest
  `409 delivery_unsupported` instead of a silent accept

- adding a project and then selecting it now updates the session list:
  `GET /api/projects` unions the runtime project table with the writable-root
  registry, and `?project=<root id | path>` resolves a registered root that has
  no session yet. Before this, a non-git directory added via `POST
  /api/workspaces` never appeared in the switcher, so the list stayed on the old
  project
- the session list no longer offers a dead "load more" row when the service
  answers with more rows than were asked for (`?agent=`'s cursor-less union)
- `?agent=` returns the agent's **whole** session list (the union has no cursor;
  the old `matches[:size]` slice made every session past page one unreachable)
- a mid-turn message (插话) to an opencode session is **delivered** instead of
  answering `409 delivery_unsupported`: `RemoteRuntime.prompt` accepts the §36
  `delivery/queue/priority` spelling and forwards the message; the agent decides
  how to handle a prompt that arrives during a turn
- the web import tab reads the importer's real `sessions_scanned` /
  `messages_scanned` / `*_imported` counters instead of a missing `counts` key

## [0.4.22] - 2026-12-09

### Fixed

- the connectors **opencode import** now works in adapter (multi-agent) mode:
  the importer targets the core runtime the router wraps, instead of rejecting
  the adapter runtime as a stub
- `/api/local-workspaces` reports a live daemon from `host`/`port` when
  `service.json` has no `url` (it never wrote one)

## [0.4.21] - 2026-12-09

### Added

- **web connectors dialog**: the browser now covers the desktop's MCP servers
  (list/start/stop/restart, tools, logs, validated config editor), the opencode
  importer (dry-run scan + live status), the identity editor
  (`IDENTITY.md`/`SOUL.md`/`USER.md`/`MEMORY.md`), daemon logs with a restart
  action, and the local `NINI_HOME` workspace list. Opened from the topbar
  (◇ Connectors)
- service routes behind those tabs: `/api/identity` (GET/PUT, atomic, 0600),
  `/api/logs` (tail `service.log` / `restart.log`) and
  `/api/local-workspaces` (read-only siblings + running daemon URL)

## [0.4.20] - 2026-12-09

### Added

- **`nini-opencode-http`**: a Nini adapter over opencode's own HTTP/SSE API
  (option 1). It talks to the singleton `opencode serve --service` that the
  TUI/desktop use, so Nini and opencode share one session store and one
  `/api/event` feed — a turn driven from **either side** is live on the other.
  Implements `sessions.list/create/get/delete/rename`, `messages.list`,
  `prompt`, `abort` and `permission` reply (auto-approve by default); text,
  reasoning, tool parts, turn status and external user prompts are mapped from
  the SSE stream. The existing ACP agent (`nini-acp-bridge`) stays available, so
  the two can be compared in the agent selector

## [0.4.19] - 2026-12-09

### Fixed

- opencode live mirror: the **user's prompt** now appears too. opencode's
  `/api/event` stream carries assistant text/reasoning, tool calls and status but
  not the user message (its own TUI already has it); the mirror reads the newest
  `session_message` row with `type='user'` from opencode's sqlite at turn start
  and inserts it into the transcript. An id already present from a
  `session/load` replay is left alone, so a prompt is never duplicated

## [0.4.18] - 2026-12-09

### Added

- **opencode live mirror** (`nini-acp-bridge --live`): subscribe to opencode's own
  `GET /api/event` SSE and mirror `session.status` / `session.execution.*` /
  `session.text.delta` / `session.reasoning.delta` / `session.tool.*` for turns
  driven by opencode's TUI/CLI, which ACP never delivers to Nini. Turns Nini
  drives stay on ACP (the mirror skips a session with an active turn), so no
  frame is emitted twice. Discovery reads
  `~/.local/state/opencode/service.json`; auth is HTTP Basic
  `opencode:<password>`
- `nini-acp-bridge --auto-approve`: answer `session/request_permission` with the
  agent's allow option instead of forwarding a dialog, and publish
  `permission.resolved{by:"policy"}` so the transcript can explain it

### Changed

- the file API and the terminal now accept the **active session's cwd** as a
  valid root (`?session=<id>` on `/api/files/*`, `session` on `POST /api/pty`,
  plus a server-side fallback that matches a known session cwd): a session's
  mapped directory is not a security boundary, so an ACP agent running in
  `$HOME` no longer breaks its file tree or terminal

## [0.4.17] - 2026-12-09

### Changed

- The phone session list drops the separate 「历史」 entry and its page. The
  agent chip now scopes the list itself (`GET /api/sessions?agent=`), exactly
  like the desktop console and the iPad sidebar: pick an agent to see only its
  sessions, 「所有 agent」 to clear the scope. A concrete pick also becomes the
  next session's agent, so a created session stays in the filtered view
- the web/desktop sidebar drops its duplicate history entry for the same
  reason — the agent filter under the search box already does this
- TUI dark mode: body text is pure white (`#FFFFFF`), the secondary/metadata
  greys are lifted to readable contrast (`DIM #C8C8C8`, `FAINT #9A9A9A` — the
  old `#5A5A5A` was ~3:1 on black), and the accent is a clear blue
  (`#5AA2FF`). Markdown headings, **bold**, links, kbd and table headers paint
  in that blue; body/paragraphs stay white

## [0.4.15] - 2026-12-09

### Fixed

- `uv tool install nini` (and `pipx install nini`) failed with
  `No executables are provided by package nini`. The umbrella wheel had no
  `[project.scripts]` of its own; `uv tool` only exposes entry points of the
  *named* distribution, so it rejected the install even though the `nini`
  executable lives in the `nini-cli` dependency. The umbrella now declares
  `nini = "nini_cli.app:run"`, so the one-package install produces the
  executable and still pulls in `nini-service`

## [0.4.14] - 2026-12-09

### Changed

- **A successful pairing no longer expires.** The relay's reconnect token
  (`NINI_RELAY_CLIENT_TOKEN_TTL`) now defaults to `0` = never expire, and the
  phone / desktop / web address books store the row with no expiry. Pair once and
  stay paired until the machine key is rotated or the machine is dropped; a
  positive `NINI_RELAY_CLIENT_TOKEN_TTL=<seconds>` restores a finite cap. The
  *pairing code* itself is still short-lived (5 min) — that is the thing a human
  types, so a leaked code must die quickly
- the daemon's §17 key material (`~/.nini/pairing.json`) is kept until the
  64-entry cap evicts it instead of being pruned after 7 days, so a non-expiring
  token can still derive the AES key after a restart
- the mobile address book shows 「长期有效，不会过期」 (`Never expires`) instead
  of a date; legacy dated rows are still honoured and still read as expired once
  their date passes

## [0.4.13] - 2026-12-09

### Added

- `[service] port` / `[service] host` in `config.toml` pin the machine's daemon
  address: `nini serve`, the `nini restart` fallback, the default `service_url`
  and `nini status` all read the same value, so a restart can no longer drift to
  whatever `--port` was typed last time. Precedence: flags > `[service]` > the
  live `service.json` record > 4096

### Fixed

- `?agent=<id>` wakes that agent before listing: after a restart the first
  filtered read used to answer an empty page (phase 2 only lists running agents),
  which made the sidebar look like an agent's history had vanished
- a fresh `nini restart --port 4179` no longer prints "falling back to port 4096"
  while starting on 4179, and the default-port copy now names the port it really
  uses
- an ACP agent that is not running reads as 「按需启动」 (`Starts on demand`)
  instead of a red 「未运行」 warning: being idle-reaped is normal, only a failed
  start is an error. Web + phone
- the session snapshot carries the same `compaction` block as the session detail,
  so a cold start can draw the `/compact` divider without a second request

## [0.4.12] - 2026-12-08

### Added

- `/consolelog`: a draggable developer window over the current session's model
  calls — usage, cache hit rate, and the reason the cached prefix broke
  (`system_changed` / `tools_changed` / `history_trimmed` / `message_inserted` /
  `model_changed` / `provider_cache_miss`), live-streamed per call and kept in
  sqlite for 500 calls per session (`GET /api/sessions/{id}/console-log`)
- `/stop` in the composer on web, phone and TUI: ends the running turn without
  sending a prompt; an idle `/stop` says so instead of failing
- `/compact`: `POST /api/sessions/{id}/compact` folds the older transcript into a
  model-written summary (goal / decisions / files / open questions / next step),
  keeps the last N units verbatim, injects the summary into the system prompt and
  publishes `context.compacted`. Stored messages are never deleted; ACP sessions
  answer `501 compact_unsupported`
- session list filters under the search box: project and agent, defaulting to
  every project and Nini's own sessions; unknown agents are a `404`, not an empty
  list
- "New project…" in the composer's project menu, and file editing shows the
  unsaved diff next to the workspace diff (`+3 −1`, 409 keeps the draft)
- the `@` menu pages skills ten at a time and loads more on scroll (web and TUI)
- the ACP bridge can list an agent's history from its sqlite index
  (`--session-db`), for agents that keep the index locally but cannot answer
  `session/list` — WorkBuddy's 25 conversations become visible

### Changed

- the composer is one floating card with a single indigo edge: the left rail is
  gone, the whole border turns indigo on focus/draft/running, focus adds a ring
  and a glow, a running turn breathes the glow for 2.4 s, and reduced-motion
  freezes it. The TUI prompt becomes the same floating rounded card; the phone
  cross-fades its border in 160 ms
- desktop links open in the system browser instead of navigating the webview

### Fixed

- the first prompt after a daemon restart no longer fails with
  `acp_error: session not found`: the bridge loads the ACP session (with a
  no-op recorder, so nothing is duplicated) before `session/prompt`, and a
  really-missing session is a typed `409 session_missing`
- WorkBuddy no longer re-authenticates on every passive call: only a prompt (or
  a rejected `session/new`) may log in, attempts cool down for ten minutes
  across processes, and the ACP child is reaped on exit so no orphan keeps
  requesting logins
- promoting a queue item that no longer exists reconciles the queue instead of
  toasting `404`; the ghost row disappears
- `nini status` reads the running daemon's address from `service.json`, so a
  daemon started on a non-default port is found instead of reporting an invalid
  token

## [0.4.11] - 2026-12-06

### Added

- browse an external agent's own sessions and import one into Nini: the web
  console and the phone get an "agent history" panel (paged, 50 per page),
  backed by `GET /api/agents/{id}/sessions` and
  `POST /api/agents/{id}/sessions/import`, plus the optional §25 methods
  `sessions.remote` / `sessions.adopt`. The list defaults to the daemon
  workspace (`?scope=all` for everything) and an imported session loads its
  history on first open, paged from `transcripts.db`
- the ACP bridge can speak ACP over streamable HTTP (`--acp-http`,
  `--acp-connect`, repeatable `--acp-header`), which is how WorkBuddy's
  `codebuddy --acp --serve` is reached; the CLI still needs one `/login`

### Fixed

- deleting a Nini session never calls the agent's `session/delete`: an adopted
  session can be removed from Nini and still be re-imported from the agent

## [0.4.10] - 2026-12-06

### Fixed

- the ACP bridge no longer lists the agent's own history as if it were Nini's:
  `sessions.list` returns only sessions Nini created (persisted in
  `sessions.json`); OpenCode's unrelated sessions stop appearing in the
  sidebar and stop opening as empty conversations
- opening an agent history session now loads it on demand: the first read calls
  ACP `session/load`, streams the replay into `transcripts.db`, and every later
  read is a keyset page (limit 200, cap 1000) instead of an empty transcript

### Internal

- `scripts/release-all.sh`: bump → uv sync → tests → tag/push → static site →
  PyPI (staged, new projects first) → install/restart → verify, with a dry-run
  mode and fail-fast preflight

## [0.4.9] - 2026-12-06

### Fixed

- pinned sessions survive the multi-agent switch: the router now delegates
  `list_pinned_sessions` and `pin_session` to the core profile, so
  `GET /api/sessions.pinned` is populated again and the pin action is offered;
  pinning an external agent's session answers 501 instead of hiding the feature
- ACP agents no longer split one answer across several messages: reasoning
  chunks carry ids like `msg_x:reasoning:0`, and those suffixes are stripped so
  reasoning, text and tool parts land on the same Nini message

## [0.4.8] - 2026-12-06

### Added

- `transport = "core"`: the built-in runtime is now one profile of the
  multi-agent registry, so a daemon can offer Nini alongside external ACP /
  adapter agents. Sessions created before the switch have no binding and are
  attached to the core profile instead of answering 404; the clients' agent
  selector finally has something to choose between

## [0.4.7] - 2026-12-06

### Added

- pick the agent a new session runs on: when the daemon advertises
  `agents.multi` the web console and the phone show a selector next to "new
  session", send `agent` on create, and show the session's agent as a badge
  (warning colour + tooltip when that agent is stopped or failed). A single
  agent install renders none of it and sends exactly the same request as before
- ship `nini-acp-bridge` with the CLI: it is now a dependency of `nini-cli` and
  the tenth published package, so `[[runtime.agents]]` can point at
  `nini-acp-bridge --acp-command "opencode acp"` on an installed machine

### Internal

- `scripts/e2e_acp_agent.py`: two real opencode agents behind one daemon,
  isolated in a temp `NINI_HOME` (sessions bind to alpha/beta, events carry
  `agent`, both turns complete)

## [0.4.6] - 2026-12-06

### Added

- one daemon, several agents: with more than one `[[runtime.agents]]` profile
  the service runs an `AgentRegistry` + `AgentRouter`, `POST /api/sessions`
  accepts `agent`, every session row records the agent that answered
  (`sessions.agent`, schema v8), event envelopes carry `agent`, and
  `GET /api/agents` lists the configured profiles. A single profile keeps the
  old `RemoteRuntime` path byte for byte
- `agents.list` as an optional §25 method: an adapter that implements it
  advertises `agents.multi`; old adapters see no change
- MCP connectors can now speak Streamable HTTP (`url` + `headers`) as well as
  stdio, including SSE responses and `Mcp-Session-Id` re-initialisation on
  404/410

## [0.4.5] - 2026-12-06

### Fixed

- advance the turn's history floor after a character-budget trim: the trim used
  to drop ~30 messages but keep the old floor, so the next step rebuilt them,
  exceeded the budget again and trimmed again — every step invalidated the
  prefix cache and a 59-step turn burned 440k tokens against a 400k budget
- keep the history floor when it falls outside the default 300-row fetch page
  (fetch from the floor instead of sliding the window every step)
- `context.trigger` now describes whether the prefix actually moved
  (`window_moved`) instead of counting every excluded historical message, so a
  healthy 99%-cached step reports `none` rather than `message_count`

### Added

- per-step context-health counters (`floor_lost`, `refetched`, `rows_fetched`,
  `window_start`) and a `context_health` block on `/api/insights/context`; the
  insights dashboard shows a warning when a floor was lost
- `packages/nini-acp-bridge`: the §25 adapter contract translated onto Agent
  Client Protocol (stdio transport, supervisor, mapping, permission relay),
  verified against `opencode` 2.2.5 — not yet wired into the daemon
- ADR-0006 groundwork: multiple `[[runtime.agents]]` profiles, a lazily started
  `AgentRegistry` and a per-session `AgentRouter` in `nini-adapter`, with
  `Session.agent` as an additive protocol field

## [0.4.4] - 2026-12-06

### Added

- load the workspace identity files (`IDENTITY.md`, `SOUL.md`, `USER.md`,
  `MEMORY.md`) into the system prompt, in that order, with an 8 KB per-file and
  24 KB total cap and a `truncated` / `skipped_budget` status on `/api/info`;
  edits are picked up on the next turn without a restart
- record which budget trimmed the context (`trigger: none | message_count |
  char_count | both`) on every step, and expose `GET /api/insights/context`
  with cache-hit ratios, non-cached tokens, trigger counts, a daily series and
  the worst sessions (imported opencode history is excluded and reported as
  `excluded_imported`)
- a `/insights` dashboard in the web console: hit-rate cards, an SVG daily
  curve, trigger shares and a per-session ranking, with 7/30/90-day ranges

### Fixed

- `server.hello` / `heartbeat` / `ack` / `error` / `resync.required` carry the
  live max seq, not a position; clients no longer dedupe them or advance the
  cursor on them, so a failed turn's error reaches the notice line
- the character budget now trims in one chunk (down to 70%) instead of shaving
  a message per step, and its default rises to 200k — a step that used to drop
  the two oldest messages on every round no longer invalidates the provider's
  prefix cache

### Internal

- the splash-skip test no longer races a 200 ms wall clock

## [0.4.3] - 2026-12-06

### Security

- refuse filesystem roots: `POST /api/workspaces` rejects `/` (422
  `path_too_broad`) and `RootSet` refuses one on either argument
- block `/api/workspaces` over rpc: an rpc frame is dispatched with a synthetic
  loopback client, so the endpoint's loopback guard never applied to relay peers

### Fixed

- bind a provider per turn instead of one process-global instance: a session
  whose model belongs to another provider no longer hits the wrong gateway
  (503 `model_not_found`), and concurrent sessions on different providers no
  longer race
- retire replaced providers instead of closing them mid-turn, and close them
  once at shutdown
- report a subagent's own token budget (60k) instead of the engine default
  (400k); a detached convergence round counts as one step, not two; an aborted
  subagent is reported as a failure instead of a success
- count only successful writes in a subagent's `files_touched`
- stop double-counting reasoning tokens in the turn budget
- keep the history prefix stable inside a turn: the 60-message window used to
  drop the two oldest messages on every step, which invalidated the provider's
  prefix cache (a 18-step turn burned 419k tokens with `cached_tokens` pinned
  at 1024). The window now slides at turn boundaries only

### Performance

- run `grep` / `glob` / `read` off the event loop; a 1000-file grep used to
  freeze every websocket for ~52ms (10.8x the idle gap)
- replay events outside the publish lock and catch up under it; replaying 6000
  events cost ~27ms of stream stall, now ~6ms

### Added

- `Tool.deadline_s` (300s default) with `code="timeout"`
- publish `nini-computer-use` as the ninth PyPI package and the macOS
  conditional dependency of `nini`
- report server / runtime / client versions from the installed package instead
  of a stale literal

### Internal

- CI: style gates moved to their own job so pytest always reports; the web job
  now runs the 697 web + mobile + SDK assertions that were only run by hand
- `scripts/bench_event_latency.py` and a context-cache evaluation script

## [0.4.1] - 2026-12-05

### Fixed

- give the phone chat header two rows instead of squeezing the title
- draw the focus ring as a two-tone ring that follows the surface

### Docs

- ADR 0004 and the design package for the skill mechanism

### Internal

- assert the phone chat title is one horizontal line, not a column
- derive 昨天 from the local calendar day, not a fixed offset
- pin the §33 subagent aggregate on the phone
- refresh the composer safe-area screenshots to the fixed layout

## [0.4.0] - 2026-12-05

### Added

- carry the subagent wire types (§33) through SDK, web and mobile
- subagent `task` tool with fan-out, depends_on and write conflicts
- subagent fan-in contract, budgets and attached cancel cascade
- two-sided token estimate with tighten-only calibration (S1 W1.1)
- run '!cmd' as a detached background job ('<leader>k' stops it)
- background shell jobs with a shared cwd sandbox
- manage project roots, surface the cwd hint, SDK support (R2/R4)
- file API per-root reads, session cwd moves, root removal
- register the shell's project root, then create the session there (R1)
- GET/POST /api/workspaces and a multi-root cwd check (R1)
- one RootSet for workspace + registered project roots (R1)
- three-block sidebar with pin, search and real rename
- rename a session from the web console and the app
- sessions.rename RPC + rename/pin client helpers (§35)
- rename a session in place via PATCH /api/sessions/{id} (§35)
- name the real turn budget in the checkpoint pause copy
- stamp turn.finished with agent_version and model

### Changed

- keep the chat title and its rename entry on one row
- keep sessions.rename out of the frozen METHODS tuple

### Fixed

- surface a refused PTY cwd from '!cmd' (R4.2)
- trust an explicit checkpoint count instead of the local trace
- join prompt.dequeued to turn.started and report enqueued_at

### Docs

- record the R2/R4 verification transcript
- run the eval scripts through uv (the repo needs Python 3.12)

### Internal

- prove `task` fan-out over the real HTTP + WS API (§33)
- allow the `const { drop, ...rest }` omit idiom
- subagent execution dispatch plan (lead)
- wrap get_shell_job onto one line
- pin list_workspaces / register_workspace against respx (R1)
- e2e the session rename flow against a stub service
- freeze a holdout session set disjoint from the dev set

## [0.2.0] - 2026-12-04

### Added

- stream reasoning content and report reasoning/cached tokens

### Internal

- pin COLORTERM for a deterministic splash layout
- make CI green — ruff format, eslint, and a locale-proof e2e

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Entries are grouped by the commit that introduced them (short hash in parentheses).

## [Unreleased]

### Added

- **routines 的 24H 保活**（`b30c3394`）：`nini_service/keepawake.py` 的 `SleepGuard` 在有 `enabled` 例程时持 OS 休眠断言（macOS `caffeinate -i -w <daemon pid>`、Linux `systemd-inhibit --what=idle:sleep --mode=block`，其它平台 no-op + INFO），全部禁用/删除后释放；`RoutineScheduler` 在启动、每次 tick 与 `stop()` 里按「有无 enabled 例程」同步，路由无需手工通知；子进程 `start_new_session` + macOS `-w <pid>` 绑 daemon 生命周期，spawn 失败只 WARNING。测试 `tests/test_keepawake.py`（conftest autouse 屏蔽真实断言）；文档 `docs/ROUTINES.md`「Staying awake (the 24H contract)」、`docs/adr/0009-routines-24h-execution.md` 决策 9。
- **routines 的查询与 CLI 面**（`a65e255d`）：`GET /api/routines/{id}/runs` 的 run ledger（`limit` 默认 50、上限 200，未知 id 404；每条 run 带 `status` / `error` / `session_id`），`/api/info` 的 `capabilities` 新增 `routines` 与 `routines.scheduler`（后者只在 `routines_tick_s > 0` 且 tick loop 真在跑时出现），目标会话已有 running loop 时记一条 `skipped` run 而不排队；CLI 新增 `nini routine ls/add/rm/run/runs/enable/disable`（`add` 必须带 `--yes`，退出码 0/1/2，`--json` 打印路由原始载荷）。文档见 `docs/ROUTINES.md`、`docs/CLI.md`、`docs/adr/0009-routines-24h-execution.md`。
- remote skill catalogues (ADR-0004 §4.4): `@skill:` can now resolve skills served
  over http(s). Configure with `NINI_SKILL_REMOTES` as `id=url` pairs; `NINI_SKILL_REMOTE_TTL`
  (default 300 s) bounds how long a fetched catalogue is reused and
  `NINI_SKILL_REMOTE_TIMEOUT` (default 5 s) bounds each request. Empty by default — a
  stock install still reads local files only and never touches the network.
- priority is `.nini` > remote > opencode: a skill edited on this machine always beats a
  remote one, and the opencode import ranks last because it is an import, not a decision.
- a remote that is unreachable degrades instead of failing: its cached rows are kept and
  flagged `stale` (and the envelope's `sources` reports which answered, which were stale
  and which never worked) so a frozen list is never presented as live. A dead remote never
  blanks the local catalogue.

### Fixed

- `/ws` no longer delivers an event twice when a client attaches mid-turn: replay and
  subscribe now share one bus critical section (core `open_stream()`, service
  `EventStream.follow()`), which is what made `test_core_runtime_serves_rest_and_ws` flaky.

## [0.1.0] - 2026-12-02

First public snapshot of the monorepo: one daemon owns state, five ends speak one
protocol, and the relay only forwards ciphertext.

### Added

- Monorepo scaffold with uv (Python) and pnpm workspaces (`d205053`).
- Protocol v1.1 pydantic models, snapshot/items envelope and the TypeScript SDK client (`65eddb5`).
- Core runtime: persisted event bus with monotonic `seq`/replay, sqlite store, providers, tools, permissions and the agent loop (`8b5a60d`).
- Service daemon: REST + WS, token auth, PTY, files/diff, snapshot bootstrap and core runtime (`e2f9334`).
- Stateless relay: pairing codes, channel multiplexing and heartbeat (`039b874`).
- Web console: streaming chat, permission prompts, file tree/content/diff, xterm and snapshot bootstrap (`dd728ef`).
- Mobile Expo client: snapshot bootstrap, streaming chat, permissions, files and relay mode (`6c5e0f1`).
- CLI: `serve`/`status`/`ls`/`new`/`run`/`attach`/`token`/`pair`/`doctor` against a real service (`29cc59f`).
- Service relay client with pairing and WS RPC dispatch over tunneled sessions (`3d5a143`).
- Configurable 8 MiB relay frame cap; CLI `relay pair`/`status`/`doctor` (`529274f`).
- Web relay transport with pairing, RPC writes, resume and file guards (`7222a18`).
- Mobile relay RPC transport with resume, write operations and permission approval (`ffad079`).
- Three-end relay E2E, real-service web E2E, deployment docs and ADR-0002 (`9874909`).
- System/timeout permission decision semantics across protocol, core, web and mobile (`ff5ddc3`).
- Desktop Tauri 2 shell: tray, service lifecycle, notifications, deep links and multi-window (`41aa947`).
- MCP stdio client in `nini-core` (`bd4e71d`).
- Brand assets: logo variants, full icon sets, brand guide and store/social templates (`dae9a6e`).
- Mobile offline App Review demo mode; bundle id `cc.flygpt.nini`, version `1.0.0`, iOS/Android network policy (`0c203c1`).
- PTY over the encrypted relay WS with `pty.open`/`input`/`resize`/`close` (`d51e252`).
- Desktop multi-workspace profiles with identity files, migration and a switcher (`ac9aac4`).
- CLI workspace/identity commands and MCP connector management for desktop parity (`26966b9`).
- Service MCP API and desktop connector marketplace (`79fe100`).
- One-command CLI installer script and README install section (`4140ec3`).
- computer-use MCP server with screen capture and input injection via a Swift helper (`e33f73e`).
- Single `nini` distribution bundling the CLI and local daemon (`6d45281`).
- Full-screen TUI as the default entry, `nini import opencode`, and a desktop import window (`83e17d8`).
- `providers.json` configuration with opencode/cc-switch import and provider CLI (`4d033ec`).
- TUI opencode-compatible keymap with leader key, palette and configurable bindings (`44b01a2`).
- Idempotent prompt/event writes and the opencode session import engine (`f572f10`).
- Responsive web layout with drawers/bottom sheets and the archive monochrome theme (`dfbc31d`).
- TUI monochrome rendering with streaming markdown and readable system lines (`5a9c741`).
- Mobile monochrome theme; API exposes the model source (`0d657c9`).
- One-command iOS device build and install script (`15543a4`).
- CI workflows, production compose with Caddy TLS, release automation and the deployment guide (`9f50518`).

### Changed

- Frozen parallel Python/TypeScript dependencies and the pnpm lockfile (`cd65ca9`).
- TS SDK now owns the HTTP/relay transports; web and mobile consume `@nini/sdk-ts` (`66c5099`).
- Relay no longer exposes client IP; IP is used only for rate limiting (`bd4e71d`).
- MIT license, corrected ADRs and the CLI capability matrix (`bd4e71d`).
- Docs: opencode import spec with idempotent mapping (`213ed25`).
- Docs: model/provider configuration, opencode free-tier facts, cc-switch import (`248e0f4`).
- Docs: computer-use is an MCP server usable from CLI and desktop (`4bca44d`).
- Docs: mainland China compliance kit (app filing, copyright, five Android stores, PIPL) (`4e00cc7`).
- Docs: positioning, launch copy, website structure, demo script and pitch (`80364c3`).
- Docs: App Store, Google Play and macOS submission kit with privacy policy and data safety (`ed2ba15`).
- Deploy: relay production compose stack with a Caddy edge, built from source (`e987d8e`).
- Deploy: documented the production topology, certificates, rollback and operational gotchas (`aff3c7c`).
- Web console palette unified with brand tokens plus a contrast gate (`5850414`).
- Tests: removed wall-clock assertions and zsh startup flake from core/service suites (`4245446`).
- Mobile: dropped unused `react-native-screens` (breaks the RN 0.88 build) and ignored prebuild output (`29e99c7`).

### Fixed

- CLI keeps the turn open for late permission requests; interactive `y/N/a` with timeouts and exit codes (`53c25f3`).
- CLI `token` and `doctor` follow the active workspace (`42c8b05`).
- CLI `status` reads the workspace db, token and pid instead of root paths (`319c95e`).
- Service coalesces and rate-limits `file.changed`, ignoring heavy directories and the `$HOME` root (`cb05340`).
- Web batches event application and dedupes replay/deltas/`file.changed` to stop React #185 (`c90b96e`).
- Web auto-dismisses toasts and dedupes identical messages (`69b9972`).
- Web E2E refuses to start headless Chrome under memory pressure and cleans up child/profile (`494a500`).
- TUI forces a dark theme and opaque strips so light terminals cannot show white (`9ae40c4`).
- Service leaves 8 KiB envelope slack under the relay's 8 MiB frame cap (`c6d0edc`).
- Core falls back from a workspace-local `providers.json` to `~/.nini/providers.json` (environment variables still win) (`5148e77`).
- Agent strips the provider prefix from the model id before calling the API (`0d657c9`).
- Agent coerces tool/imported content to strings for OpenAI-compatible gateways (`dd24928`).

### Security

- End-to-end X25519 + HKDF-SHA256 + AES-256-GCM over the relay, hashed pairing codes and client tokens (`8968283`).
- Service-issued hashed pairing codes with optional one-time consume, client tokens, Redis registry and machine-key rotation (`0f63b1e`).
- Pairing digests persist across restarts; the mobile CSRNG polyfill fails closed instead of using `Math.random` (`015a6ea`).

[Unreleased]: #unreleased
[0.1.0]: #010---2026-12-02
