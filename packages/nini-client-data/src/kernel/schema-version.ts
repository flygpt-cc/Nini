/**
 * The one schema version number this package speaks (kernel layer, order −1).
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §5.4 (schema lifecycle) + §14.11 (one version, three implementations).
 *
 * Why `kernel/` and not `domain/`: the three adapters that stamp this number
 * live in `infrastructure/` (order 0), and the contract/port it belongs to
 * lives in `domain/` (order 1). Putting it in `domain` would make infrastructure
 * depend **upward** onto domain — the layering violation §13.4 forbids.
 * `kernel/` is order −1 with no imports at all, so domain and infrastructure may
 * both read it, and `scripts/contract.mjs` may read it too.
 *
 * Why one number and not one per implementation: `meta.schema_version` is the
 * runtime contract of *the port*, not of an adapter. Three implementations each
 * stamping their own digit is how the SQLite/IndexedDB/memory split (4/3/3)
 * happened in the first place. Every implementation now stamps exactly this:
 *
 *   - `SQLITE_SCHEMA_VERSION` in `sqlite/migrate.ts` (SQLite, `meta` + `user_version`);
 *   - `DB_VERSION` in `storage-indexeddb.ts` (IndexedDB, the `open()` version);
 *   - `meta.schema_version` in `storage-memory.ts` (no store version of its own).
 *
 * Bumping it means bumping every migration ladder in the same commit, which is
 * the point: the number is not allowed to drift per adapter again.
 *
 * v5 adds the two vector tables (`part_vectors`, `session_vector`, §14.13) and
 * nothing else: no column, no index, no store. A v4 file upgrades to it by
 * `applySchema()` — every statement is `CREATE … IF NOT EXISTS`, so the tables
 * are simply added and the rows are kept — never by the v3 wipe ladder.
 */
export const SCHEMA_VERSION = 5;
