# Routines — a prompt plus a cron plan, fired by the daemon

Status: implementation, 2026-12-24. Code: `packages/nini-core/nini_core/schedule.py`
(the cron subset), `apps/nini-service/nini_service/routines_api.py` (store,
scheduler, `/api/routines`).

## Why

The daemon already survives the terminal closing. A **routine** is the other
half: the daemon does something *without anyone asking at 08:00*. One routine is
a standing instruction from the machine owner — a name, a schedule, and a
prompt — and every firing is an ordinary host turn in a brand-new session.

## The row

```
{ id, name, schedule, prompt, cwd?, model?, enabled,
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
(`runtime.create_session`), send the prompt as a host turn
(`runtime.prompt`), then record `last_fired_at`, `last_session_id`,
`last_error`. A routine never reuses yesterday's context, and its session shows
up in the normal session list.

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

## The API

Host-only. No `ROUTE_RULES` entry exists for `/api/routines`, and an unmatched
path is a deny for a guest (§43) — a routine is the machine owner's standing
instruction to spend the owner's model quota, so the allow-list carve-out that
lets the host through is deliberate. `test_routines_are_host_only` asserts
`required_capabilities(...) is None` for every method.

| Method | Path | Answer |
| --- | --- | --- |
| `GET` | `/api/routines` | `{items, total}` ordered by `createdAt, id` |
| `POST` | `/api/routines` | `{ok, routine}`; `422` names the field, `409 routines_full` |
| `PATCH` | `/api/routines/{id}` | `{ok, routine}`; only supplied keys move (`exclude_unset`); unknown id → `404` |
| `DELETE` | `/api/routines/{id}` | `{ok, removed}` (deleting an absent id is `removed: false`, not `404`) |
| `POST` | `/api/routines/{id}/run` | `{ok, routine, sessionId, error}` — the explicit "do it now" button |

`…/run` shares the scheduler's `fire()` path, so `last_session_id` / `last_error`
mean the same thing either way; `ok` is `lastError is None` and a failed run is
still a `200` (the write happened) with `error` filled in.

Every write publishes `routines.changed` with `action =
created|updated|deleted|fired|failed` on the shared stream when one exists. A
daemon without a stream (a test app, a bare double) still serves the write; a
publish that raises is logged, never propagated (`publisher_for`).

## What is deliberately not here

* **No timezone per routine.** The schedule reads the machine's local clock.
  One daemon runs on one machine, and "08:00 where the machine stands" is the
  only reading that stays true across a trip or a DST shift.
* **No per-routine history table.** The last attempt's timestamp, session id and
  error are on the row; the full record of a run is the session it opened.
* **No guest path.** See above.
