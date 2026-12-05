# Identity and one local data source

> Workspace identity files (`IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md`
> in the daemon home) are a different concept: see
> [`IDENTITY-FILES.md`](./IDENTITY-FILES.md). This document is about the machine
> `user_id`.

Status: design + implementation, 2026-12-03. The machine has **one host, one
database, one user id**; a project is metadata, not a separate process or file.
Step 1 of the rollout below is implemented in
`packages/nini-core/nini_core/identity.py` and exposed on `/api/info.user_id` and
`server.hello.user_id`.

## Why

Two designs were fighting each other:

- one daemon per project (`~/.nini/projects/<id>/nini.db`, ports 4096–4200),
  which made "open a session from another directory" require switching
  daemons, and made the Web/App show only the connected project;
- a legacy workspace layout (`~/.nini/workspaces/*`) with the same problem.

The result: duplicate local services, split data, and a user id that depended
on where you happened to launch. The user asked for the opposite: a stable
machine identity, one reused service, one normalized data source.

## User identity

```
user_id = "u_" + base32(sha256(
    "nini-user-v1\0" + platform_id + "\0" + os_username
))[:26]
```

| Part | Source | Notes |
| --- | --- | --- |
| `platform_id` | macOS `IOPlatformUUID` (`ioreg -rd1 -c IOPlatformExpertDevice`); Linux `/etc/machine-id`; Windows `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` | survives app reinstall, changes with a new machine/OS install |
| `os_username` | `pwd.getpwuid(os.getuid()).pw_name` (fallback `getpass.getuser()`) | a renamed account is a new identity |
| namespace | literal `nini-user-v1` | rotating it is a deliberate identity reset |

Rules:

- **Stable while the machine and the OS account are unchanged.** No random
  salt stored in the app: reinstalling or changing `NINI_HOME` must not change
  the id.
- **One-way only.** The raw UUID and username never leave the process; only the
  hash is stored/sent. The id is not a secret, but it is not a fingerprint dump
  either.
- Cache: `~/.nini/identity.json` (0600) `{version, user_id, platform,
  platform_source, created_at}`. This path is **OS-user global**: it never
  follows `NINI_HOME`/workspace/project, so changing the project or data
  directory keeps the same id. On load, recompute and compare; a mismatch means
  the machine or account changed — write a new file and emit `identity.changed`
  (clients show "this is a new machine identity"). Never silently reuse an old
  id. A legacy `<NINI_HOME>/identity.json` is copied to the global path once
  when the global file is missing; if both exist, the global file wins.
- Override for tests/CI: `NINI_IDENTITY_FILE`, `NINI_PLATFORM_ID`,
  `NINI_USERNAME`.
- Exposed as `GET /api/info.user_id`, in relay `server.hello`, `nini status`,
  and the desktop's "about/connection" sheet. It is **not** an account: no
  server-side profile, no sync, no multi-user permissions.

Implementation notes (step 1):

- `nini_core.identity.load_identity(path=None)` returns an `Identity`; the
  service calls `load_identity(legacy_path=<settings.home>/identity.json)` at
  startup, caches at the OS-user-global `~/.nini/identity.json`, and keeps the
  result on `app.state.identity`. `settings.home` is a migration *source* only.
- `migrated_from` is set when the global file was created from a legacy
  per-home file (the old file is copied, never deleted). The path is not stored
  in `identity.json` (it can contain the username).
- `changed=True` only when a *previously stored* id differs (a first run
  creates the file silently); `previous` carries the old id for `identity.changed`
  / the warning log.
- A malformed or unwritable cache never blocks the daemon: the id is still
  computed in memory and `cache_error` is set on failure.
- `platform_source` is one of `macos.ioreg`, `linux.machine-id`,
  `linux.dbus-machine-id`, `windows.registry`, `env` or `fallback.hostname`, so
  a degraded fingerprint is visible instead of silently looking authoritative.

## One local host

```
~/.nini/
  identity.json        0600  stable user_id
  token                0600  one token for the host
  service.lock         0600  single-instance lock
  service.pid          0600
  nini.db              one sqlite database (WAL)
  uploads/             one content-addressed store
  logs/
  projects.json        legacy import metadata only
```

- One `nini-service` per OS user and data directory, bound to
  `127.0.0.1:4096` (configurable). Starting a second one is refused by the
  lock; every CLI/TUI/desktop process **reuses the healthy one**.
- The daemon owns `projects`, `sessions`, `messages`, `parts`, `events`,
  `permissions`, `prompt_keys`, `uploads` for all projects.
- A project is a row: `{id: sha256(realpath(root))[:12], path, name,
  git_common_dir, remote, last_used}`. Sessions carry `project_id` and their
  own `cwd` (a subdirectory of the project root).
