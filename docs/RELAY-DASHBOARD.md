# Relay dashboard (`/admin`)

The relay used to answer one question with `/health`: "is anything connected?".
The dashboard answers the next ones — how much traffic moved, how many machines
and clients there were, whether pairing or framing is failing — **without**
collecting anything that identifies a person.

![Relay dashboard](assets/relay-dashboard-en.png)

## Language (中文 / English)

Every string on the page goes through one inline `I18N` object with two complete
packs (`zh`, `en`); the header carries the same two-segment `中 / EN` switcher
as the Nini web console (30px tall, hover/focus visible, real `<button>`s so it
is keyboard reachable).

- **Default** follows `navigator.language`: anything starting with `en` is
  English, everything else is Chinese.
- **Persisted** in `localStorage["nini.relay.lang"]`; an explicit click wins over
  the browser language on later visits.
- **Applied** by rewriting the static copy and re-rendering the live values, and
  `<html lang>` is kept in sync (`zh-CN` / `en`).
- **Numbers and times** use `toLocaleString` with `zh-CN` / `en-US`, and the
  uptime/duration units are translated too (`3 天 2 小时` vs `3d 2h`).

| 中文 | English |
| --- | --- |
| ![中文大盘](assets/relay-dashboard-zh.png) | ![English dashboard](assets/relay-dashboard-en.png) |

The dashboard is dark-only (the archive palette has no light variant), so both
shots above are the dark theme. English mode contains no Chinese characters:
the test suite parses both packs and asserts identical key sets, no CJK in
`en`, and that every `data-i18n*` hook resolves to a real key.

## Enable it

The dashboard is off unless a token is configured. Nothing is mounted without
one: `/admin`, `/admin/api/stats` and `/metrics` answer `404` (not `401`), so an
unconfigured relay never advertises an admin surface.

```bash
export NINI_RELAY_ADMIN_TOKEN="$(openssl rand -hex 32)"
uv run nini-relay --host 127.0.0.1 --port 4097
# open http://127.0.0.1:4097/admin, paste the token
```

The HTML page carries no data and is safe to fetch without a token; it asks for
the token and keeps it in `sessionStorage` only when "remember in this tab" is
ticked. Every number goes through:

```bash
curl -s -H "Authorization: Bearer $NINI_RELAY_ADMIN_TOKEN" \
  http://127.0.0.1:4097/admin/api/stats | jq .
```

`?token=` is **not** accepted on purpose: query strings land in access logs,
proxy caches and browser history. The header is compared in constant time
(`hmac.compare_digest`), a wrong/missing token gets `401` with
`WWW-Authenticate: Bearer`, and the page sends a restrictive CSP with no external
resources (it renders on a relay box with no egress).

Without a token:

```console
$ curl -i http://127.0.0.1:4097/admin/api/stats
HTTP/1.1 404 Not Found
Not Found
```

Wrong token:

```console
$ curl -i -H "Authorization: Bearer nope" http://127.0.0.1:4097/admin/api/stats
HTTP/1.1 401 Unauthorized
www-authenticate: Bearer realm="nini-relay-admin"
{"ok":false,"error":"unauthorized"}
```

## What the numbers mean

There is **no "user" count**, and the page never pretends there is one. A relay
cannot tell whether three client sockets are three people or one person with
three tabs, so it reports what it actually observes:

- **machine** — a service daemon connected over `/v1/agent`, identified by the
  `machine` query parameter its operator chose;
- **client** — one bridged socket opened over `/v1/client`; one per channel;
- **channel** — the pairing of one client socket to one machine for its
  lifetime, with an id like `ch_000001`.

| field | meaning |
| --- | --- |
| `machines.online` | distinct machine ids with at least one live `/v1/agent` socket |
| `machines.seen` | distinct machine ids the process has seen |
| `machines.total_connects` | accepted `/v1/agent` handshakes (reconnects count) |
| `clients.online` | client sockets currently open |
| `clients.seen` | client sockets accepted since start (no de-duplication possible) |
| `clients.channels_total` | channels allocated since start |
| `pairings.registered` | codes a machine registered (hash only, never the code) |
| `pairings.consumed` | codes a client successfully redeemed |
| `pairings.failed` | rejected registrations + rejected redemptions |
| `pairings.active` | live codes in the backend; `null` on the shared Redis backend (a scan per poll is not worth it) |
| `frames.c2m` / `m2c` | bridged frames per direction (counted after size/Base64 validation) |
| `bytes.c2m` / `m2c` | **decoded payload bytes** per direction, not envelope size |
| `errors.bad_frame` | malformed JSON / non-object / unknown type / bad channel / bad payload |
| `errors.rate_limited` | connection attempts refused by the per-IP limiter |
| `errors.auth` | invalid machine key, client token or pairing code |
| `errors.other` | binary frames, oversize frames, machine-offline routes, … |
| `http.pairing_requests` | calls to `/v1/pairing/register` and legacy `/v1/pairing` |
| `series[]` | 60 one-minute buckets: `frames`, `bytes`, peak `clients` |
| `machine_table[]` | `machine`, `online`, `connections`, `frames`, `bytes`, `last_seen` |

