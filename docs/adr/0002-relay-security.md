# ADR 0002 — Relay security model: what is implemented, what still isn't

- Status: accepted (rewritten 2026-12-02; the earlier draft is obsolete)
- Date: 2026-12-02
- Deciders: Nini team
- Related: ADR 0001, contract v1.3 §16 (pairing) / §17 (E2E) / §19 (machine key) / §22 (client token)

## Context

`nini-service` usually runs on a laptop behind NAT and cannot accept inbound
connections. `nini-relay` exists so the daemon can dial **out** and let paired
clients reach it. The relay is meant to be cheap, stateless and runnable by a
third party, which puts a hard limit on how much trust and state it may hold.

An earlier version of this ADR described a V1 that shipped **without**
end-to-end encryption and treated E2E, one-time codes, key rotation and durable
state as post-V1 work. That is no longer true: E2E, code hashing, optional
single-use codes, `client_token` reconnect and `machine_key` rotation have all
landed. This document is rewritten to match the code.

## Decision

Relay traffic is protected by **transport TLS + an end-to-end encrypted channel**
that the relay cannot read. Pairing is authorized by a short-lived code that the
relay only ever sees as a hash. The relay stays stateless with respect to
payloads and holds no database.

The relay is still **not** a trust boundary you can ignore: it can drop, delay,
replay-within-a-channel or refuse to forward frames (denial of service), even
though it cannot read them.

## What is implemented

### 1. End-to-end encryption (contract §17)

Code: `apps/nini-service/nini_service/e2e.py`.

- Handshake: `e2e.hello` (service ephemeral X25519 pubkey + 16-byte salt) →
  `e2e.init` (client ephemeral pubkey) → both derive
  `shared = X25519(own_priv, peer_pub)`,
  `key = HKDF-SHA256(ikm = shared || sha256(utf8(code)), salt, info="nini-e2e-v1", len=32)`.
- Mutual proof: `e2e.ready {HMAC(key,"client-ready")}` → `e2e.ok {HMAC(key,"server-ok")}`.
  A wrong code or a tampered handshake fails here.
- Every bridged payload after `e2e.ok` is `nonce(12) || AES-256-GCM(key, plaintext, aad=channel_id)`.
  A plaintext business frame, a tampered ciphertext, or a payload sealed for a
  different channel id is `{"t":"error","code":"e2e_failed"}` plus a disconnect.
  There is no fallback to plaintext.
- `e2e.required` is the **default** (`apps/nini-service/nini_service/config.py`,
  `E2E_MODES = {"required","off"}`); `off` is test-only.
- The relay sees only base64 ciphertext and the channel id; it never parses a
  payload.

### 2. Pairing codes are 10-char Crockford Base32, relay stores only a hash (§16)

Code: `apps/nini-service/nini_service/pairing.py`,
`apps/nini-relay/nini_relay/pairing.py`.

- Format: 10 Crockford Base32 chars = 50 bits, displayed `XXXXX-XXXXX`.
  Confusions folded on input (`I/L→1`, `O→0`); the legacy short numeric v1.2
  code is still *accepted* for old clients but is never minted.
- The service is the only place the code exists in plaintext. It sends the relay
  `code_hash = base64url(sha256(utf8(canonical_code)))` (unpadded).
- The relay stores the hash only (`registry.CodeEntry.code_hash`), logs it as a
  hash, and never persists the plaintext code.

### 3. Codes are single-use **optionally**; the default is multi-client

Code: `apps/nini-service/nini_service/relay.py` (`request_pair(..., single_use: bool = False)`),
`apps/nini-service/nini_service/routes.py`, `apps/nini-relay/nini_relay/registry.py`.

- `POST /api/relay/pair` defaults to `single_use=false`: one code onboards CLI +
  web + mobile at the same time, and a dropped client can reconnect while the
  code lives. `single_use=true` consumes the code on first route.
- TTL default 300 s, capped at 3600 s (`settings.pairing_ttl`,
  `settings.max_pairing_ttl`). The relay rate-limits pairing attempts per IP
  (60/min by default).

### 4. `client_token` reconnect credential (§22)

Code: `apps/nini-relay/nini_relay/app.py`, `registry.register_client_token`.

- On the first route the relay mints a `client_token`, stores only
  `sha256(token)`, and returns it in the route. **Default: 7 days**
  (`settings.client_token_ttl = 604800`, matching contract §22): a stolen
  token therefore expires on its own instead of staying usable forever, and an
  auto-reconnecting client falls back to "pair again" (`invalid_token` / close
  4405; the web and mobile clients already surface a new-code prompt). It is
  also revoked by `machine_key` rotation (§5) or when the machine is dropped.
  `NINI_RELAY_CLIENT_TOKEN_TTL=<seconds>` overrides the cap; `<= 0` opts out to
  "never expires" for operators who explicitly want a long-lived credential.
- Clients reconnect with `?ct=<token>`, so a consumed single-use code does not
  lock an auto-reconnecting client out. **This bypass is relay-layer only.**
  End-to-end (the default, `NINI_E2E=required`) every new channel re-runs the
  §17 handshake against the live code digests, so once a code is revoked a
  `?ct=` reconnect is still routed by the relay but refused by the service with
  `e2e_failed`, and the client must pair again — see contract §49.3 layer 2
  (`docs/protocol/contract-v1.md`). `NINI_E2E=off` is the test-only exception
  where the handshake is skipped and the reconnect succeeds.
