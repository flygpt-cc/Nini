/**
 * The FTS5 search table and the capability probe that decides whether it may
 * exist at all (infrastructure, SQLite only — but driver-neutral).
 *
 * Why this DDL is **not** in `schema.sql` (design §5.3 / §6.1, P0-1)
 * ------------------------------------------------------------------
 * `schema.sql` is the one artefact every platform runs, and `migrate.ts`'s
 * `applySchema()` runs it inside a single transaction from `open()`. An FTS5
 * virtual table is only creatable when the SQLite **build** has FTS5 compiled
 * in and the driver exposes the module — a property of the platform, not of our
 * schema. `expo-sqlite` / `op-sqlite` / the WASM builds are exactly the places
 * where that is unverified. If the statement sat in `schema.sql`, a build
 * without FTS5 would make `open()` throw ⇒ **the app does not start** — while
 * the correct outcome is only "search is unavailable".
 *
 * So it lives here, one definition, next to its probe: `applyCapabilities()`
 * (next slice) runs `probeSearch()` first and only then `exec(SEARCH_DDL)`.
 * "Pure DDL" in this package means *success does not depend on compile options
 * or connection settings*, and this statement fails that test by construction.
 *
 * Why the probe uses `temp.` tables
 * ---------------------------------
 * A probe must not leave anything behind in the database it is checking — the
 * whole point is that the main schema stays exactly as `schema.sql` made it.
 * `CREATE VIRTUAL TABLE temp.<name>` puts both the virtual table and its shadow
 * tables in the *temp* schema, which is per-connection and disappears with it;
 * `sqlite_master` is never touched. Each probe drops its table immediately, and
 * the tests assert `temp.sqlite_master` has no `__probe*` rows afterwards.
 *
 * Why no step is allowed to throw (design §6.3)
 * ---------------------------------------------
 * `probeSearch()` is called from `open()`. Any escaping error would turn
 * "search is unavailable" back into "the app does not start", which is the bug
 * this whole slice exists to avoid. Every step is therefore individually
 * caught and reduced to a boolean plus one readable reason string; a driver
 * that throws `no such module: fts5` on *everything* still yields a normal
 * `{ capability: 'none', reason }` value.
 *
 * Why all three probes run even after one fails
 * ---------------------------------------------
 * No short-circuit: the three booleans are the diagnostic ("this build has FTS5
 * but no trigram tokenizer" is a different story from "no FTS5 at all"), and
 * they are what the next slice stores in `meta.search_capability` and what an
 * ops gate prints. Running the extra two statements costs microseconds.
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §5.3 (DDL shape), §6 (capability probe / degradation), §17.1 (measured facts:
 * node:sqlite 3.54.1 supports fts5 + `tokenize='trigram'` + `content=''` with
 * `contentless_delete=1`).
 */

import type { SqlExecutor } from './executor';

/**
 * The one and only definition of the search table.
 *
 * `content=''` + `contentless_delete=1`: the text is indexed but **not stored**
 * (the body stays in `parts`), and rows can be deleted by `rowid` — a plain
 * contentless table rejects `DELETE` outright. `tokenize='trigram'` is what
 * makes Chinese substring search possible at ≥3 characters (§4, §6.2).
 *
 * `IF NOT EXISTS` keeps it idempotent (§5.0), so re-opening a database that
 * already has the table is a no-op rather than an error.
 *
 * Deliberately **not** in `schema.sql`: it depends on the SQLite compile
 * options of the hosting platform (see this file's header).
 */
