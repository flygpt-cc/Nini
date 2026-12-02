# nini-service

The daemon: single source of truth for sessions, messages, events, files and PTYs.
It speaks the frozen contract in
`docs/nini/protocol/20261202-nini-contract-v1.md` (v1.1) over REST and WebSocket.

```bash
uv run python -m nini_service --port 4096            # loopback only
uv run python -m nini_service --host 0.0.0.0 --port 4096   # prints a warning + token URL
```

`--workspace` scopes the file API and PTYs (default: cwd). `--home` moves the
state dir (default `~/.nini`). `NINI_HOME`, `NINI_WORKSPACE`, `NINI_NO_WATCH` and
`NINI_RUNTIME=stub` are the environment equivalents.

## Auth

First start writes `~/.nini/token` (32 random bytes, urlsafe, mode 0600). The file
is re-read when it changes, so a rotated token takes effect without a restart.

- `Authorization: Bearer <token>` or `?token=<token>`
- `/health` is the only unauthenticated route
- failures are `401 {"code":"unauthorized","message":...}`; a WS handshake without
  a valid token is rejected before `accept`

## REST

| method | path | body / query | response |
| --- | --- | --- | --- |
| GET | `/health` | – | `{ok,name,version}` |
| GET | `/api/info` | – | `{server_id,name,version,protocol,workspace,capabilities,runtime}` |
| GET | `/api/sessions` | `limit=50` | `{items: Session[]}` |
| POST | `/api/sessions` | `{title?,cwd?,model?}` | `201 Session` |
| GET | `/api/sessions/{id}` | – | `Session` |
| DELETE | `/api/sessions/{id}` | – | `{ok,session_id}` |
| GET | `/api/sessions/{id}/messages` | `limit=200` | `{items: Message[]}` (with `parts`) |
| GET | `/api/sessions/{id}/snapshot` | – | `{session, messages, last_seq}` |
| POST | `/api/sessions/{id}/prompt` | `{text,attachments?}` | `{session,message_id}` |
| POST | `/api/sessions/{id}/abort` | – | `{ok,session_id}` |
| POST | `/api/permissions/{id}` | `{decision:"allow"\|"deny", by?}` | `{ok,request_id,decision}` |
| GET | `/api/files/tree` | `path=.&depth=2` | `{path, children\|entries: FileNode[]}` |
| GET | `/api/files/content` | `path=` | `{path,content,hash,size}` |
| PUT | `/api/files/content` | `{path,content,expected_hash?}` | `{path,hash,size,created}` |
| GET | `/api/files/diff` | `path=` | `{path,diff,is_git}` |
| POST | `/api/pty` | `{cwd?,cols,rows}` | `{pty_id,pid,cwd,cols,rows}` |
| WS | `/api/pty/{id}` | – | text = bytes, JSON = control |
| WS | `/ws` | `since=<seq>&token=` | event stream |

Errors are always `{"code": "...", "message": "..."}` with 401 / 403 / 404 / 409 /
422. Path traversal (including symlinks) is 403; a stale `expected_hash` is 409
with `details.current_hash`; non-UTF-8 or oversized files are 422.

## WebSocket

```
server.hello  ->  replay(seq > since)  ->  live
```

- `since` is the last applied `seq`; `0` means "everything still on disk".
- Backlog over 5000 events is replaced by one `resync.required`; the client then
  calls `/snapshot` and reconnects with the returned `last_seq`.
- Client frames: `{"type":"ping"}` → `{"type":"pong","seq":n}`;
  `{"type":"prompt","session":...,"text":...}` (REST equivalent, answered with an
  `ack` event carrying `message_id`).
- `server.heartbeat` every 30 s (`--heartbeat`), `seq` = current maximum.
- A client that stops reading is disconnected (bounded per-subscriber queue),
  never awaited by the publisher.

`/api/pty/{id}` sends raw output as text frames and accepts input text frames;
`{"resize":{"cols":n,"rows":m}}` is the only control frame (plus `{"type":"ping"}`).
PTY output is also mirrored into the event stream as `pty.data` (base64) so a
`/ws`-only client renders the terminal; child exit is `pty.exit` with `code`.

## Runtime seam

`create_app()` resolves the engine in this order:

1. `NINI_RUNTIME=stub` → `nini_service.runtime_stub.MemoryRuntime`
2. `from nini_core.api import SqliteRuntime` → core (`/api/info` says
   `"runtime":"nini_core"`). Its constructor kwargs are filtered by signature.
3. anything missing → the stub, with a warning log.

When core is present, **core owns the event bus**: `/ws` reads `runtime.replay()`
/ `runtime.subscribe()` / `runtime.latest_seq`, and PTY/file events are published
through `runtime.bus.publish()` so there is exactly one `seq` space and one
database. With the stub, the service keeps an equivalent local log in
`~/.nini/service-events.db` (separate file on purpose: core's `events` table has a
different schema) and relays stub events into it.

`GET /api/sessions/{id}/snapshot` reads `last_seq` **before** the state so a
client that reconnects with `?since=last_seq` can only see duplicates (dedupe by
seq), never a gap. If the runtime exposes `snapshot()` it is used, otherwise the
service falls back to `get_session + list_messages`. `last_seq` is always the
service's wire sequence, even if core returns its own.

## Tests

```bash
uv run pytest apps/nini-service -q
bash scripts/smoke_service.sh        # real daemon on :4096, falls back to a free port
```

`tests/test_core_integration.py` runs against the real `nini_core.api.SqliteRuntime`
(echo provider, no network); the rest of the suite uses the in-repo stub so it
runs in milliseconds. `scripts/ws_probe.py` is the tiny WS listener the smoke
script uses.
