# Shared session timeline fixture

`timeline-75.json` is the cross-client contract for the session list. If one
client changes page size, day grouping, ordering or pinned placement, its test
fails here first.

## Shape

- 75 unique sessions over four **local** days: 18 today, 25 yesterday, 18 on
  `2026-12-01`, 12 on `2026-11-30`; 2 of them pinned.
- Pages: 30 / 30 / 15 (`page_limit: 30`).
- `duplicate_rows` replays three rows that a defensive client must collapse by
  id (the service should not send them, but cached pages and old responses do).
- `expected` is the assertion table: unique count, page sizes, duplicate count,
  pinned count, and the ordered group keys with counts.

## Timezone rule

`updated_at`, `pinned_at` and `now` are **naive local ISO strings** (no `Z`, no
offset). Tests must not convert them to UTC: the UI groups by the user's local
calendar day, and the fixture must produce the same groups in every timezone.

## Consumers

| Client | Test |
| --- | --- |
| Web | `apps/web/scripts/session-timeline-fixture.test.mjs` |
| App | `apps/mobile/scripts/session-timeline-fixture.test.mjs` (N110) |
| TUI | `apps/nini-cli/tests/test_tui_timeline_fixture.py` (N108) |

Each consumer reads the JSON from the repository root and runs its own pure
grouping function; no client is allowed to import another client's code.