export const SEARCH_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS parts_fts USING fts5(text, content='', contentless_delete=1, tokenize='trigram');`;

/**
 * What the platform under us can do, and therefore what search may do.
 *
 * The three booleans are *independent* observations (they stay meaningful on a
 * partially capable build); `capability` is the single product decision derived
 * from them, because §6.2 requires a *usable* search or none — an FTS5 table
 * without the trigram tokenizer cannot answer Chinese substring queries, so it
 * is `'none'`, not a degraded `'fts5'`.
 */
export type SearchProbe = {
  /** FTS5 module creatable in this build/driver. */
  fts5: boolean;
  /** `tokenize='trigram'` accepted (the CJK substring requirement). */
  trigram: boolean;
  /** `content=''` + `contentless_delete=1` accepted (deletable contentless FTS). */
  contentlessDelete: boolean;
  /** `'fts5'` only when all three hold; otherwise `'none'` (never a guess). */
  capability: 'fts5' | 'none';
  /** One readable line naming every failed step, for logs / the ops gate. */
  reason?: string;
};

/** A single step's verdict: either fine, or a driver message to quote. */
type StepResult = { ok: true } | { ok: false; message: string };

/**
 * Probe temp tables. All names share the `__probe` prefix so a leak (which the
 * tests assert cannot happen) would be trivially findable.
 */
const PROBE_FTS5 = '__probe_fts5';
const PROBE_TRIGRAM = '__probe_trigram';
const PROBE_CONTENTLESS = '__probe_contentless_delete';

/** A driver message that is safe to put in a log line, whatever was thrown. */
function messageOf(error: unknown): string {
  try {
    if (error instanceof Error && error.message) return error.message;
    return String(error);
  } catch {
    // `String()` itself can throw on a hostile object (no `toString`, no
    // `valueOf`); a probe must not fail because its error message was odd.
    return 'unknown error';
  }
}

/**
 * `CREATE VIRTUAL TABLE temp.<name> USING fts5(<body>)`, then drop it.
 *
 * Drop failures are swallowed on purpose: a table that was created in `temp`
 * cannot outlive the connection, and a driver that accepts `CREATE` but rejects
 * `DROP` should still be *reported as capable* rather than failing the probe.
 */
async function createTempFtsTable(
  exec: SqlExecutor,
  name: string,
  body: string,
): Promise<StepResult> {
  try {
    await exec.exec(`CREATE VIRTUAL TABLE temp.${name} USING fts5(${body})`);
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
  try {
    await exec.exec(`DROP TABLE temp.${name}`);
  } catch {
    // See above: the temp schema dies with the connection anyway.
  }
  return { ok: true };
}

/**
 * Is FTS5 usable here?
 *
 * Two signals, because neither alone is trustworthy:
 *
 *   - `pragma_compile_options` is the *declared* answer, but the pragma can be
 *     compiled out (`SQLITE_OMIT_INTROSPECTION_PRAGMAS`) and an FTS5 loaded as
 *     a run-time extension need not appear in the option list;
 *   - creating a plain `fts5(x)` temp table is the *behavioural* answer.
 *
 * The option list is the fast path and the behavioural probe is the fallback:
 * `ok` as soon as either says yes. Trying the table first would be marginally
 * more honest and one statement slower on every `open()`; reading the list
 * first costs one query and lets a build that *declares* FTS5 skip the DDL.
 * The fallback is what keeps a false negative impossible — a build whose options
 * are hidden, or whose FTS5 arrives as a run-time extension, still gets a real
 * `CREATE … USING fts5` before being called incapable.
 */
async function probeFts5(exec: SqlExecutor): Promise<StepResult> {
  let listed = false;
  try {
    const row = await exec.get<{ n: unknown }>(
      "SELECT count(*) AS n FROM pragma_compile_options WHERE compile_options LIKE '%ENABLE_FTS5%'",
    );
    listed = Number(row?.n ?? 0) > 0;
  } catch {
    // Introspection pragma compiled out — the structural probe below decides.
  }
  if (listed) return { ok: true };

  const structural = await createTempFtsTable(exec, PROBE_FTS5, 'x');
  if (structural.ok) return { ok: true };
  return { ok: false, message: structural.message };
}

/**
 * Probe the three capabilities, never throwing.
 *
 * Runs on whatever `SqlExecutor` the platform supplied (Node / `rusqlite` /
 * WASM / `expo-sqlite`); it knows no driver and touches nothing outside the
 * temp schema. Awaited sequentially: an async driver may serialise statements
 * internally, and there is nothing to gain from racing three DDL statements.
 */
export async function probeSearch(exec: SqlExecutor): Promise<SearchProbe> {
  const failures: string[] = [];

  const fts5 = await probeFts5(exec);
  if (!fts5.ok) failures.push(`fts5 not available: ${fts5.message}`);

  const trigram = await createTempFtsTable(exec, PROBE_TRIGRAM, "x, tokenize='trigram'");
  if (!trigram.ok) failures.push(`trigram tokenizer not available: ${trigram.message}`);

  const contentlessDelete = await createTempFtsTable(
    exec,
    PROBE_CONTENTLESS,
    "x, content='', contentless_delete=1",
  );
  if (!contentlessDelete.ok) {
    failures.push(`contentless_delete not available: ${contentlessDelete.message}`);
  }

  if (failures.length === 0) {
    return { fts5: true, trigram: true, contentlessDelete: true, capability: 'fts5' };
  }
  return {
    fts5: fts5.ok,
    trigram: trigram.ok,
    contentlessDelete: contentlessDelete.ok,
    capability: 'none',
    reason: failures.join('; '),
  };
}

/**
 * Drop `parts_fts` if it is there, tolerating a build that cannot even *see*
 * fts5 tables.
 *
 * Measured on this driver (T614): on a build without the FTS5 module,
 * `DROP TABLE IF EXISTS parts_fts` fails with `no such module: fts5` — the
 * parser resolves the virtual table's module before it checks whether the name
 * exists, so `IF EXISTS` does not save it. That state is exactly the one
 * `dropSearchTables()` is meant to tolerate: there is no FTS5 table to drop, and
 * a wipe / migration must not fail because of it.
 *
 * The catch is unconditional rather than matched on the message: message text is
 * not a contract of any driver we support, and the only caller (`migrate.ts`'s
 * v3 → v4 rebuild, next slice) has nothing useful to do with the error either
 * way. A table that is really stuck will be reported by the *probe* — the probe
 * is the thing allowed to say "no".
 */
export async function dropSearchTables(exec: SqlExecutor): Promise<void> {
  try {
    await exec.exec('DROP TABLE IF EXISTS parts_fts');
  } catch {
    // A build without fts5 cannot drop an fts5 virtual table; skip it.
  }
}
