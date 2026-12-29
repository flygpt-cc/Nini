# Routines — a prompt plus a cron plan, fired by the daemon

Status: implementation, 2026-12-25. Code: `packages/nini-core/nini_core/schedule.py`
(the cron subset), `apps/nini-service/nini_service/routines_api.py` (store,
scheduler, `/api/routines`), `apps/nini-service/nini_service/keepawake.py`
(the sleep assertion behind the 24H contract).

## Why

The daemon already survives the terminal closing. A **routine** is the other
half: the daemon does something *without anyone asking at 08:00*. One routine is
a standing instruction from the machine owner — a name, a schedule, and a
prompt — and every firing is an ordinary host turn in a brand-new session.

## The row

```
{ id, name, schedule, prompt, cwd?, model?, enabled, acknowledged,
  createdAt, updatedAt,
  lastFiredAt, lastSessionId, lastError }
```

| Field | Rule |
| --- | --- |
| `name` | trimmed, non-empty, ≤ 80 characters |
| `schedule` | 5-field cron (`minute hour day-of-month month day-of-week`), stored **normalised** (`"  0   8 * * 1-5 "` → `0 8 * * 1-5`); an expression that can never fire is refused |
| `prompt` | non-blank, ≤ 64 KiB of UTF-8 (`routine_prompt_too_large` carries `details.limit` / `details.actual`) |
| `cwd` | optional; the session's working directory (a bad one shows up as `lastError`, never as a failed write) |
| `model` | optional; the model the session opens with |
| `enabled` | `0` keeps the row but the scheduler skips it |
| `acknowledged` | `true` is required at create: "I know this runs while I am away and its tool calls are approved for me". A row whose `acknowledged` is `0` runs as a plain turn, never a loop |

At most **100** rows (`ROUTINES_LIMIT`); the 101st create is `409 routines_full`
with `details.limit`. There is no silent drop.

The store is its own sqlite file — `settings.home / "routines.db"`
(`Settings.routines_path`), WAL mode.
`last_fired_at` lives there, not in memory, so a restart does not replay this
morning's run.

## The cron subset

Local wall-clock time, no seconds, no `@daily` aliases:

| Field | Range |
| --- | --- |
| minute | 0–59 |
| hour | 0–23 |
| day-of-month | 1–31 |
| month | 1–12 |
| day-of-week | 0–7 (`0` and `7` both Sunday) |

Each field takes `*`, a number, a list (`1,15`), a range (`1-5`) and a step
(`*/15`, `1-10/2`). When **both** day-of-month and day-of-week are restricted,
either one opens the day — the standard cron OR rule. Times are read on the
machine's local clock, so `0 8 * * 1-5` means 08:00 where the machine stands.

`nini_core.schedule.parse_schedule(expr)` returns the parsed `Schedule`
(`day_matches`, `next_fire`, `prev_fire`); `next_fire` / `prev_fire` are what
"when does it run next" and "which slot is due now" are answered with.

## Firing

The scheduler (`RoutineScheduler`, appended to `app.state.routine_scheduler`)
ticks every `settings.routines_tick_s` seconds (default 20; `0` disables the
background loop, tests drive `tick()` by hand). A tick:

1. lists enabled routines;
2. for each, takes the **latest** scheduled minute at or before now
   (`prev_fire(now)`);
3. fires only when that slot is **newer than** `last_fired_at`.

Two consequences fall out of comparing the *latest* slot only:

* **One firing per slot.** The next tick inside the same minute compares equal
  and does nothing.
* **Missed slots coalesce.** A daemon that was down for three days fires once
  (the latest slot), not three times.

`fire(routine_id)` is the whole run: open a new session titled `routine: <name>`
(`runtime.create_session`), then — for an **acknowledged** routine on a
loop-capable runtime — start the same supervised, all-approvals loop
`POST /api/sessions/{id}/loop` starts (`runtime.start_loop(session_id, prompt,
acknowledged=True)`). This is what makes an unattended run finish: a plain turn
parks at its first tool call waiting for an approval nobody is there to give.
Otherwise the prompt goes in as an ordinary host turn (`runtime.prompt`). Then
`last_fired_at`, `last_session_id`, `last_error` are recorded. A routine never
reuses yesterday's context, and its session shows up in the normal session list.

