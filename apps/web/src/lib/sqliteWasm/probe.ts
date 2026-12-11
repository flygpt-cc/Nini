/**
 * "What is this database, really?" — the probe that answers, in structured form,
 * the three questions the local layer must not guess at:
 *
 *   - `select sqlite_version()` — which engine is behind the executor (the wasm
 *     build and the Node driver are not the same release, and a migration that
 *     assumes a version must see the real one);
 *   - `PRAGMA cipher_version` — **expected to be empty on the web**. SQLCipher is
 *     the desktop story (`nini-client-db-rs`); a browser store is protected by
 *     the origin sandbox, not by a key. A non-empty answer here would mean
 *     someone shipped a cipher build without telling the storage layer.
 *   - `CREATE VIRTUAL TABLE … USING fts5(…)` + `MATCH` — FTS5 is a compile-time
 *     option, not a promise: the whole point of moving the web store to SQLite is
 *     that search stops being a JavaScript scan, so if the build lacks FTS5 the
 *     caller must know *before* it writes an index.
 *
 * It never throws: every part is caught and recorded, so a probe against a broken
 * database still returns a report (with `ok: false` and the reasons) instead of
 * turning a diagnostic into a crash.
 */

import type { SqlExecutor } from '@nini/client-data/sqlite/executor';

export interface SqliteProbeReport {
  /** `sqliteVersion !== null && fts5 && fts5Match`. */
  readonly ok: boolean;
  readonly sqliteVersion: string | null;
  /** `PRAGMA cipher_version` — `null` when the build is not SQLCipher (the web case). */
  readonly cipherVersion: string | null;
  /** `cipherVersion !== null` (kept explicit so a caller cannot misread `null`). */
  readonly encrypted: boolean;
  /** `CREATE VIRTUAL TABLE … USING fts5` succeeded. */
  readonly fts5: boolean;
  /** The FTS5 `MATCH` query returned the row that was inserted. */
  readonly fts5Match: boolean;
  /** `PRAGMA journal_mode` — evidence that this VFS did not silently enter WAL. */
  readonly journalMode: string | null;
  /** One line per failed check, in the order they can fail. */
  readonly errors: readonly string[];
}

/** One probe row, always dropped in `finally` so a failed run leaves nothing behind. */
const PROBE_INSERT = 'alpha beta gamma delta';

export async function probeSqlite(exec: SqlExecutor): Promise<SqliteProbeReport> {
  const errors: string[] = [];

  let sqliteVersion: string | null = null;
  try {
    const row = await exec.get<{ version: string }>('select sqlite_version() as version');
    sqliteVersion = row?.version ?? null;
    if (sqliteVersion === null) errors.push('select sqlite_version() returned no row');
  } catch (error) {
    errors.push(`select sqlite_version(): ${messageOf(error)}`);
  }

  // A `PRAGMA` that is unknown to the build returns **no rows** rather than
  // failing: both "no SQLCipher" and "no such pragma" read as `null` here, which
  // is the answer the web wants either way.
  let cipherVersion: string | null = null;
  try {
    const row = await exec.get<{ cipher_version?: string }>('PRAGMA cipher_version');
    const value = row?.cipher_version;
    cipherVersion = typeof value === 'string' && value.length > 0 ? value : null;
  } catch (error) {
    errors.push(`PRAGMA cipher_version: ${messageOf(error)}`);
  }

  let journalMode: string | null = null;
  try {
    const row = await exec.get<{ journal_mode?: string }>('PRAGMA journal_mode');
    journalMode = typeof row?.journal_mode === 'string' ? row.journal_mode : null;
  } catch (error) {
    errors.push(`PRAGMA journal_mode: ${messageOf(error)}`);
  }

  const fts5 = await probeFts5(exec, errors);

  return {
    ok: sqliteVersion !== null && fts5.create && fts5.match,
    sqliteVersion,
    cipherVersion,
    encrypted: cipherVersion !== null,
    fts5: fts5.create,
    fts5Match: fts5.match,
    journalMode,
    errors,
  };
}

/**
 * The FTS5 half, in the `temp` schema under a name nobody else can be using: a
 * probe must not touch (or need) the application schema, and `temp` means a
 * crash mid-probe cannot leave a stray table in the real database.
 */
async function probeFts5(
  exec: SqlExecutor,
  errors: string[],
): Promise<{ create: boolean; match: boolean }> {
  const table = `temp.fts5_probe_${Math.random().toString(36).slice(2, 10)}`;
  let create = false;
  let match = false;
  try {
    await exec.exec(`CREATE VIRTUAL TABLE ${table} USING fts5(body)`);
    create = true;
    await exec.run(`INSERT INTO ${table} (body) VALUES (?)`, [PROBE_INSERT]);
    // `MATCH` is matched against the table's own (hidden) name column, not the
    // qualified `temp.…` path: `WHERE temp.t MATCH ?` is not valid FTS5 syntax.
    const hits = await exec.all<{ body: string }>(
      `SELECT body FROM ${table} WHERE ${table.replace(/^temp\./, '')} MATCH ?`,
      ['beta'],
    );
    match = hits.length === 1 && String(hits[0]?.body ?? '').includes('beta');
    if (!match) errors.push(`fts5 MATCH 'beta' returned ${hits.length} row(s)`);
  } catch (error) {
    errors.push(`fts5: ${messageOf(error)}`);
  } finally {
    try {
      await exec.exec(`DROP TABLE IF EXISTS ${table}`);
    } catch {
      // The temp schema dies with the connection; a failed DROP is not a finding.
    }
  }
  return { create, match };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
