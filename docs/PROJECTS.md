# Projects and filespace mapping

> **Superseded (2026-12-03):** the per-project daemon/port/state layout below is
> **retired** (N96). The machine now runs **one host, one database, one user id**
> — see [`docs/IDENTITY.md`](./IDENTITY.md). A project is a row plus a session
> filter; `nini` reuses the single local service instead of starting one per
> directory. `NINI_PROJECTS=1` is the documented rollback switch that restores
> the N96 behaviour. This document remains for the project-root and session-cwd
> rules.

Status: **retired** (2026-12-03, N122). The content below documents the N96
design and the project-root / session-cwd rules that survived it; the
per-project daemon, port allocation and registry writes are gone from the
default path.

## Retirement (2026-12-03, N122)

The CLI no longer starts one daemon per working tree. What runs instead:

| Concern | N96 (retired) | Now (default) |
| --- | --- | --- |
| endpoint | one port per project, `4096–4200` | one `service_url` (`127.0.0.1:4096`) for every directory |
| token | `~/.nini/projects/<id>/token` | one host token (`~/.nini/token`, else `~/.nini/workspaces/<active>/token`) |
| state | `~/.nini/projects/<id>/` (db, uploads) | one `NINI_HOME` (`~/.nini/workspaces/<active>`, else `~/.nini`) |
| registry | written per project (`port`, `state_dir`) | **read-only** metadata; the DB `projects` table is authoritative |
| cwd | picked the daemon | picks the **project context only**: the `project · path` label and a new session's `cwd` |
| start | attach-or-start per project | probe once; start `nini serve` once with `NINI_HOME=<host home>` and `--workspace <most recent registered project>` |

Rules:

1. `nini`, `nini status/doctor/ls/run/new/attach/pair/import/…` resolve the same
   endpoint and token from any directory. `--project <name|id>` only changes the
   display/default project; it never switches the connection.
2. Nothing on the default path creates `~/.nini/projects/<id>`, allocates a
   port, or rewrites `~/.nini/projects.json`. `projects.json` is read for names
   and for the host's `--workspace`; the service's `projects` table (read
   `mode=ro` by the CLI) supplies names it does not know.
3. An explicit `NINI_SERVICE_URL` / `service_url` still wins and is unaffected
   (relay / desktop clients), and `NINI_HOME` still pins one home.
4. `NINI_PROJECTS=1` restores the N96 path (per-project ports, state dirs,
   registry writes) for rollback and for the tests in `test_projects.py`.
5. A token chosen from two candidates is the one the running host **accepts**
   (`/api/info`): a pre-merge `~/.nini/token` must never shadow the token of the
   database in use. With no host up, the host home's token is used so the daemon
   we start accepts it.

Evidence (2026-12-03, merged DB: 753 sessions / 19 projects):

```
$ cd /Users/example/nini   && nini status  → endpoint http://127.0.0.1:4096 · project nini-6a44f17c · /Users/example/nini
$ cd /tmp/proj-a         && nini status  → endpoint http://127.0.0.1:4096 · project proj-a-8f6fb454 · /private/tmp/proj-a
$ cd /Users/example        && nini status  → endpoint http://127.0.0.1:4096 · project example-ce6a8f5b · /Users/example
$ lsof -nP -iTCP:4096 -sTCP:LISTEN       → one python (pid 31421), --workspace /Users/example/nini
```

Not in this phase (Phase B): the file API / PTY root is still the daemon's
single `--workspace`, and the all-projects session list is still a per-connection
query. Both need the core/service side.

## The problem (historical)

Today `nini` attaches to whatever daemon is listening on `127.0.0.1:4096`. The
daemon's `--workspace` was chosen when it was first started, so launching the
TUI from `~/code/a` and `~/code/b` shows the same workspace, the same file
tree and the same sessions. Other agents (Claude Code, opencode) treat the
current directory as the unit of work; Nini must do the same, without giving up
the "state stays on your machine" model.

Two different things were being conflated:

| Thing | Meaning today | Problem |
| --- | --- | --- |
| workspace profile | a state directory under `~/.nini/workspaces/<name>` | has no link to a project path |
| daemon workspace | `--workspace <path>`; the file/PTY root | chosen once, global to the port |
| session cwd | per-session working directory | confined to the daemon workspace |

## Prior art (verified 2026-12-03)

