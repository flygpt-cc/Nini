# ADR 0001 — Nini architecture

- Status: accepted
- Date: 2026-12-02
- Deciders: Nini team
- Related: ADR 0002 (relay security), ADR 0003 (desktop/CLI parity)

## Context

Nini lets a user drive a coding agent from a terminal, a browser, a phone (iOS
and Android) and a macOS desktop app. Those clients can connect over the public
internet, possibly through NAT, and may disconnect at any time. We need one place that owns truth, one protocol that
every client speaks, and a way to resume a stream without losing or duplicating
events.

## Decisions

### 1. `nini-service` is the single source of truth

Only the daemon owns sessions, messages, events, tool invocations, PTY handles and
files. CLI, web, mobile and relay are clients; they never keep authoritative state
and never talk to each other directly. Any client can be killed and restarted
without data loss because the daemon persists state locally (SQLite from M2).

Consequences: all mutations go through the service API; clients stay thin and
replaceable; offline client-side caches must be treated as disposable.

### 2. `nini-protocol` is the single source of truth for the wire format

`packages/nini-protocol` defines the pydantic models (`Event`, `Session`,
`Message`, ...) and `PROTOCOL_VERSION`. Python components import it directly.
The TypeScript SDK mirrors `PROTOCOL_VERSION` today and will generate types from
JSON Schema exported by the Python package in a later milestone.

Consequences: a protocol change is one PR that bumps `PROTOCOL_VERSION`, updates
the models, regenerates TS types and adds a compatibility note. No hand-written
duplicate DTOs in web/mobile.

### 3. Events are ordered per session and replayable by `seq`

Every event has `(session_id, seq)` with `seq` monotonic per session. Clients
subscribe with the last seen `seq`; the daemon replays everything after it before
streaming live events. This makes reconnects, mobile backgrounding and relay
reconnects idempotent.

Consequences: the event log is append-only and must be persisted; sequence
allocation happens in one place (the daemon); clients must tolerate at-least-once
delivery by deduplicating on `(session_id, seq)`.

### 4. `nini-relay` holds no business state

The relay only forwards frames between a service and a client, and helps peers
find each other through NAT. It keeps no session state and no event log. The
only state it holds is what authorization needs — the machine key check, the
pairing-code **hash**, issued `client_token` hashes and channel ownership — and
none of it is payload data. If the relay restarts, clients reconnect to the
service and replay from their last `seq`.

Consequences: the relay can be operated by a third party without becoming a data
store; authorization is token-based and short-lived; end-to-end behavior must not
depend on relay memory. Business state never lands on the relay, and the relay
cannot read payloads (ADR 0002).

### 5. Five ends over one protocol, plus the relay

There are exactly five user-facing ends and one relay, all speaking
`PROTOCOL_VERSION = 1`:

| End | App | Stack | Transport |
| --- | --- | --- | --- |
| CLI | `apps/nini-cli` | Typer | direct REST + WS, or relay |
| Web console | `apps/web` | React + Vite | direct REST + WS, or relay |
| iOS | `apps/mobile` | Expo React Native | direct REST + WS, or relay |
| Android | `apps/mobile` | Expo React Native | direct REST + WS, or relay |
| macOS desktop | `apps/desktop` | Tauri 2 (embeds `apps/web`) | direct or relay (via the embedded console) |
| Relay | `apps/nini-relay` | FastAPI + WS | outbound-only from the service |

`apps/mobile` is a single Expo code base that ships to both iOS and Android, so
the "five ends" count mobile as two platforms of one client. The desktop shell
implements no protocol of its own — it hosts the web console and adds native
window, tray, notification, shortcut, autostart, deep-link and multi-window
capability.

```
        CLI ─┐
        Web ─┤                        ┌── nini-service (single source of truth)
       iOS  ─┼── nini-relay (opaque) ─┤   REST + WS + PTY + files + SQLite
    Android ─┤   ciphertext only      └── nini_core (agent runtime)
      macOS ─┘   (Tauri → embedded web)
```

Consequences: a capability is only "shipped" when every end that needs it has a
path (ADR-0003); the relay must never become the only route for a feature
(PTY is direct-only today), and protocol changes are still one PR against
`packages/nini-protocol`.

## Alternatives considered

- **Peer-to-peer without a relay**: fails for symmetric NAT and mobile networks.
- **Relay as a stateful proxy**: simpler reconnect story, but makes the relay a
  second source of truth and a privacy/ops liability.
- **Per-client protocol models**: faster initial coding, but guarantees drift
  between Python and TypeScript and makes version negotiation ambiguous.

## Follow-ups

Status as of 2026-12-02:

- M2: event store schema and replay tests — **done** (`nini_core.store`, `since=seq` replay).
- M3: REST/WS surface and token auth — **done** (`apps/nini-service/routes.py`, `ws.py`).
- M5: relay pairing protocol and reconnect semantics — **done** (contract v1.3 §16/§17/§22;
  E2E and remaining gaps in ADR 0002).
- Open: generate TS types from the exported JSON Schema instead of hand-mirroring them
  (see the "known deviations" table in the root `README.md`).