- The service keeps `~/.nini/pairing.json` (mode 0600) with the code hash for
  restart reconnect; `CODE_RETENTION_S = None` keeps those digests until the
  count cap (`MAX_ENTRIES = 64`) evicts them. That outlives the default 7-day
  token and also covers deployments that explicitly set `client_token_ttl <= 0`.

### 5. `machine_key` rotation (§19)

Code: `apps/nini-service/nini_service/relay.py` (`MACHINE_ROTATE_PATH = "/v1/machine/rotate"`),
`routes.py` (`POST /api/relay/rotate-key`), `app.py` (`/v1/machine/rotate`).

- The daemon generates a 32-byte urlsafe `machine_key` (`~/.nini/machine.json`,
  mode 0600) and can rotate it; the relay checks equality with
  `hmac.compare_digest`.

### 6. Registry abstraction: in-memory and Redis (§20)

Code: `apps/nini-relay/nini_relay/registry.py`.

- `Registry` ABC with `InMemoryRegistry` and `RedisRegistry`; selected by
  `NINI_RELAY_BACKEND=memory|redis` (`build_registry`). Machines, code hashes,
  client-token hashes and channel ownership all live behind the interface, so
  multiple relay replicas can share that state.

### 7. Client IP is used for rate limiting, not stored

- `_client_ip()` feeds only the rate limiter. The `open` frame carries no `peer`
  field unless an operator opts in with `NINI_RELAY_SHARE_PEER=1`. The registry
  never stores IPs.
- The relay has no database; it never persists payloads.

## Remaining risks

These are known gaps, not aspirations. Docs and UI must not claim otherwise.

### 1. No PFS rotation within a connection

The session key is derived once at handshake and is **not rekeyed**: a long-lived
channel keeps the same AES-256-GCM key for every frame. The per-connection
ephemeral X25519 does give the session some forward secrecy against a later
compromise of the pairing code, but a compromise of the in-memory key exposes
the whole connection, and there is no periodic rotation. Follow-up: rekey every
N frames or T seconds with a re-handshake that keeps the channel open.

### 2. No replay protection inside a channel

AAD is `channel_id` only; there is no frame counter or sequence number in the
sealed payload, so an intermediary that captures a sealed frame can replay it
onto the same live channel and the service will accept it. The event stream is
idempotent on `(session_id, seq)` for business events, which limits the damage,
but the crypto layer itself does not reject duplicates. Follow-up: put a
monotonic counter in the AAD or dedupe RPC by `id`.

### 3. Live connections are per-process; multi-instance needs presence/pubsub

`RedisRegistry` shares pairing/route state, but an open WebSocket is still held
by the process that accepted it. There is no cross-instance presence or pubsub to
forward a client to the replica that owns a machine's live socket, and a relay
restart drops every channel (clients reconnect and replay by `seq`). Follow-up:
publish/subscribe presence (e.g. Redis pubsub) keyed by `machine_id`, plus a
`draining` mode.

### 4. The pairing code can be shared by whoever holds it

With `single_use=false` (the default), anyone who learns the code inside its TTL
can attach, and can hand it to someone else. The 50-bit space plus per-IP rate
limiting makes online guessing impractical, but a leaked/shared code is a valid
credential for its lifetime. Follow-up: optional `max_clients` budget per code
and a `--one-shot` mode; already-present code binding to a client fingerprint
when the machine opts in.

### 5. The relay can still deny service

E2E hides content, not availability. A malicious relay can drop or delay frames,
close channels, or refuse new pairings. Run your own relay if availability
matters; document it as such.

## Threat-model boundary (one paragraph)

Whoever holds a valid pairing code (or a `client_token`) can attach as a client
and decrypt the traffic they are entitled to — that is the authorization model,
not a bug. The relay operator, and anyone who compromises the relay, can see
**only** ciphertext, code hashes and connection metadata (sizes, timing, channel
ids), and cannot read prompts, tool output, file contents or tokens. Compromise
of an endpoint's memory, or of a code/token in transit to a legitimate client,
is outside what E2E protects. A `client_token` expires 7 days after it is
minted by default, but until then — or indefinitely when an operator opts out
with `client_token_ttl <= 0` — the revocation path is explicit: rotate the
machine key (§5) or drop the machine; a stolen token otherwise stays usable.
Note that a bare
`client_token` only buys a *route*: the channel still has to pass the §17
handshake with a live code, so revoking a code blocks future `?ct=`
handshakes while open channels keep running (contract §49.3 layers 1–2).

## Consequences

- Docs and UI may say "end-to-end encrypted via the relay"; they must **not**
  claim forward secrecy, replay protection or multi-instance failover.
- A self-hosted relay is still the recommended deployment when availability
  matters; see `docs/OPERATIONS.md`.
- All remaining items are additive at the wire level and can land without a
  `PROTOCOL_VERSION` bump as long as unknown fields/types stay ignored
  (contract §7).
