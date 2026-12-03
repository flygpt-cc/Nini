# Projects and filespace mapping

Status: design, 2026-12-03. Replaces the implicit "one global daemon owns one
directory" behaviour that made `nini` show the same path from every shell.

## The problem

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