"loop-capable" is the probe `routes._supports_loop` runs, repeated as
`_loop_capable(runtime)`: a `loop_supported` hook (a router reports it from its
connected agents) decides when present, else a callable `start_loop`. A runtime
that cannot start a loop is not claimed to; the run degrades to a plain turn.

**A busy previous run is skipped, not stacked.** If the previous run's session
still carries a `running` loop (`runtime.loop_status`), the slot does not open a
second session: `last_fired_at` still moves (the slot is consumed, so the tick
does not retry it every 20s), `last_session_id` still points at the running
session, and the skip is written to the ledger with `status: "skipped"` and
`detail: "loop still running in <session>"`. A runtime that cannot report loop
status counts as "not running" — a probe that cannot answer never blocks a fire.

Every attempt lands in the **run ledger** (`routine_runs`, one row per firing):
`{id, routineId, firedAt, sessionId, status, mode, detail}` with `status` one of
`ok | failed | skipped` and `mode` one of `loop | prompt`. The ledger keeps the
newest `RUNS_KEEP` (200) rows per routine; the session it names keeps the
transcript. This is the *notice* outlet: `GET /api/routines/{id}/runs` answers
"did my 08:00 run actually do anything, and where is the session it opened".

A **failed** run still moves `last_fired_at` and stores the error text
(`lastError = "<ExceptionType>: <message>"`, ≤ 500 chars). It has to: a run that
left the stamp alone would be retried every tick forever against a broken `cwd`
or `model`. The scheduler then emits `routines.changed` (`failed`) and moves on
— one bad routine never ends the loop.

A routine **created** gets `last_fired_at = now` at creation: it starts at the
next scheduled slot and never backfills slots from before it existed.

All stored stamps are UTC ISO (`2026-12-24T01:49:05.820Z`). A naive reading —
what the schedule is read against, and what a test's fake clock returns — is
interpreted as local time before conversion (`_stamp`), so the instant
comparison against `last_fired_at` is sound. Writing it as UTC by accident would
push `last_fired_at` hours into the future on any non-UTC machine and silently
delay every routine; `test_routines.py` pins the slot math with a fake clock for
that reason.

## Staying awake (the 24H contract)

A routine only fires if the machine is awake at its slot. The daemon cannot run
code on a sleeping laptop, but it can refuse to *offer* to sleep while it has
work queued, and that is what `keepawake.SleepGuard` does:

| Platform | Holder |
| --- | --- |
| macOS | `caffeinate -i -w <daemon pid>` (`PreventUserIdleSystemSleep`; exits with us) |
| Linux | `systemd-inhibit --what=idle:sleep --who=nini --why="enabled routines" --mode=block sleep infinity` |
| anything else, or the binary is missing | no-op, one `INFO` line: 24H firing is then **not** guaranteed |

The guard is a child process, spawned detached (`start_new_session`, stdio to
`/dev/null`) and terminated on release, so a crashed or `SIGKILL`ed daemon
cannot leave an assertion behind on macOS (`-w <pid>` ties it to our lifetime).

**When it is held.** `RoutineScheduler` calls `keepawake.sync(enabled)` — "are
there enabled routines?" — on boot (before the first tick, so a laptop closed in
the first 20 s is still covered), on every tick, and with `false` on `stop()`.
State, not callers, is the ref-count: a routine created in the console raises
the assertion within one tick and the last one disabled or deleted drops it,
with no route having to remember to tell the guard. `acquire`/`release` are
idempotent; an assertion whose holder died (`caffeinate` killed, systemd gone)
is re-armed on the next sync.

**What it is not.** No `sudo`, no power-management writes, no "keep the display
on", no assertion while every routine is disabled or the table is empty —
battery cost only when a routine is actually armed. A failed spawn (busy box,
`ENOENT`, sandbox) is logged at `WARNING` and swallowed: a missing back-end
must never keep the daemon from booting, and never takes the scheduler down.

## The API

Host-only. No `ROUTE_RULES` entry exists for `/api/routines`, and an unmatched
path is a deny for a guest (§43) — a routine is the machine owner's standing
instruction to spend the owner's model quota, so the allow-list carve-out that
lets the host through is deliberate. `test_routines_are_host_only` asserts
`required_capabilities(...) is None` for every method.