- The file API/PTY root is the **project path** of the session, not a global
  workspace. The daemon can serve any registered project on the machine.

```
CLI/TUI/desktop ── cwd → project row → one service :4096 → one nini.db
```

- The workspace layout (`~/.nini/workspaces/<active>/{token,nini.db,…}`) is the
  same host with its data directory one level down; the CLI uses
  `~/.nini/workspaces/<active>` as the host home when it exists and `~/.nini`
  otherwise, so both layouts keep **one** database and **one** token.

- `nini` resolves the cwd to a project, creates the row if needed, and attaches
  to the single host; it starts the host only when nothing healthy is running.
- `nini --project <name|id>` selects/filters the project; it never starts a
  second service.
- Desktop host windows and browser consoles share the same host. Closing a
  window does not stop it unless the user asks; the host is a machine service,
  not a window child.
- Relay: one machine identity/one pairing for the host; all projects share it.
  Sessions carry `project_id`, so remote clients can show the full history.

### CLI implementation status (2026-12-03, Phase A)

`apps/nini-cli` now has the single-host behaviour; the service/core side is
unchanged.

| Concern | Rule |
| --- | --- |
| endpoint | `config.service_url` (default `http://127.0.0.1:4096`) for every directory; an explicit `NINI_SERVICE_URL` / `service_url` still wins |
| token | `NINI_TOKEN` > `~/.nini/token` > `~/.nini/workspaces/<active>/token`; when two files exist **and** the host answers, the one it accepts wins (a stale pre-merge root token never shadows the live one). Host down → the token of the home we would start |
| host home | `NINI_HOME` > `~/.nini/workspaces/<active>` > `~/.nini`; the same value is passed to `nini serve` |
| cold start | probe once, `nini serve --detach` once under `<host home>/service.lock`, `--workspace` = registry's most recently used project (else `~/nini`), port 4096 |
| cwd | project *context* only: `project · path` in `status`/TUI (`--project` overrides) and the `cwd` of a new session; project names come from the registry, else the DB `projects` table (read `mode=ro`), else `basename-<sha8>` |
| registry | read-only. Nothing creates `~/.nini/projects/<id>`, writes `port`/`state_dir`, or starts a second daemon |
| rollback | `NINI_PROJECTS=1` restores the retired N96 per-project daemons (`docs/PROJECTS.md`) |
| TUI | receives the shared `service_url` plus the cwd's `project · path`; a session created there is still server-defaulted to the daemon workspace until Phase B |

Evidence on the merged database (753 sessions / 19 projects):

```
$ (cd /Users/example/nini  && nini status) → endpoint http://127.0.0.1:4096 · project nini-6a44f17c · /Users/example/nini
$ (cd /tmp/proj-a        && nini status) → endpoint http://127.0.0.1:4096 · project proj-a-8f6fb454 · /private/tmp/proj-a
$ (cd /Users/example       && nini status) → endpoint http://127.0.0.1:4096 · project example-ce6a8f5b · /Users/example
$ lsof -nP -iTCP:4096 -sTCP:LISTEN      → one pid (31421), --workspace /Users/example/nini
$ find ~/.nini -newer <marker> -type f  → no file written by status/ls; projects.json untouched
```

Screenshots: `apps/nini-cli/screenshots/single-host-{proj-a,home}.svg` (top bar
`proj-a-8f6fb454 · /private/tmp/proj-a` / `example-ce6a8f5b · /Users/example`, same
host, same sessions). Tests: `tests/test_single_host.py` (14) plus the legacy
`test_projects.py` (24, opt-in); full CLI suite 630 passed.

Not in Phase A (Phase B): the file API / PTY root is still the daemon's single
`--workspace`, and the all-projects session list needs the daemon-side endpoint.

## Data migration (v5)

The first start with this build merges existing state:

1. Back up every source DB as `<file>.pre-merge-<timestamp>` (never delete).
2. Create `projects`, add `sessions.project_id` / `sessions.path`.
3. Import, in order: `~/.nini/workspaces/default`, other legacy workspaces,
   `~/.nini/projects/<id>`.
   - `project_id` is resolved per session from its `cwd` (git worktree root,
     else the directory itself); the source's workspace/registry path is the
     fallback and `legacy-<name>` the last resort — one old state directory
     could hold sessions from many repositories.
   - Rows keep their ids. On an id conflict keep the row with the newer
     `updated_at` and log the drop.
   - Events are renumbered into one monotonic `seq` (snapshot + replay only
     needs ordering, not the old numbers); timestamps preserved.
   - `permissions` / `prompt_keys` / queue are process-local: not imported.
   - `uploads/` files are merged by sha256; duplicates are one file.
   - Tokens: the primary `~/.nini/token` wins; source tokens are discarded.
     `identity.json` is likewise not copied — the OS-user-global file stays
     authoritative.
