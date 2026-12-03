# Desktop: host or client?

Status: design, 2026-12-03. Resolves the identity problem in the macOS/Windows
shell. The desktop is the only surface that today **always starts a local
daemon** even when the user only wants to watch a remote machine; that makes it
both a host and a client at once, and neither role is explicit.

## Two roles, never mixed in one window

| | **Host window** | **Client window** |
| --- | --- | --- |
| What it is | the agent runs on this machine | a console for an agent running elsewhere |
| Owns a daemon | yes, one project | no |
| Connects to | `127.0.0.1:<project port>` | URL + token, or relay pairing code |
| Title / badge | `本机 · <project> · :port` | `远程 · <machine>` |
| Tray service controls | start / stop / restart / logs | hidden (nothing local to control) |
| Closing the window | asks keep-in-tray or stop the daemon | just closes the socket |
| Deep link `nini://pair` | never | opens/updates a client window |
| Connect page | diagnostics: project, port, token, relay | the primary screen |

A window's mode is fixed at creation. There is no "switch this window to
remote"; the action creates the other kind of window. That is the whole fix:
the user never has to guess which role the window is playing.

## Launch

First launch (no recent state) shows a **start screen**, not an empty console:

```
┌ Nini ───────────────────────────────────────────┐
│  打开本机项目…        /Users/example/code/nini     │
│  最近：nini (/Users/example/nini) · web (/Users/…) │
│                                                 │
│  连接远程…            URL + token / 配对码        │
│  最近：mac-mini · relay.flygpt.cc                │
└─────────────────────────────────────────────────┘
```

- `打开本机项目…` → directory picker → **host window** (project is the git
  worktree root; same registry as the CLI, same per-project port/state).
- `连接远程…` → client window, connect page in "remote" mode.
- Recent entries are stored per kind (`desktop-recent.json`), never mixed.
- A normal launch with a remembered project opens its host window; with no
  project, the start screen.

## Host windows and projects

The host uses the same project model as the CLI (`docs/PROJECTS.md`):

- project = git worktree root (fallback the chosen directory);
- state under `~/.nini/projects/<id>/`, port recorded in the registry;
- if the project's daemon is already running (started by `nini` in a terminal),
  the host **adopts** it instead of starting a second one;
- two host windows on the same project share one daemon; closing one does not
  stop it while the other is open;
- the tray lists host projects (`project · :port · running/idle`) and offers
  `打开项目…`, `连接远程…`, `打开日志`.

## Client windows

- Created by `连接远程…`, a `nini://pair?…` deep link, or "在新窗口打开" when
  a host window's connect page is pointed at a remote URL.
- The shell does not call `nini serve`, does not read/create `NINI_HOME`, and
  does not show service controls.
- The web console is loaded with `?mode=client`; the connect page is the home
  screen. A client window remembers its last remote (URL/token or relay code,
  token in the OS keychain when available).
- Relay: each client window pairs independently; the project/daemon on the
  other side owns the session state.

## What the web console must show

- A small badge in the top bar: `本机` (with project name) or `远程` (with
  machine name). Tapping opens the connection details sheet.
- Host: the connection details include the project path, port, token (masked),
  relay status, and "在本机终端打开" (`nini --project <id>`).
- Client: no "start/stop local service"; "断开" closes the connection and
  returns to the connect page.
- The connect page never silently points a host window at a remote URL: it
  offers "在新窗口作为客户端打开" or "停止本机服务并切换" (with confirmation).

## Lifecycle

- Last host window closed: ask `保持后台运行` / `停止服务` / `取消`. Default
  keep-in-tray (the agent may be mid-turn).
- App quit: stop only daemons the desktop started; adopted daemons (started by
  the CLI) keep running.
- Single instance: a second launch focuses the matching host project or opens
  the start screen; never starts a duplicate daemon.
- Deep links: `nini://pair` → client window; `nini://project?path=…` → host
  window for that project.

## Non-goals

- Switching a window's role in place.
- Starting a daemon for a remote machine.
- Managing workspaces as a second, parallel concept: the project registry is
  the source of truth; legacy workspaces are adopted (docs/PROJECTS.md).
- A team/account model. One OS user, many projects, many remotes.

## Migration

1. Web: accept `?mode=host|client`, render the badge, hide host-only controls.
2. Shell: add `mode` to window state; client windows skip `service.start`;
   start screen; tray items for both kinds.
3. Host: switch to the project registry (per-project port/state) and adopt a
   running daemon instead of owning a global `NINI_HOME`.
4. Deep links and recent lists.
5. Tests: one host + one client window share nothing; closing a client never
   stops a service; second launch focuses; adopted daemon survives app quit.