The capability bits are about the daemon, not the caller: `routines` and
`routines.scheduler` in `/api/info.capabilities` are byte-identical for host
and guest (T824), and are advertised to a guest as well. Seeing the bit grants
nothing — a guest's `effective` matrix carries no routines bit, and
`GET /api/routines` answers `403 guest_forbidden`
(`test_guests_see_the_routines_bits_but_still_get_no_route`).

| Method | Path | Answer |
| --- | --- | --- |
| `GET` | `/api/routines` | `{items, total}` ordered by `createdAt, id` |
| `POST` | `/api/routines` | `{ok, routine}`; **`422 routine_acknowledgement_required`** when `acknowledged` is not `true` (`details.field`), other `422` names the field, `409 routines_full` |
| `PATCH` | `/api/routines/{id}` | `{ok, routine}`; only supplied keys move (`exclude_unset`); unknown id → `404` |
| `DELETE` | `/api/routines/{id}` | `{ok, removed}` (deleting an absent id is `removed: false`, not `404`) |
| `POST` | `/api/routines/{id}/run` | `{ok, routine, sessionId, error}` — the explicit "do it now" button |
| `GET` | `/api/routines/{id}/runs` | `{items, total}` newest first (`?limit=`, default 50, capped at 200); unknown id → `404` |

`…/run` shares the scheduler's `fire()` path, so `last_session_id` / `last_error`
and the ledger row mean the same thing either way; `ok` is `lastError is None`
and a failed or skipped run is still a `200` (the write happened) with `error`
filled in.

`POST /api/routines` is **gated on the one-time acknowledgement**. A routine
runs unsupervised, so an un-acknowledged create is refused with
`422 routine_acknowledgement_required` instead of letting a routine look armed
while its first tool call parks forever. That single confirmation at create time
is what the loop later reuses; there is no per-run approval.

`GET /api/info` advertises the feature so a client can decide whether to render
it (§21.8 — no bit, no entry):

* `routines` — the CRUD, `…/run` and `…/runs` endpoints exist on this daemon;
* `routines.scheduler` — `settings.routines_tick_s > 0`, i.e. routines fire on
  their own. With `routines_tick_s = 0` the endpoints still work but nothing
  fires by itself, and the bit is absent so a client can say so instead of
  promising a 24H routine the daemon never runs.

Every write publishes `routines.changed` with `action =
created|updated|deleted|fired|failed` on the shared stream when one exists. A
daemon without a stream (a test app, a bare double) still serves the write; a
publish that raises is logged, never propagated (`publisher_for`).

## The CLI

`nini routine` (`apps/nini-cli/nini_cli/commands/routine_cmd.py`) is the
terminal path to the same routes — it talks to them directly with the bearer
token instead of waiting for the Python SDK to learn `/api/routines`:

| Command | Route |
| --- | --- |
| `nini routine ls [--json]` | `GET /api/routines` |
| `nini routine add NAME SCHEDULE PROMPT --yes [--cwd C] [--model M] [--disabled] [--json]` | `POST /api/routines` (sends `acknowledged: true`) |
| `nini routine rm ID [--json]` | `DELETE /api/routines/{id}` |
| `nini routine run ID [--json]` | `POST /api/routines/{id}/run` |
| `nini routine runs ID [--limit N] [--json]` | `GET /api/routines/{id}/runs` |
| `nini routine enable ID [--json]` / `disable ID` | `PATCH /api/routines/{id}` |

`add` refuses to send without `--yes` (exit `2`, nothing on the wire) — the
acknowledgement is the create-time confirmation the firing path reuses. Exit
codes: `0` ok, `1` no daemon / HTTP error / the run did not start, `2` usage.
`--json` prints the route payload verbatim, so `runs --json` is the scriptable
notice outlet.

## What is deliberately not here

* **No timezone per routine.** The schedule reads the machine's local clock.
  One daemon runs on one machine, and "08:00 where the machine stands" is the
  only reading that stays true across a trip or a DST shift.
* **No archive of past runs.** The ledger keeps the newest 200 receipts per
  routine and nothing more; the full record of a run is the session it opened.
* **No guest path.** See above.
