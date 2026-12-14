# nini-service

The daemon: single source of truth for sessions, messages, events, files and PTYs.
It speaks the frozen contract in
`docs/nini/protocol/20261202-nini-contract-v1.md` (v1.1) over REST and WebSocket.

```bash
uv run python -m nini_service --port 4096            # loopback only
uv run python -m nini_service --host 0.0.0.0 --port 4096   # prints a warning + token URL
```

`--workspace` scopes the file API and PTYs (default: cwd). `--home` moves the
state dir (default `~/.nini`). `NINI_HOME`, `NINI_WORKSPACE`, `NINI_NO_WATCH`,
`NINI_WATCH_SUBDIRS` and `NINI_RUNTIME=stub` are the environment equivalents.

## Auth

First start writes `~/.nini/token` (32 random bytes, urlsafe, mode 0600). The file
is re-read when it changes, so a rotated token takes effect without a restart.

- `Authorization: Bearer <token>` or `?token=<token>`
- `/health` is the only unauthenticated route
- failures are `401 {"code":"unauthorized","message":...}`; a WS handshake without
  a valid token is rejected before `accept`

## REST

| method | path                          | body / query                      | response                                                           |
| ------ | ----------------------------- | --------------------------------- | ------------------------------------------------------------------ |
| GET    | `/health`                     | –                                 | `{ok,name,version}`                                                |
| GET    | `/api/info`                   | –                                 | `{server_id,name,version,protocol,workspace,capabilities,runtime}` |
| GET    | `/api/sessions`               | `limit=50`                        | `{items: Session[]}`                                               |
| POST   | `/api/sessions`               | `{title?,cwd?,model?}`            | `201 Session`                                                      |
| GET    | `/api/sessions/{id}`          | –                                 | `Session`                                                          |
| DELETE | `/api/sessions/{id}`          | –                                 | `{ok,session_id}`                                                  |
| GET    | `/api/sessions/{id}/messages` | `limit=200`                       | `{items: Message[]}` (with `parts`)                                |
| GET    | `/api/sessions/{id}/snapshot` | –                                 | `{session, messages, last_seq}`                                    |
| GET    | `/api/search`                 | `q=` (required), `limit=20` (max 50) | `{items:[{sessionId,messageId,snippet,score}],hasMore,degraded}` (own history only; like fallback sets `degraded`) |
| POST   | `/api/sessions/{id}/prompt`   | `{text,attachments?,client_request_id?}` | `{session,message_id}` (same id for a replayed `client_request_id`) |
| POST   | `/api/sessions/{id}/abort`    | –                                 | `{ok,session_id,aborted}` (`aborted:false` ⇒ nothing was running, no event) |
| POST   | `/api/permissions/{id}`       | `{decision:"allow"\|"deny", by?}` | `{ok,request_id,decision,status,by}` (the *effective* state) |
| GET    | `/api/files/tree`             | `path=.&depth=2`                  | `{path, children\|entries: FileNode[]}`                            |
| GET    | `/api/files/content`          | `path=`                           | `{path,content,hash,size}`                                         |
| PUT    | `/api/files/content`          | `{path,content,expected_hash?}`   | `{path,hash,size,created}`                                         |
| GET    | `/api/files/diff`             | `path=`                           | `{path,diff,is_git}`                                               |
| POST   | `/api/pty`                    | `{cwd?,cols,rows}`                | `{pty_id,pid,cwd,cols,rows}`                                       |
| POST   | `/api/relay/pair`             | `{ttl?, single_use?}`             | `{code,id,created_at,expires_at,relay_url,machine_id,single_use}`   |
| POST   | `/api/relay/rotate-key`       | –                                 | `{machine_key, rotated_at}`                                        |
| GET    | `/api/relay/status`           | –                                 | `{enabled,connected,relay_url,machine_id,paired_clients,pairings,source,default_url}` |
| WS     | `/api/pty/{id}`               | –                                 | text = bytes, JSON = control                                       |
| WS     | `/ws`                         | `since=<seq>&token=`              | event stream                                                       |

