# ADR 0001 — Nini architecture

- Status: accepted
- Date: 2026-12-02
- Deciders: Nini team

## Context

Nini lets a user drive a coding agent from a terminal, a browser and a phone.
Those clients can connect over the public internet, possibly through NAT, and
may disconnect at any time. We need one place that owns truth, one protocol that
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

### 4. `nini-relay` is stateless

The relay only forwards frames between a service and a client, and helps peers
find each other through NAT. It keeps no session state, no event log and no
credentials beyond what is needed to authorize a pairing. If the relay restarts,
clients reconnect to the service and replay from their last `seq`.

Consequences: the relay can be scaled horizontally and operated by a third party
without becoming a data store; authorization is token-based and short-lived;
end-to-end behavior must not depend on relay memory.

## Alternatives considered

- **Peer-to-peer without a relay**: fails for symmetric NAT and mobile networks.
- **Relay as a stateful proxy**: simpler reconnect story, but makes the relay a
  second source of truth and a privacy/ops liability.
- **Per-client protocol models**: faster initial coding, but guarantees drift
  between Python and TypeScript and makes version negotiation ambiguous.

## Follow-ups

- M2: event store schema and replay tests.
- M3: REST/WS surface and token auth.
- M5: relay pairing protocol and reconnect semantics.