4. Write `migration.json` `{from, at, counts}` and set `user_version=5`.
5. `projects.json` becomes read-only import metadata; the per-project daemon
   code paths are retired (N96 rollout).

### Implementation notes (v5 engine)

`nini_core.migrate` implements the steps above; `scripts/migrate_v5.py` is the
operator entry point. The engine never starts or stops a daemon.

- **Schema** (`store.SCHEMA_VERSION = 5`): `_DDL_V5` creates
  `projects(id, path UNIQUE, name, git_common_dir, remote, created_at,
  last_used)` and adds `sessions.project_id` / `sessions.path`, with
  `idx_sessions_project_updated` and `idx_projects_path`. `ALTER TABLE` is
  guarded by `PRAGMA table_info` (`store.statements_for`), so a v3/v4 file — or
  a half-migrated one — upgrades in place without rebuilding a row.
- **`plan(target, sources)`** is the dry-run: every database is opened with
  `mode=ro`, the target is not created, and source files keep their mtime. It
  reports per source `schema_version`, row counts, uploads (files/bytes),
  identity/token *paths and sizes* (never contents), duplicate ids against the
  target and the other sources, the merged project list, the event sequence
  range, `backup_bytes` and `relay_rebind_needed` (more than one `server_id`).
- **`apply(target, sources, backup_dir=None)`** backs up first
  (`<name>.pre-merge-<UTC>`, `sqlite3` backup API — a file copy can miss the
  WAL), then merges in one `BEGIN IMMEDIATE` transaction, copies uploads by
  digest, writes `migration.json` and stamps `user_version=5`.
- **Dedupe**: a session id may exist in several databases. The row with the
  newest `updated_at` wins and its whole record (messages, parts, events) is
  copied; every older copy is dropped entirely. Sub-rows are never mixed, and
  the dropped ids are counted in `plan.duplicates` / `migration.json.skipped`.
- **Events**: only session-scoped events are imported, in source order, and
  renumbered `target_max_seq + 1, +2, …`. `ts` / `type` / `data` / `session`
  are preserved, so replay keeps each session's order. Unscoped daemon events
  (`session IS NULL`) are counted as `skipped.events_unscoped`, not copied.
- **Projects are inferred per session**, not per source: the session's `cwd`
  decides (git worktree root, else the directory itself), because one old
  state directory held sessions from many repositories. A source's registry
  path is the fallback when a session has no `cwd`; `legacy-<source>` is the
  last resort. `sessions.path` is the cwd relative to the project root (`''`
  for the root, `NULL` for a legacy project without a filesystem root).
- **Refusals**: `apply` raises `DaemonRunning` when any involved directory has
  a live `service.pid`, a held `service.lock` or a healthy `/health` on its
  registry port; `AlreadyMigrated` when `migration.json` exists and the target
  already has sessions. The CLI additionally refuses `--apply` without
  `--yes`, and refuses a target under `~/.nini` — the real cutover is the
  daemon's first start, not an operator script.

## Client behavior

- **All sessions** come from one DB; day groups, search, pinning and paging are
  simple queries, not a cross-database merge.
- The project is a filter (`全部项目` default / current project), not a
  connection.
- The TUI/Web/App status bar shows `user_id` (short) and `project · path`; the
  relay pairing is per host.
- Desktop: the host window is the single host (start/stop/reuse); client
  windows remain remote-only.

## Security and privacy

- `identity.json`, `token`, `nini.db`, `uploads/` are 0600/0700; the hash never
  reveals the raw UUID.
- The daemon binds loopback by default; the relay still sees only ciphertext.
- No analytics: `user_id` is for local identity/relay routing, not tracking.
- Two OS users on one machine get different usernames → different ids; they
  must not share `~/.nini` (file permissions already prevent it).

## Rollout

1. `identity.py` + `/api/info.user_id` + relay hello + `nini status`.
2. Single-instance lock + reuse in CLI/desktop (no per-project ports).
   **CLI done (2026-12-03, N122):** one endpoint/token, read-only registry,
   `NINI_PROJECTS=1` rollback; desktop host reuse is separate.
3. v5 schema, `projects`, `sessions.project_id/path`, DB merge + backups.
4. Retire `projects.json`-driven daemons; update `docs/PROJECTS.md`.
   **CLI done (N122)**; `projects.json` is read-only metadata.
5. Clients read one source; all-project list becomes trivial.
   **Phase B:** file/PTY root per project, session list without switching.
