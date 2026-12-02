# nini-relay

Stateless public relay for Nini. It exists for one reason: a `nini-service`
daemon usually sits behind NAT and cannot accept inbound connections, so it dials
**out** to the relay and lets paired clients reach it through the relay.

The relay never parses a payload, never persists anything, never holds business
state. If it restarts, clients reconnect to the service and replay from their
last `seq` (contract §6).

- Contract: `docs/nini/protocol/20261202-nini-contract-v1.md` §6
- Owner task: N5 (`apps/nini-relay/**`)
- Runtime deps: fastapi + uvicorn + websockets (already in the workspace)

## Run

```bash
uv run nini-relay --host 127.0.0.1 --port 4097      # console script
uv run python -m nini_relay --port 4097              # module form
uv run nini-relay --text-logs --access-log           # human logs + uvicorn access log
```

Env overrides: `NINI_RELAY_HOST`, `NINI_RELAY_PORT`, `NINI_RELAY_LOG_LEVEL`,
`NINI_RELAY_PING_INTERVAL`, `NINI_RELAY_PONG_TIMEOUT`, `NINI_RELAY_PAIRING_TTL`,
`NINI_RELAY_MAX_PAIRING_TTL`, `NINI_RELAY_MAX_PAYLOAD`, `NINI_RELAY_MAX_MESSAGE_BYTES`,
`NINI_RELAY_RATE_LIMIT_PER_MIN`, `NINI_RELAY_RATE_LIMIT_WINDOW`,
`NINI_RELAY_TRUST_PROXY`, `NINI_RELAY_ACCESS_LOG`.

Frame cap knobs:

| env                            | default                    | meaning                                                                                      |
| ------------------------------ | -------------------------- | -------------------------------------------------------------------------------------------- |
| `NINI_RELAY_MAX_PAYLOAD`       | `8388608` (8 MiB)          | cap on one **decoded** bridged payload — sized so a contract §15 WS RPC `body` of 8 MiB fits |
| `NINI_RELAY_MAX_MESSAGE_BYTES` | `4/3 * max_payload + 4096` | cap on the raw JSON text frame (base64 + envelope); derived from the payload cap when unset  |

`NINI_RELAY_MAX_PAYLOAD_BYTES` is still read as a fallback for old deployments.

## HTTP

| Method | Path          | Body / query                  | Response                                 |
| ------ | ------------- | ----------------------------- | ---------------------------------------- |
| GET    | `/health`     | –                             | `{ok, name, version, machines, clients}` |
| POST   | `/v1/pairing` | `{machine, key, code?, ttl?}` | `{code, expires_at}`                     |

`POST /v1/pairing` is called by the **machine**. `machine` must already be
registered through `/v1/agent` (or have been registered at least once since the
relay started) and `key` must match, otherwise `401 machine_not_registered` /
`401 invalid_key`. `code` may pin a specific 6-digit code (409 `code_taken` if
another machine owns it); `ttl` is seconds (default 300, max 3600). Issuing a new
code revokes the machine's previous code.

Only a SHA-256 prefix of the code is logged (`code_hash`), never the code.

## WebSocket: machine side

`WS /v1/agent?machine=<id>&key=<key>`

```jsonc
relay -> agent  {"t":"ready","machine":"mac-1","v":1}            // additive, registration ack
relay -> agent  {"t":"open","ch":"ch_000001","peer":"1.2.3.4"}   // a client attached (peer is additive)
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

`WS /v1/client?code=<pairing_code>`

```jsonc
relay -> client {"t":"route","machine":"mac-1","ch":"ch_000001"}  // ch is additive (needed to address frames)
client -> relay {"t":"frame","ch":"ch_000001","payload":"<b64>"}
relay -> client {"t":"frame","ch":"ch_000001","payload":"<b64>"}
relay -> client {"t":"error","code":"machine_offline","ch":"ch_000001"}
relay -> client {"t":"close","ch":"ch_000001"}
```

- Unknown/expired code: `{"t":"error","code":"invalid_code"}` then close `4404`.
- Known code but machine not connected: `machine_offline` then close `4403`.
- One pairing code can attach several clients at once (web + mobile on one code);
  each gets its own channel. Codes are _not_ single-use in V1.
- Close codes: `1000` normal, `1009` frame too big, `4403` machine offline,
  `4404` invalid code, `4408` heartbeat timeout, `4411` machine gone/replaced,
  `4429` rate limited.

## Frame sequence (happy path + drops)

```
service                  relay                        client(web/mobile)
  |  WS /v1/agent          |                                |
  |----------------------->|  accept, bind machine          |
  |<-- {"t":"ready"} ------|                                |
  |                        |                                |
  |  POST /v1/pairing      |                                |
  |----------------------->|  issue 6-digit code (TTL 300s) |
  |<-- {code, expires_at}--|                                |
  |                        |                                |
  |                        |<------ WS /v1/client?code=123456
  |                        |  resolve code -> machine "mac-1"|
  |                        |  allocate ch_000001            |
  |                        |--- {"t":"route","ch":...} ---->|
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

