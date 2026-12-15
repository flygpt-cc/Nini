# nini-relay

Stateless public relay for Nini. It exists for one reason: a `nini-service`
daemon usually sits behind NAT and cannot accept inbound connections, so it dials
**out** to the relay and lets paired clients reach it through the relay.

The relay never parses a payload, never persists anything, never holds business
state. If it restarts, clients reconnect to the service and replay from their
last `seq` (contract §6).

It also keeps **no record of client addresses**: a client IP is used as an
in-memory rate-limit key while its window is open, and is never persisted, never
written to a log (not even masked) and never sent to a machine. See
[Client addresses](#client-addresses-not-collected).

- Contract: `docs/nini/protocol/20261202-nini-contract-v1.md` §6, §16, §19, §20
- Owner task: N5 (`apps/nini-relay/**`); v1.3 additions by N11
- Runtime deps: fastapi + uvicorn + websockets (+ `redis` when the Redis backend is on)

## Run

```bash
uv run nini-relay --host 127.0.0.1 --port 4097      # console script
uv run python -m nini_relay --port 4097              # module form
uv run nini-relay --text-logs --access-log           # human logs + masked access log
```

Env overrides: `NINI_RELAY_HOST`, `NINI_RELAY_PORT`, `NINI_RELAY_LOG_LEVEL`,
`NINI_RELAY_PING_INTERVAL`, `NINI_RELAY_PONG_TIMEOUT`, `NINI_RELAY_PAIRING_TTL`,
`NINI_RELAY_MAX_PAIRING_TTL`, `NINI_RELAY_CLIENT_TOKEN_TTL`, `NINI_RELAY_BACKEND`,
`NINI_RELAY_REDIS_URL`, `NINI_RELAY_ENV`, `NINI_RELAY_MAX_PAYLOAD`,
`NINI_RELAY_MAX_MESSAGE_BYTES`, `NINI_RELAY_RATE_LIMIT_PER_MIN`,
`NINI_RELAY_RATE_LIMIT_WINDOW`, `NINI_RELAY_TRUST_PROXY`, `NINI_RELAY_ACCESS_LOG`,
`NINI_RELAY_SHARE_PEER`, `NINI_RELAY_ADMIN_TOKEN`.

`NINI_RELAY_PAIRING_TTL` keeps the typed pairing code short-lived (300 s). The
**reconnect token** minted after a successful pairing uses
`NINI_RELAY_CLIENT_TOKEN_TTL`, whose default is `604800` (7 days, contract §22):
a stolen token must not stay usable forever. Set `0` (or any `<= 0`) to opt out
to "never expires" — a phone or laptop then stays paired until the machine key
rotates or the machine is dropped.

Registry backend (contract §20):

| env                      | default                      | meaning                                                 |
| ------------------------ | ---------------------------- | ------------------------------------------------------- |
| `NINI_RELAY_BACKEND`     | `memory`                     | `memory` (single process), `file` (SQLite on disk) or `redis` (shared state) |
| `NINI_RELAY_REGISTRY_PATH` | `~/.nini/relay/registry.db` | only read when `backend=file`                            |
| `NINI_RELAY_REDIS_URL`   | `redis://127.0.0.1:6379/0`   | only read when `backend=redis`                           |
| `NINI_RELAY_ENV`         | `dev`                        | redis key prefix: `nini:{env}:`                          |
| `NINI_RELAY_CLIENT_TOKEN_TTL` | `604800` (7 days)       | reconnect-token lifetime                                 |

`file` is what a single-container deployment wants: machine keys, pairing-code
hashes and reconnect tokens live in one SQLite file, so recreating the container
no longer unpairs every client. Live sockets and channels stay in-process either
way. The image creates `/data` owned by the unprivileged user; mount a volume
there (`deploy/docker-compose.prod.yml` does).

Frame cap knobs:

| env                            | default                    | meaning                                                                                      |
| ------------------------------ | -------------------------- | -------------------------------------------------------------------------------------------- |
| `NINI_RELAY_MAX_PAYLOAD`       | `16777216` (16 MiB)        | cap on one **decoded** bridged payload — fits an 8 MiB contract §15 RPC `body` **and** the 10 MiB `files.raw` base64 result (~13.98 MiB) |
| `NINI_RELAY_MAX_MESSAGE_BYTES` | `4/3 * max_payload + 4096` | cap on the raw JSON text frame (base64 + envelope); derived from the payload cap when unset  |

`NINI_RELAY_MAX_PAYLOAD_BYTES` is still read as a fallback for old deployments.

## HTTP

| Method | Path                     | Body / query                                     | Response                                       |
| ------ | ------------------------ | ------------------------------------------------ | ---------------------------------------------- |
| GET    | `/health`                | –                                                | `{ok, name, version, machines, clients, backend, capabilities}` |
| GET    | `/admin`                 | –                                                | admin HTML shell (404 unless `NINI_RELAY_ADMIN_TOKEN` is set) |
| GET    | `/admin/api/stats`       | `Authorization: Bearer <token>`                  | counters JSON (404 unconfigured, 401 wrong/missing token) |
| GET    | `/metrics`               | `Authorization: Bearer <token>`                  | Prometheus text (same gate as stats)           |
| POST   | `/v1/pairing/register`   | `{machine, key, code_hash, single_use?, ttl?}`   | `{expires_at, single_use}`                     |
| POST   | `/v1/pairing`            | `{machine, key, code?, ttl?}`                    | `{code, expires_at}` (legacy v1.2, 30 days)    |
| POST   | `/v1/machine/rotate`     | `{machine, old_key, new_key}`                    | `{rotated, machine}`                           |

Pairing codes belong to the **service** (contract §16). It generates a 10-char
Crockford Base32 code (50 bits), shows it as `XXXXX-XXXXX`, and registers

```
code_hash = base64url(sha256(utf8(canonical_code)))   // 43 chars, unpadded
```

`canonical_code` = uppercase, dashes/whitespace removed, `I`/`L`→`1`, `O`→`0`;
see `nini_relay/pairing.py` (mirrored in `nini_service/pairing.py`, pinned by a
test). The relay **stores nothing but the hash** — it cannot leak a usable code.
`single_use` defaults to `true` (relay default when the field is omitted); the
service sends `false` for one-code-onboards-three-ends pairing. `ttl` is seconds
(default 300, max 3600); a new code revokes that machine's previous code.

`POST /v1/pairing` remains for v1.2 machines for 30 days: it mints a 6-digit code,
returns it once and stores only its hash. It is always single-use.

`POST /v1/machine/rotate` authenticates with the **old** key, swaps it for the
new one and immediately closes the old `/v1/agent` connection with `4409`
(contract §19, no grace period). Every reconnect token of that machine dies with
it. A `/v1/agent` connection that presents a *different* key for an existing
`machine_id` is still refused with `401 invalid_key` — claiming a machine id is
not enough, you need the current key (or the rotate call).

## WebSocket: machine side

`WS /v1/agent?machine=<id>&key=<key>`

```jsonc
relay -> agent  {"t":"ready","machine":"mac-1","v":1}            // additive, registration ack
relay -> agent  {"t":"open","ch":"ch_000001"}                    // a client attached (no address)
agent -> relay  {"t":"frame","ch":"ch_000001","payload":"<b64>"}
relay -> agent  {"t":"frame","ch":"ch_000001","payload":"<b64>"}
relay -> agent  {"t":"close","ch":"ch_000001","reason":"disconnect"}   // reason is additive
relay -> agent  {"t":"ping"}    agent -> relay  {"t":"pong"}     // every 25s
```

- A second connection for the same `machine` wins: the old socket is closed with
  `4409` and its channels are closed with `machine_replaced`.
- Liveness: the relay pings every 25 s and drops the machine after 60 s without
  inbound traffic. **Any** inbound frame counts as liveness, so the service does
  not have to implement `pong` (answering it is still cheap and correct).
- A machine may `{"t":"close","ch":...}` a channel to hang up on a client.

## WebSocket: client side

`WS /v1/client?h=<code_hash>` (canonical) or `?ct=<client_token>` (reconnect).
Legacy `?code=<code>` still works for 30 days: the relay hashes it locally and
accepts both a 6-digit v1 code and a 10-char Crockford code.

```jsonc
relay -> client {"t":"route","machine":"mac-1","ch":"ch_000001","client_token":"<32B urlsafe>"}
client -> relay {"t":"frame","ch":"ch_000001","payload":"<b64>"}
relay -> client {"t":"frame","ch":"ch_000001","payload":"<b64>"}
relay -> client {"t":"error","code":"machine_offline","ch":"ch_000001"}
relay -> client {"t":"close","ch":"ch_000001"}
```

`client_token` is only present on the first route (it is minted then); the relay
stores `sha256(token)` and never echoes the token again.

- Unknown/expired code: `{"t":"error","code":"invalid_code"}` then close `4404`.
- Known code but machine not connected: `machine_offline` then close `4403`
  (the code is **not** consumed, so retrying works).
- Single-use: the first successful route atomically consumes the code
  (`consume_code`); later clients get `invalid_code`. With `single_use=false`
  every client inside the TTL gets a channel of its own.
- Reconnect: send `?ct=<client_token>`. It routes straight to the machine,
  consumes nothing and does not need the pairing code to still exist. Several
  sockets may share one token (browser tabs, phone + web); each gets its own `ch`.
  Expired or revoked token: `{"t":"error","code":"invalid_token"}` then close `4405`.
  Tokens die on rotate-key and when a different key claims the machine.
- Close codes: `1000` normal, `1009` frame too big, `4403` machine offline,
  `4404` invalid code, `4405` invalid token, `4408` heartbeat timeout,
  `4411` machine gone/replaced, `4429` rate limited.

## Frame sequence (happy path + drops)

```
service                  relay                        client(web/mobile)
  |  WS /v1/agent          |                                |
  |----------------------->|  accept, bind machine          |
  |<-- {"t":"ready"} ------|                                |
  |                        |                                |
  |  generate 10-char code |                                |
  |  POST /v1/pairing/register {code_hash, single_use}      |
  |----------------------->|  store hash only, TTL 300s     |
  |<-- {expires_at} -------|                                |
  |  `nini pair` prints XXXXX-XXXXX                         |
  |                        |<--- WS /v1/client?h=<hash> ----|
  |                        |  resolve hash -> machine        |
  |                        |  allocate ch_000001, consume    |
  |                        |  mint client_token (7d)        |
  |                        |--- {"t":"route","ch","client_token"} -->|
  |<-- {"t":"open","ch"} --|                                |
  |                        |                                |
  |-- {"t":"frame",ch,b64}->|--- {"t":"frame",ch,b64} ---->|
  |<-- {"t":"frame",ch,b64}|--- {"t":"frame",ch,b64} -----|
  |                        |                                |
  |  (client closes)       |                                |
  |<-- {"t":"close",ch} ---|<- disconnect -----------------|
  |                        |  drop channel, log             |
  |                        |                                |
  |  (machine drops)       |                                |
  |------- close --------->|  close all its channels        |
  |                        |--- {"t":"error","code":"machine_offline"} -->|
  |                        |--- WS close 4411 ------------->|
```

## Limits and safety rails

- **Frame size**: **16 MiB** of _decoded_ payload per frame by default
  (`NINI_RELAY_MAX_PAYLOAD`). It is sized for the two largest legal payloads:
  a contract §15 RPC `body` of 8 MiB and a contract §41 `files.raw` file of
  10 MiB, whose base64-in-JSON `rpc.result` is ~13.98 MiB. Exactly 16 MiB
  passes; 16 MiB + 1 is refused. The raw JSON text frame is capped at
  `4/3 * max_payload + 4 KiB` (`NINI_RELAY_MAX_MESSAGE_BYTES`), and uvicorn's
  protocol-level `ws_max_size` is set to the same value so both layers agree.
  Oversize → log `frame.oversize` and close with `1009` (the other side also
  gets `frame_too_big` / `machine_offline`).
- **Binary frames** are rejected (`1003`): the wire format is JSON with base64.
- **Bad frames** (`bad_frame`, `bad_payload`, `bad_channel`, `unknown_type`) are
  reported with an `error` frame and do not kill the bridge — except oversize.
- **Rate limit**: 60 connection attempts per IP per minute (WS upgrade and every
  machine HTTP endpoint); over the limit the WS upgrade is refused with a real
  HTTP `429` + `Retry-After`. The counter lives in process memory only: the
  address is the key, the window is its lifetime, and nothing about it is
  logged or persisted.
- **Machine authentication**: `machine_key` is a bearer credential. The first key
  seen for a `machine_id` is registered; later mismatches are refused with
  `401 invalid_key`. Rotation goes through `POST /v1/machine/rotate`, which is
  authenticated by the old key (contract §19).

## Admin dashboard (opt-in)

Set `NINI_RELAY_ADMIN_TOKEN` to mount a read-only dashboard at `/admin`: live
machines/clients, total frames and bytes, pairing registrations/consumptions,
error counts and a 60-minute series, plus a per-machine table. It is a single
self-contained HTML file (no CDN, no external fonts) that polls
`/admin/api/stats` every 5 seconds.

```bash
NINI_RELAY_ADMIN_TOKEN=$(openssl rand -hex 32) uv run nini-relay --port 4097
# open http://127.0.0.1:4097/admin and paste the token
curl -H "Authorization: Bearer $NINI_RELAY_ADMIN_TOKEN" \
  http://127.0.0.1:4097/admin/api/stats
```

Rules that do not bend:

- token unset -> `/admin`, `/admin/api/stats` and `/metrics` answer **404**;
- token set -> the HTML shell is public (it holds no data) and every number
  requires `Authorization: Bearer` (constant-time compare). `?token=` is **not**
  accepted, because query strings end up in access logs and browser history.
- counters live in process memory only: no payload parsing, no client address,
  no `user_id`, no persistence, and a restart starts from zero. The only
  identifier is `machine_id` (an operator-chosen daemon id). See
  [`docs/RELAY-DASHBOARD.md`](../../docs/RELAY-DASHBOARD.md) for the full metric
  definitions and screenshots.

## Logging

JSON lines on stderr, one event per line, identifiers only:

```json
{
  "ts": "2026-12-02T05:00:32.123Z",
  "level": "info",
  "event": "channel.opened",
  "machine": "mac-1",
  "ch": "ch_000001"
}
```

Events: `relay.starting`, `relay.public_bind`, `relay.peer_shared`,
`machine.connected|closed|kicked|replaced|rejected|error`,
`machine.heartbeat_timeout`, `machine.rotated|rotate_rejected`,
`pairing.issued|registered|rejected`, `channel.opened|closed|error`,
`client.rejected`, `conn.rate_limited`, `frame.oversize`, `relay.stopped`.
`channel.closed` carries `frames_c2m`, `frames_m2c`, `reason`, `lifetime_s`.
**Payload bytes, pairing codes and client addresses are never logged.**
`conn.rate_limited` therefore says `kind` + `retry_after` and nothing about who
was limited.

Access log (`--access-log` / `NINI_RELAY_ACCESS_LOG=1`) is **off by default**.
When it is on, `MaskClientAddressFilter` rewrites the client address to its
network prefix (`203.0.113.0/24`, `2001:db8:1234::/48`) or `<ip>`, so even this
line cannot reconstruct a client IP.

## Client addresses (not collected)

| where | hold time | default |
| ----- | --------- | ------- |
| rate-limit key (`ratelimit.py`) | one sliding window, process memory | on |
| `open` frame `peer` field | sent to the machine | **off** (`NINI_RELAY_SHARE_PEER=0`) |
| structured logs | never | — |
| uvicorn access log | never in full (prefix only), log itself is off | off |
| registry / Redis / disk | never | — |
| admin dashboard (`metrics.py`) | process memory only; per-machine counters keyed by `machine_id` | on when `NINI_RELAY_ADMIN_TOKEN` is set |

`NINI_RELAY_SHARE_PEER=1` restores the legacy `{"t":"open",...,"peer":"<ip>"}`
field for an old machine build and logs `relay.peer_shared` at startup. The
official deployment leaves it off: machines have no need for the address, and
keeping it out is what lets the store/privacy declaration say "no client IP is
collected".

## Tests

```bash
uv run pytest apps/nini-relay -q          # TestClient + real uvicorn/websockets, <20s
uv run python scripts/e2e_relay.py        # subprocess relay: 20 frames, concurrency, 16 MiB boundary
```

`tests/test_privacy.py` pins the address policy: no `peer` on `open` (default),
opt-in only via `NINI_RELAY_SHARE_PEER=1`, no address in structured logs, no
address on `AgentConn`/`Channel`, per-address limiting still enforced from
memory, and access-log masking.

`Registry` (`nini_relay/registry.py`) abstracts the store (contract §20):
`register_machine / drop_machine / register_code / resolve_code / consume_code /
bind_channel / drop_channel`, plus reconnect tokens. Two backends ship:
`InMemoryRegistry` and `RedisRegistry` (`NINI_RELAY_BACKEND=redis`). Both run the
same parameterized test suite (`fakeredis`, no network). Redis keys live under
`nini:{env}:` and single-use claim is an atomic `GETDEL` — no Lua needed.
Live websockets/channels stay per-process (see known boundaries).

## Known boundaries (V1)

- **No end-to-end encryption**: TLS at the edge + short-lived pairing code only
  (contract §6, ADR-0002 known gap). Anyone who sees a code within its TTL can
  attach to that machine — treat codes like a one-time password.
- **Known horizontal-scaling gap**: machine keys, code hashes and reconnect tokens
  *are* shared through Redis, but live sockets and channels are per process. A
  client routed by instance B for a machine dialled into instance A currently
  fails (`machine_offline`); real multi-instance routing needs a presence/pubsub
  layer. With `backend=memory`, a relay restart forgets every binding and token.
- **`?ct=` is not in the frozen contract**: v1.3 §16 only defines `?h=`, so
  `invalid_token` / close `4405` are additive (relay-signed reconnect tokens added
  by N11 after N14 found that a consumed single-use code locks out auto-reconnect).
  Clients that only speak v1.3 still work (they can pair again).
- **No message durability**: frames in flight during a drop are lost. Reconnect +
  `since=seq` replay is the service's job, not the relay's.
- **Client liveness** relies on TCP/protocol-level pings (uvicorn) — the relay
  only heartbeats the machine side.
- **Rate limiting is per IP per process**, and the key is in-memory only (see
  [Client addresses](#client-addresses-not-collected)); behind a proxy set
  `NINI_RELAY_TRUST_PROXY=1` so `X-Forwarded-For` is honoured.