Two behaviours worth knowing: a **restart resets everything** (the page shows
`since` and `uptime`), and reconnecting the same machine id bumps
`connections`/`total_connects` but stays **one** distinct machine. `seen` counts
distinct ids ever observed in this process.

The JSON shape is stable; the sample below (trimmed `series`) is a real response
from a local run with two daemons and two bridged clients:

```json
{
  "ok": true,
  "name": "nini-relay",
  "generated_at": "2026-12-03T11:01:31Z",
  "since": "2026-12-03T11:01:06Z",
  "uptime_seconds": 25.197,
  "buckets": {"count": 60, "seconds": 60},
  "machines": {"online": 1, "seen": 2, "total_connects": 3},
  "clients": {"online": 1, "seen": 3, "channels_total": 3},
  "pairings": {"registered": 3, "consumed": 3, "failed": 0, "active": 2},
  "frames": {"c2m": 31, "m2c": 31, "total": 62},
  "bytes": {"c2m": 69, "m2c": 771, "total": 840},
  "errors": {"bad_frame": 0, "rate_limited": 0, "auth": 0, "other": 0, "total": 0},
  "http": {"pairing_requests": 3},
  "series": [
    {"ts": "2026-12-03T11:01:00Z", "epoch": 1796295660, "frames": 62, "bytes": 840, "clients": 1}
  ],
  "machine_table": [
    {"machine": "demo-daemon-1", "online": true, "connections": 2,
     "frames": 56, "bytes": 756, "last_seen": "2026-12-03T11:01:31Z"},
    {"machine": "demo-daemon-2", "online": false, "connections": 1,
     "frames": 6, "bytes": 84, "last_seen": "2026-12-03T11:01:07Z"}
  ]
}
```

`GET /metrics` (same Bearer gate) renders the same snapshot as Prometheus text:

```
# TYPE nini_relay_frames_total counter
nini_relay_frames_total{direction="c2m"} 31
nini_relay_frames_total{direction="m2c"} 31
# TYPE nini_relay_pairing_active gauge
nini_relay_pairing_active 2
nini_relay_machine_info{machine="demo-daemon-1",online="1"} 2
nini_relay_machine_frames_total{machine="demo-daemon-1"} 56
```

## Privacy boundary

The dashboard is a **counter**, not an observer. It did not relax the relay's
rules:

- no payload is parsed beyond "is this a valid Base64 frame of size N";
- nothing is persisted, written to Redis or logged by the dashboard;
- no client address is stored — the rate limiter still keeps the address in
  memory as a key for one window and nothing else;
- no `user_id`, session id or device id exists on the relay at all;
- the only identifier is `machine_id`: truncated to 128 printable characters
  before it is remembered, capped at 500 tracked machines (offline entries are
  evicted first), and dropped on restart;
- the token is a bearer secret: it is never put in a URL, never logged, and the
  page only stores it in `sessionStorage` after an explicit opt-in.
- the only value kept in `localStorage` is the UI language flag
  (`nini.relay.lang`); the token never touches `localStorage`.

Operational note: `/admin` should be reached over a loopback interface, a
private network or TLS at the edge — the dashboard itself adds authentication,
not transport encryption (**V1 has no end-to-end encryption**).

![Login view](assets/relay-dashboard-login.png)

## Limits / not done

- **Single process only.** Counters live in `nini_relay/metrics.py`; with several
  relay instances each has its own dashboard. A cross-instance view would need
  aggregation, which is deliberately out of scope.
- **No history.** The series is a 60-bucket in-memory ring and counters vanish
  on restart; there is no time-series store, no retention and no export.
- **No per-client attribution.** By design: clients have no identity here, so
  "top client" or "requests per user" cannot and will not be shown.
- `pairings.active` is `null` on the Redis backend (see above).
