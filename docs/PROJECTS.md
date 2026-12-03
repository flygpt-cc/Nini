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

## The model

**A project is a directory.** One canonical absolute path maps to exactly one
project id, one state directory and (when running) one daemon.

```
project path   /Users/example/code/nini          (realpath, no trailing slash)
project id     sha256(path)[:12]                e.g. 3f9c2a1b7d40
project name   basename(path) + short id        e.g. nini-3f9c2a1b
state dir      ~/.nini/projects/<id>/           token, nini.db, uploads/, IDENTITY.md …
registry       ~/.nini/projects.json            path → {id, name, port, last_used}
daemon         nini serve --workspace <path> --port <recorded port>
                 with NINI_HOME=~/.nini/projects/<id>
session.cwd    defaults to <path>; file API and PTY are rooted at <path>
```

Rules:

1. **cwd decides the project.** `nini` resolves the current directory with
   `realpath`, never the parent and never "whatever daemon is running".
2. **No silent cross-project attach.** If the daemon on 4096 belongs to another
   project, start/attach the project for this cwd on its own port instead.
3. **One daemon per project.** Ports are recorded; if the recorded port is
   taken, allocate the next free port and update the registry. Two terminals in
   two projects can run at the same time; they never share sqlite or tokens.
4. **Sessions never cross the root.** A session's `cwd` may be a subdirectory
   of the project path; it cannot point outside it. The file API resolves and
   confines to the project root (existing 403 behaviour).
5. **The UI always shows the mapping.** Status bar: `project · /abs/path`.
   A switcher lists projects with path, running state and port; switching
   starts/attaches, it does not rewrite the current project.

## Lifecycle

```
nini (no subcommand)
  cwd = realpath(getcwd())
  entry = registry.find(cwd)
  if entry is None:
      id = sha256(cwd)[:12]
      create ~/.nini/projects/<id>/ (0700, token 0600)
      entry = registry.add(cwd, id, name=basename+short, port=free_port())
  if daemon(entry.port) is healthy and its /api/info.workspace == cwd:
      attach
  else:
      start `nini serve --workspace cwd --port entry.port` detached
        (NINI_HOME=~/.nini/projects/<id>)
      wait for /health, attach
  TUI shows entry.name + cwd
```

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

| Surface | Shows | On cwd mismatch |
| --- | --- | --- |
| TUI status bar | `project · /abs/path` | never attaches silently; the path is the project's path |
| TUI switcher (`Ctrl+X p` / `/project`) | name, path, running/port, last used | Enter attaches; `n` creates a project for a typed path |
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

1. Registry + `realpath(cwd)` resolution + per-project daemon start/attach
   (keeps `nini serve --workspace` working).
2. TUI status bar reads the project path; add the switcher.
3. Legacy adoption (reuse a running daemon whose workspace equals the cwd).
4. Web/mobile project picker (optional; they already connect to a URL).
5. Remove the global `service_url = 4096` assumption from the CLI; keep it as
   the default for the first project.
