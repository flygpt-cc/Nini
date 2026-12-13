# Shared single-agent directory fixture (T840)

`single-agent-directory.json` is the cross-client contract for **「单 agent 的
部署要不要读 `GET /api/agents`，读到了又显示什么」**. Both consoles read the same
JSON from the repository root and assert the same numbers; no client imports
another client's code.

## Why it exists (T840)

The daemon builds `agents.multi` from `/api/info.agents`, which only a **router**
(`len(specs) > 1`) carries. A single-profile daemon that proxies one adapter —
even an adapter whose handshake declares `agents.multi` and answers
`agents.list` — never contributes that bit, so a client gated on it alone keeps
showing the synthesised 「Nini 主引擎」 and never renders the external row. The
fixture pins the two shapes a client must tell apart:

| Case              | `/api/info.runtime` | `/api/info.capabilities` | `/api/agents`                                  |
| ----------------- | ------------------- | ------------------------ | ---------------------------------------------- |
| `single_external` | `adapter`           | no `agents.multi`        | `{default:"opencode", items:[nini, opencode]}` |
| `builtin_only`    | `nini_core`         | no `agents.multi`        | `{default:"nini", items:[nini]}`               |

`/api/info.runtime` is the daemon's own word that at least one **external** agent
is configured (`docs/API.md` §16.1 shows it beside `agents.multi`), so it is the
honest bit to gate the one cached catalogue read on: `builtin_only` must send
**zero** extra requests, `single_external` sends exactly one.

## Shape

- `info` — the `/api/info` body the client caches as `server` (only the fields
  the catalogue decision reads are given; the client tolerates the rest).
- `agents` — what `GET /api/agents` answers on that daemon (documented shape,
  built-in row first, `echo` never listed).
- `sessions` — the first page `GET /api/sessions` answers, so a client's request
  count is deterministic (two rows ⇒ one snapshot, no queue/jobs probe).
- `expected` — the assertion table both clients replay:
  - `needs_catalogue` — does the client ask for `/api/agents` at all;
  - `catalogue_requests` / `total_requests` — the request-count budget (web only:
    mobile has no store harness, it asserts the same decision through the same
    pure predicate);
  - `picker_rows` — new-session selector ids, in order, built-in first;
  - `picker_first_synthesized` — `true` when the row came from the client, not
    from a catalogue;
  - `new_session_engine` — the engine a new session binds to by default;
  - `list_filter` — the session-list agent filter the store lands on (`null` ⇒
    no `?agent=` on the wire, so a single-agent daemon's list is never emptied).

## Consumers

| Client | Test                                           |
| ------ | ---------------------------------------------- |
| Web    | `apps/web/scripts/agent-directory.test.mjs`    |
| App    | `apps/mobile/scripts/agent-directory.test.mjs` |