| Product | Project key | Session scope | Resume | Multi-root |
| --- | --- | --- | --- | --- |
| **Claude Code** | exact working directory, encoded into `~/.claude/projects/<path>` | transcripts per directory; subdirectories do **not** find the parent's sessions | `--continue` current directory; `--resume` picker with `Ctrl+W` (repo worktrees) / `Ctrl+A` (all projects); `--add-dir` extra roots | `--add-dir`, `/add-dir` |
| **opencode** | git **worktree root**, project id derived from the repo (remote / root commit) | `session.directory` (launch cwd) + `session.path` (relative to project); one global sqlite | project-scoped picker; worktrees are separate projects; `sandboxes` list extra dirs | `project.sandboxes` |
| **Cursor** | folder path, or the `.code-workspace` **file** for multi-root | chats keyed to a workspace identity in a global index + per-workspace storage | Agents Window reads transcripts from disk; rename/move creates a new identity | `.code-workspace` (a set of folders) |
| **Aider** | git root (or launch directory outside a repo) | one append-only `.aider.chat.history.md` per repo, all sessions in it; no global index | `--restore-chat-history` (whole file) | `--subtree-only` |
| **Pi** | exact working directory, recorded on the session and never changed | sessions grouped by directory under `~/.pi/agent/sessions/` | `--continue` current dir; `--resume` can open any dir, runs in the session's recorded dir; missing dir → continue here / fork here / cancel | extension (`pi-workspaces`): named set of roots, one active |

What we take:

- **opencode / Aider**: the project root is the git worktree root, so launching
  from `src/` still lands in the project instead of creating a second history
  folder (Claude's exact-cwd split is a known annoyance).
- **opencode**: keep both `directory` (the launch cwd, may be a subdirectory)
  and `path` (relative to the project) on the session.
- **Claude / Pi**: `--continue` is project-scoped; the picker can widen to the
  repository's worktrees and then to every project.
- **Pi**: if the recorded directory disappeared, ask *continue here / fork here
  / cancel*; never silently run in the wrong tree.
- **Cursor**: a global index (registry) plus per-project content, so listing
  projects never scans every state directory.
- **Pi**: the footer shows folder/session/model/context/cost, not just a spinner.

What we deliberately do differently:

- **Content isolation**: one state directory and one daemon per project
  (tokens, sqlite, uploads, relay identity). opencode/Cursor use one global
  database; we prefer crash/token isolation. The registry hides the extra
  process/port from the user.
- **V1 is single-root.** A project is one root; extra roots are a later,
  explicit feature (a named workspace with `roots[]`), not an implicit
  `--add-dir` that silently widens the file boundary.

## The model

**A project is a working tree.** The project root is the git worktree root when
the directory is inside a repository, otherwise `realpath(cwd)`.

```
launch cwd     /Users/example/code/nini/src     (subdirectory is allowed)
project root   /Users/example/code/nini         (git worktree root, else cwd)
project id     sha256(project root)[:12]      e.g. 3f9c2a1b7d40
project name   basename(root) + short id      e.g. nini-3f9c2a1b
state dir      ~/.nini/projects/<id>/         token, nini.db, uploads/, IDENTITY.md …
registry       ~/.nini/projects.json          path → {id, name, port, last_used,
                                               git_common_dir, remote}
daemon         nini serve --workspace <root> --port <recorded port>
                 with NINI_HOME=~/.nini/projects/<id>
session        directory = launch cwd, path = relative to root
file API/PTY   rooted at <root>; a session cwd may be any subdirectory of it
```

Rules:

1. **Root decides the project.** `nini` resolves `git rev-parse --show-toplevel`
   first, then `realpath(cwd)`. Two shells in the same repo share a project;
   two worktrees are two projects.
2. **The session remembers where it started.** `directory` is the launch cwd
   (may be `src/api`), `path` is relative to the root; `--continue` picks the
   most recent session of the **project**, not of the exact subdirectory.
3. **No silent cross-project attach.** If the daemon on 4096 belongs to another
   project, start/attach this project on its own port.
4. **One daemon per project.** Ports are recorded; if the recorded port is
   taken, allocate the next free port and update the registry. Two terminals in
   two projects run at the same time; they never share sqlite or tokens.
5. **Sessions never cross the root.** A session's `cwd` may be a subdirectory
   of the project root; it cannot point outside it. The file API resolves and
   confines to the root (existing 403 behaviour).
6. **The UI always shows the mapping.** Status bar: `project · /abs/path`.
   The picker lists projects with path, running state and port; switching
   starts/attaches, it never rewrites the current project.
7. **Missing directory is a decision, not a guess.** If a project path no
   longer exists: `c` continue in the current directory, `f` fork the session
   into it, `Esc` cancel. Nothing is rewritten silently.

## Lifecycle

```
nini (no subcommand)
  cwd  = realpath(getcwd())
  root = git_toplevel(cwd) or cwd          # worktree root when inside a repo
  entry = registry.find(root)
  if entry is None:
      id = sha256(root)[:12]
      create ~/.nini/projects/<id>/ (0700, token 0600)
      entry = registry.add(root, id, name=basename+short, port=free_port(),
                           git_common_dir, remote)
  if daemon(entry.port) is healthy and its /api/info.workspace == root:
      attach
  else:
      start `nini serve --workspace root --port entry.port` detached
        (NINI_HOME=~/.nini/projects/<id>)
      wait for /health, attach
  session.directory = cwd; session.path = relpath(cwd, root)
  TUI shows entry.name + root
```

Resume:

- `nini --continue` → the newest session whose `project_id` is this project,
  regardless of the subdirectory it started in.
- `nini --resume` → picker: current project first, then the repository's other
  worktrees (`git_common_dir`), then every project on the machine. Selecting a
  session from another project runs it in that project's root; it never copies
  the session into the current one unless the user asks to fork.
- A session whose `directory` is missing triggers the continue/fork/cancel
  choice described above.

- `nini serve --workspace X` remains the explicit form; it registers `X` as a
  project if it is not already registered.
- `nini status` / `doctor` / `ls` resolve the same way. `--project <name|id>`
  targets another project without changing cwd.
- The registry write takes an exclusive `flock` (`.nini/projects.lock`), so two
  cold starts in the same directory produce one daemon.
- The daemon pid/token/log live in the project state dir, not in a global
  `~/.nini` root.

## Ports

- First project: `4096` if free.
- Others: the lowest free port in `4096–4200`; record it.
- A recorded port that is occupied by a foreign process is never reused: pick
  the next free port, update the registry, and report the change.
- The port is an implementation detail; clients use the registry, not a
  hard-coded 4096.

## Legacy state

Existing installs have `~/.nini/workspaces/<name>/` and a daemon started with
`--workspace <path>` but no recorded path.

- On first run, if a legacy workspace's `/api/info.workspace` answers and
  equals the current cwd, adopt it as the project for that path (reuse its
  token/db; write the path into its metadata).
- Legacy workspaces that cannot be tied to a path stay listed as **unbound**;
  the switcher lets the user bind one to a directory explicitly. Nini never
  guesses by name.
- `default` is not special after migration; it is just a legacy name.

## Session lists and the timeline

A project owns its sessions, but the user thinks in one history. Every client
shows the same shape:

```
今天
  10:32  33 TUI 进场动画            nini
  09:58  1 App 删除会话确认          nini
昨天
  18:40  2 Web 删除会话确认          web
2026-12-01
  16:11  N93 Web 队列与插队          nini
```

- **Scope**: TUI's session switcher lists **all local projects** by default
  (`全部项目`), with a filter for the current project. Web/App list every
  session of the daemon they are connected to; a global view needs the
  aggregate endpoint below.
- **Groups**: local calendar day — `今天`, `昨天`, then `YYYY-MM-DD`. A group
  header is sticky while its rows are on screen; empty days are omitted.
- **Paging**: 30 rows per page, keyset cursor (`updated_at DESC, id DESC`,
  project id as the final tie-breaker). Scrolling to the end (or pulling down)
  requests the next page; the list never duplicates a row and keeps the
  reading position. `has_more=false` ends the list; a failure shows an inline
  retry row, not a blank screen.
- **Order**: newest first across projects; a session's `updated_at` decides its
  day, not its project.
- **Cross-project open (TUI, local)**: selecting a session from another project
  attaches/starts that project's daemon and opens the session; the top bar
  updates to the new project. The current project's client is replaced, not
  duplicated.
- **Cross-project open (Web/App)**: the list can show the row with its project
  badge, but opening it requires switching the connection to that project's
  daemon. Until a daemon-side proxy exists, the UI must say so instead of
  failing silently.

### Aggregate endpoint (later step)

`GET /api/sessions/all?limit=30&before=<cursor>&project=<id>` on a local daemon
reads the registry and each project's sqlite **read-only**, merges the rows and
returns the same cursor + items with a `project` object per row. It never starts
another daemon and never exposes paths outside the registry. This is what makes
"all sessions" available to Web/App without merging databases.

Security: the registry is the only source of database paths; opens use
`mode=ro`; a missing/locked database is skipped with a warning; the endpoint is
behind the normal token and is local-only (relay clients see the daemon they
are connected to).

## UI contract

| Surface | Shows | On mismatch |
| --- | --- | --- |
| TUI status bar | `project · /abs/path` | never attaches silently; the path is the project's path |
| TUI footer | session title · model · queue · turn status (`● 调用 bash · 12s`) | one line, dim when idle |
| TUI switcher (`Ctrl+X p` / `/project`) | name, path, running/port, last used | Enter attaches; `n` creates a project for a typed path |
| `--resume` picker | current project → repo worktrees → all projects | selecting another project runs it in that project's root |
| Missing directory | continue here / fork here / cancel | no silent rewrite |
| Web connect | a service URL + token | a project is a daemon; the connect page lists local projects when it can |
| Mobile | same as web | no implicit switch |
| Errors | "daemon on :4096 belongs to /other; using project /this on :4097" | actionable, never a silent wrong tree |

The TUI must not display the daemon's `--workspace` as if it were the user's
cwd unless they are the same string.

## Security

- The registry stores paths, ids, ports and names only — no secrets.
- Tokens stay in each project's state dir (0600); one project's token cannot
  read another project's files.
- The file API and PTY are rooted at the project path; `resolve()` rejects
  escapes with 403 (unchanged).
- Deleting a project removes the registry entry and its state dir only after an
  explicit confirmation; user files are never touched.

## Non-goals

- One session spanning multiple roots. Use a project per root.
- An OS sandbox. `bash` still runs with the user's permissions.
- Syncing project state between machines. The relay forwards one daemon at a
  time; each project pairs separately.

## Migration plan

1. Registry + git-root detection (`git rev-parse --show-toplevel`, fallback
   `realpath(cwd)`) + per-project daemon start/attach (keeps
   `nini serve --workspace` working).
2. Sessions get `project_id` and `path` (relative to the root), with a backfill
   from `cwd` + the registry; `--continue` becomes project-scoped.
3. TUI status bar/footer reads the project; add `/project` and the resume
   picker (current project → worktrees → all projects).
4. Legacy adoption (reuse a running daemon whose workspace equals the root).
5. Web/mobile project picker (optional; they already connect to a URL).
6. Remove the global `service_url = 4096` assumption from the CLI; keep it as
   the default for the first project.

## Implementation status (2026-12-03)

**Retired by N122.** Steps **1** (registry + git-root detection + per-project
daemon start/attach) and **4** (legacy adoption) existed in `apps/nini-cli` and
are now behind `NINI_PROJECTS=1`; the default path is one host
([Retirement](#retirement-2026-12-03-n122)). Steps 2 (session `project_id` /
project-scoped `--continue`) and 3 (project picker / `Ctrl+X p`) remain core/UI
work, now built on the single DB instead of per-project daemons.

### Module map

| File | Role |
| --- | --- |
| `nini_cli/projects.py` | **single host**: `host_home` / `host_token` / `host_workspace` / `host_target`, DB `projects` rows read-only; plus the retired N96 code (root resolution, `Registry`, port allocation, adoption, attach-or-start) reachable only with `NINI_PROJECTS=1` |
| `nini_cli/service_boot.py` | `ensure_service` probes the one endpoint, starts `nini serve` once; `last_target()` carries the cwd's project context into the TUI; project mode branch kept for the rollback switch |
| `nini_cli/cli_util.py` | `client_for` / `service_token` / `token_path` all read the host token and endpoint (project mode consults the project daemon) |
| `nini_cli/commands/serve.py` | `nini serve --workspace X` starts the single host with the host `NINI_HOME` on 4096; project mode registers a project instead |
| `nini_cli/app.py` | `--project <name\|id>` (display/default project only); `nini` passes the resolved `service_url` / project label / root into the TUI |
| `nini_cli/tui/{app,widgets}.py` | status bar renders `project · /abs/root`; the project root wins over the daemon's `--workspace` |
| `nini_cli/config.py` | `service_url_explicit` records whether the URL came from the env or `config.toml` (explicit URL always wins) |

### Registry format

`~/.nini/projects.json` (0600, written atomically under `flock` on
`~/.nini/projects.lock`) is a flat `path -> entry` map:

```json
{
  "/Users/example/nini": {
    "id": "6a44f17c06be",
    "name": "nini-6a44f17c",
    "path": "/Users/example/nini",
    "port": 4096,
    "last_used": "2026-12-03T07:22:41Z",
    "git_common_dir": "/Users/example/nini/.git",
    "remote": "git@github.com:flygpt-cc/Nini.git",
    "state_dir": "/Users/example/.nini/workspaces/default"
  }
}
```

`state_dir` is present **only** for an adopted legacy daemon. Its absence means
`~/.nini/projects/<id>`; keeping it explicit is what lets adoption reuse the
existing token/database instead of rebuilding a state directory.

### Legacy project mode (opt-in rollback)

Project mode is **off by default**; it is on only when **all** of these hold:

* `NINI_PROJECTS` is truthy (`1` / `true` / `yes` / `on`);
* `NINI_HOME` is not set (a pinned home keeps the single-host behaviour — the
  daemon itself runs this way, so the CLI never fights the child it spawned);
* no explicit URL: `NINI_SERVICE_URL` unset and `service_url` absent from
  `config.toml` (`Config.service_url_explicit`).

Anything else is the single-host path described in
[Retirement](#retirement-2026-12-03-n122) (relay / desktop clients pass an
explicit URL and are unaffected).

Resolution order for every command in this mode (`status` / `doctor` / `ls` /
`run` / …):

1. `--project <name|id>` (root callback, does not touch cwd);
2. registry entry whose `path` equals `git rev-parse --show-toplevel` (else
   `realpath(cwd)`);
3. a running legacy daemon whose `/api/info.workspace` equals that root — read
   only for `status`/`doctor`, adopted (registry write) when a command may start;
4. otherwise start the project's daemon on its recorded port (or the next free
   port in 4096–4200 when the recorded one is taken by a foreign process).

Concurrency: registry mutations take the flock; two shells racing in the same
project additionally serialise on `<state dir>/service.lock` and re-probe after
acquiring it, so a cold start produces one daemon.

`--no-auto-start` / `NINI_NO_AUTO_START` resolve the target but never probe-start
or spawn; the command reports its own connection/auth error.

### Evidence (2026-12-03, N96 — kept for the rollback path)

The block below is the **legacy** behaviour, reproducible only with
`NINI_PROJECTS=1`. It is kept as the reference for the rollback switch.

```
$ cd /tmp/proj-a/src/api && NINI_PROJECTS=1 nini serve --detach
✓ nini-service started — pid 60614, http://127.0.0.1:4097
  token: /Users/example/.nini/projects/8f6fb454c553/token
$ cd /tmp/proj-b && nini serve --detach
✓ nini-service started — pid 61943, http://127.0.0.1:4098
$ (cd /tmp/proj-a/src/api && nini status)   → project proj-a-8f6fb454 · /private/tmp/proj-a · :4097
$ (cd /tmp/proj-b && nini status)           → project proj-b-df4ac81e · /private/tmp/proj-b · :4098
$ curl -H "Authorization: Bearer <proj-a token>" :4097/api/info → "workspace": "/private/tmp/proj-a"
$ curl -H "Authorization: Bearer <proj-b token>" :4098/api/info → "workspace": "/private/tmp/proj-b"
```

Legacy adoption against a live 4096 daemon (`workspace=/Users/example/nini`,
state `~/.nini/workspaces/default`):

```
$ nini ls --limit 1
· reusing the running nini-service: adopted legacy daemon on :4096 (/Users/example/.nini/workspaces/default)
ses_001a23a8  New session  idle  108  ...
```

`sha256(token)` and `sha256(nini.db)` were identical before and after;
`~/.nini/projects/6a44f17c06be` was **not** created.

TUI screenshots (SVG/PNG) live in `apps/nini-cli/screenshots/projects-tui-{a,b}.*`;
the top bar shows `proj-a-8f6fb454 · /private/tmp/proj-a` and
`proj-b-df4ac81e · /private/tmp/proj-b` respectively.

Tests: `apps/nini-cli/tests/test_projects.py` (24 cases, all with
`NINI_PROJECTS=1`) covers subdir→root, separate worktrees, non-git `realpath`,
private/atomic/locked registry, concurrent registration, port allocation/skip,
attach-vs-foreign-port, adoption (token/db untouched), `--no-auto-start`,
`--project`, `nini serve` registration, TUI URL plumbing and the `project ·
root` status bar. `apps/nini-cli/tests/test_single_host.py` (14 cases) covers
the default single-host path: opt-in switch, same URL/token from two cwds, no
registry/projects-dir writes, silent reuse, one cold start with the registry
workspace, token selection, `nini serve`, TUI plumbing and the session cwd. The
full CLI suite is **630 passed**.

### Follow-ups

- `session.project_id` + `path`, project-scoped `--continue` (step 2).
- `Ctrl+X p` / `/project` switcher and the resume picker (step 3).
- Unbound legacy workspaces (`~/.nini/workspaces/<name>` not tied to a root) stay
  listed by `nini workspace`; binding one to a directory is manual for now.
- Uninstall/delete: removing a project must ask before touching its state dir
  (not implemented; the CLI never deletes state today).
- Status/doctor of a project that has never started still show the default
  endpoint (4096); if another project's daemon lives there the command reports an
  honest 401 instead of a "this project is not running" message. It never shows
  the other project's data; a project-labelled "not started" state is follow-up.