Errors are always `{"code": "...", "message": "..."}` with 401 / 403 / 404 / 409 / 422. Path traversal (including symlinks) is 403; a stale `expected_hash` is 409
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
- `server.heartbeat` every 30 s (`--heartbeat`), `seq` = current maximum. When
  the file watcher had to drop events, the beat carries an additive
  `file_events_dropped` (cumulative) — see [File watcher](#file-watcher).
- A client that stops reading is disconnected (bounded per-subscriber queue),
  never awaited by the publisher.

`/api/pty/{id}` sends raw output as text frames and accepts input text frames;
`{"resize":{"cols":n,"rows":m}}` is the only control frame (plus `{"type":"ping"}`).
PTY output is also mirrored into the event stream as `pty.data` (base64) so a
`/ws`-only client renders the terminal; child exit is `pty.exit` with `code`.

## File watcher

`file.changed` is a **"the tree may have changed"** signal, not a path-by-path
delta. Three layers keep a build that touches thousands of files from turning
into thousands of events:

| layer | behaviour |
| --- | --- |
| ignored directories | `.git`, `node_modules`, `.venv`, `__pycache__`, `Library`, `.nini`, `dist`, `target`, `.pytest_cache`, `.ruff_cache`, `.expo` never produce events |
| `$HOME` guard | a workspace that *is* `$HOME` is not watched at all (one warning); only `NINI_WATCH_SUBDIRS=src,packages` (relative, comma-separated) is watched |
| same-path merge | changes to one path within 1 s become a single `file.changed`; the first kind wins and `deleted` always wins |
| rate limit | at most 20 `file.changed` per rolling second; the rest are dropped and counted |

**Clients must treat `file.changed` as "re-read the tree", never as an
incremental delete/apply.** Events for one path can be merged and events can be
dropped under load, so a client that applied per-path deltas would miss changes
after a drop. The web client's `fileVersion + 1` (full tree refresh) is the
behaviour this depends on.

Drops are not silent: `server.heartbeat` carries an additive
`file_events_dropped` (cumulative, allowed by contract §7 — no new event type, no
extra persisted event), and one extra heartbeat is sent as soon as a drop burst
has been quiet for 1 s, so the counter does not wait for the 30 s timer.

`seq` is unaffected: coalescing happens *before* `stream.publish`, so every
published event still takes the bus's next `seq`, in order, **with no gaps**, and
`file.changed` stays a durable (non-ephemeral) event. Dropped changes never had a
`seq` assigned.

5,000 writes into one directory, same machine (`tests/test_watch_burst.py`
re-measures this in CI):

| | `file.changed` | duplicate (path, kind) | peak |
| --- | --- | --- | --- |
| before (200 ms debounce only) | 5,030 | 3 | 3,123/s |
| after (merge + 20/s + drop counter) | 40–80 (≈20 × write seconds) | 0 | 20/s |

Every write is either published or counted as dropped (one run: 60 published +
4,941 dropped = 5,001 = 5,000 files + the `src/` directory), and the dropped
total rides on the next heartbeat (`file_events_dropped`), so the client still
knows the tree changed and how noisy it was.

## WS RPC (contract §15)

A remote client that cannot reach REST (relay mode) does its writes on the same
socket:

```jsonc
// client -> daemon
{"type":"rpc","id":"<uuid>","method":"POST","path":"/api/sessions/ses_1/prompt","body":{"text":"hi"}}
// daemon -> client
{"type":"rpc.result","id":"<uuid>","status":200,"body":{"session":"...","message_id":"..."}}
```

- The frame is dispatched into **this app's own ASGI stack** (`nini_service/rpc.py`),
  with the daemon token attached, so validation/auth/error mapping are the REST
  ones. No loopback socket is opened and no second API exists.
- `path` must start with `/api/`; `/api/pty` (and below) is 403 — PTY keeps its
  own duplex websocket. `method` ∈ GET/POST/PUT/PATCH/DELETE/HEAD.
- `body` is capped at **8 MiB − 8 KiB** (8,380,416 bytes); over that the answer is
  `status: 413`. The 8 KiB slack covers the RPC envelope, so a body at exactly
  the limit still fits inside the relay's 16 MiB bridged-payload cap instead of
  being killed with close `1009`. The relay cap is also sized for the other
  direction: a 10 MiB `files.raw` result arrives as `rpc.result` with its base64
  payload (~13.98 MiB), which must fit or one media preview would drop every
  channel on the machine (T1003).
- The status is the REST status: `201` create, `404` unknown, `409` stale
  `expected_hash`, `422` validation, `502/503` relay problems.
- Events do **not** travel as RPC results: `part.delta`, `message.completed` etc.
  keep streaming as normal event envelopes on the same socket.

## Relay (contract §14)

The daemon dials **out** to `nini-relay`, so users behind NAT are reachable.

- Config is env first (`NINI_RELAY_URL`, `NINI_MACHINE_ID`, `NINI_MACHINE_KEY`,
  `NINI_RELAY_ENABLED`), then `~/.nini/machine.json`. On first start the file is
  created with a stable `machine_id` (`<hostname>-<6 chars>`) and a 32-byte
  urlsafe `machine_key`, mode 0600.
- **The relay is on by default**: with no env and no `relay_url` in the file the
  daemon dials the official relay, `wss://relay.flygpt.cc` (`/v1/agent`). The
  default URL is *not* written to `machine.json`, so a later official-domain
  move needs no migration and self-hosting leaves no stale URL behind.
- Turn it off with `NINI_RELAY_URL=off` (also `none` / `disabled` / empty),
  `NINI_RELAY_ENABLED=0|false|no`, or `"enabled": false` / `"relay_url": null`
  in `machine.json`. Self-host with an explicit URL in either place; env wins.
  `GET /api/relay/status` reports `source: default|env|file|off` so callers can
  label the official relay.
- The client connects to `<relay_url>/v1/agent?machine=…&key=…`, waits for
  `ready`, answers relay `ping` with `pong`, and redials with **1/2/4/8/16/30 s**
  backoff forever. A drop closes every virtual session (and their subscriptions).
- `POST /api/relay/pair` **generates the code itself** (contract v1.3 §16):
  10 Crockford Base32 chars (50 bits), returned as `XXXXX-XXXXX`, and registers
  only `base64url(sha256(code))` with the relay
  (`POST /v1/pairing/register`). `single_use` defaults to `false` here because one
  code onboards CLI + web + mobile (the relay default stays `true`); a v1.2 relay
  without the register route falls back to `POST /v1/pairing`. `503 relay_offline`
  while the link is down, `502 relay_error` if the relay refuses.
- `POST /api/relay/rotate-key` (§19) asks the relay to swap the key (authenticated
  by the old one), persists the new key to `~/.nini/machine.json` (0600) and
  redials; a refused rotation leaves the old key in place so access is never lost.
- `GET /api/relay/status` reports
  `{enabled,connected,relay_url,machine_id,paired_clients,pairings,source,default_url}`
  (`source` = `default|env|file|off`, `pairings` = how many codes work right
  now) and `/api/info` embeds the same block.
- **Pairing administration (contract §49, T799 / T866)**: `GET /api/relay/pairings`
  lists every code (`pairing_id` = stable uuid, `label`,
  `created_at`/`expires_at`/`revoked_at`, the owning user) ordered by expiry
  with revoked rows last — never the sha256 digest (a 50-bit code makes the
  digest a plaintext); `DELETE /api/relay/pairings/{pairing_id}` stamps
  `revoked_at` (idempotent, `{revoked:false}` for an unknown well-formed uuid;
  a digest path is a `404`) and `POST /api/relay/pairings/revoke-all` kills them
  all in one transaction.
  Revoking stops a **new** handshake only: a client that already holds a relay
  token keeps its channel — `rotate-key` is the one "kick everyone". The daemon
  never learns a device name, so the roster has none. All five pairing-admin
  endpoints (pair / list / delete / revoke-all / rotate-key) admit on
  `guest_policy.is_super_admin(actor)` and answer `403 admin_required` to a
  `member`; `/api/info.capabilities` carries `relay.pairings` so a client can
  hide the entry on an older daemon.
- Every relay `open` becomes a **virtual `/ws` session**: `relay.RelayChannel`
  implements the same four socket methods as a real websocket
  (`send_json/send_text/receive_text/close`) and `ws.serve_stream()` runs on it,
  so hello, `since` replay, heartbeat, ping/pong, the prompt shortcut and RPC are
  the same code paths. A client may open with `{"type":"resume","since":n}` to
  skip history instead of replaying from 0.
- The relay caps a bridged payload at 16 MiB (T1003), so the contract §15 RPC
  body limit of 8 MiB − 8 KiB and the contract §41 `files.raw` ceiling of
  10 MiB both fit over the bridge; the client derives its websockets
  `max_size` from the same cap (`RELAY_MAX_MESSAGE`).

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

## Idempotency and deduplication（幂等与去重）

**P0: a retried request must never create a second row.** The full contract lives
in [`docs/API.md`](../../docs/API.md); the short version:

- `POST /api/sessions/{id}/prompt` accepts `client_request_id` (body) or
  `Idempotency-Key` (header). Same session + same key within 24 h ⇒ the **same
  `message_id`**, no new message, no new agent turn. The guarantee is the sqlite
  primary key `prompt_keys(session, key)` (schema v2), so it holds across
  concurrent requests and across restarts; a key reused for *different* text is
  `409 prompt_key_conflict`.
- `?since=N` on `/ws` returns `seq > N` only, and `snapshot.last_seq` is read
  before the state, so `snapshot` → `?since=last_seq` can only duplicate (clients
  dedupe by `seq`), never gap.
- A repeated `seq` in `events` is refused with `409 duplicate_event`, never
  overwritten.
- `POST /api/permissions/{id}` applies once and then reports the **stored**
  decision; `POST …/abort` with nothing running appends no event.
- The TS SDK retries *only* idempotent calls (`retry.ts`): `GET`, prompt-with-key,
  permission decisions. `scripts/e2e_dedupe.py` proves all of it against a real
  daemon.

## Tests

```bash
uv run pytest apps/nini-service -q                 # 171 tests
uv run python apps/nini-service/scripts/e2e_relay_service.py   # real relay + service
bash scripts/smoke_service.sh        # real daemon on :4096, falls back to a free port
```

`tests/test_watch_burst.py` pins the watcher contract (merge / rate limit / drop
counter / `$HOME` guard / dense `seq`). `tests/test_core_integration.py` runs
against the real `nini_core.api.SqliteRuntime` (echo provider, no network); the
rest of the suite uses the in-repo stub so it
runs in milliseconds. `scripts/ws_probe.py` is the tiny WS listener the smoke
script uses. `scripts/e2e_relay_service.py` starts `nini_relay` and
`nini_service` on random 47xxx/49xxx ports, pairs, attaches through the relay and
asserts RPC + event streaming + teardown (exit code 0 = pass).