- **Frame size**: **8 MiB** of _decoded_ payload per frame by default
  (`NINI_RELAY_MAX_PAYLOAD`, contract §15 allows an 8 MiB RPC `body`). Exactly
  8 MiB passes; 8 MiB + 1 is refused. The raw JSON text frame is capped at
  `4/3 * max_payload + 4 KiB` (`NINI_RELAY_MAX_MESSAGE_BYTES`), and uvicorn's
  protocol-level `ws_max_size` is set to the same value so both layers agree.
  Oversize → log `frame.oversize` and close with `1009` (the peer also gets
  `frame_too_big` / `machine_offline`).
- **Binary frames** are rejected (`1003`): the wire format is JSON with base64.
- **Bad frames** (`bad_frame`, `bad_payload`, `bad_channel`, `unknown_type`) are
  reported with an `error` frame and do not kill the bridge — except oversize.
- **Rate limit**: 60 connection attempts per IP per minute (WS upgrade _and_
  `POST /v1/pairing`); over the limit the WS upgrade is refused with a real HTTP
  `429` + `Retry-After`.
- **Machine authentication**: `machine_key` is a bearer credential. The first key
  seen for a `machine_id` is remembered for the lifetime of the process; later
  mismatches are refused with `401 invalid_key`. There is no key registry or
  rotation in V1.

## Logging

JSON lines on stderr, one event per line, identifiers only:

```json
{
  "ts": "2026-12-02T05:00:32.123Z",
  "level": "info",
  "event": "channel.opened",
  "machine": "mac-1",
  "ch": "ch_000001",
  "client": "1.2.3.4"
}
```

Events: `relay.starting`, `relay.public_bind`, `machine.connected|closed|kicked|replaced|rejected|error`,
`machine.heartbeat_timeout`, `pairing.issued|rejected`, `channel.opened|closed|error`,
`client.rejected`, `conn.rate_limited`, `frame.oversize`, `relay.stopped`.
`channel.closed` carries `frames_c2m`, `frames_m2c`, `reason`, `lifetime_s`.
**Payload bytes and pairing codes are never logged.**

## Tests

```bash
uv run pytest apps/nini-relay -q          # TestClient + real uvicorn/websockets
uv run python scripts/e2e_relay.py        # subprocess relay: 20 frames, concurrency, 8 MiB boundary
```

`Registry` (`nini_relay/registry.py`) is the seam for a future shared store; the
service layer only talks to the abstract interface, so swapping `InMemoryRegistry`
for a Redis-backed implementation does not touch endpoint code.

## Known boundaries (V1)

- **No end-to-end encryption**: TLS at the edge + short-lived pairing code only
  (contract §6, ADR-0002 known gap). Anyone who sees a code within its TTL can
  attach to that machine — treat codes like a one-time password.
- **No code single-use**: a code attaches any number of clients until it expires.
- **No key rotation / no machine key registry**: first key seen wins per process;
  restarting the relay forgets every binding.
- **Single process, in-memory**: horizontal scaling needs a shared `Registry`;
  otherwise two relay instances will not see each other's machines.
- **No message durability**: frames in flight during a drop are lost. Reconnect +
  `since=seq` replay is the service's job, not the relay's.
- **Client liveness** relies on TCP/protocol-level pings (uvicorn) — the relay
  only heartbeats the machine side.
- **Rate limiting is per IP per process**; behind a proxy set
  `NINI_RELAY_TRUST_PROXY=1` so `X-Forwarded-For` is honoured.
