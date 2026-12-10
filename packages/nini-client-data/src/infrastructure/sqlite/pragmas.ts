/**
 * SQLite pragmas, owned by the **executor** rather than by the schema
 * (infrastructure, shared by every SQLite adapter).
 *
 * A pragma is not DDL: `journal_mode` is a property of the *VFS* a driver opened,
 * not of the database file, and the same line is harmless on one platform and
 * fatal on another. The browser case is the sharpest: the only VFS available to
 * the WASM build is `opfs-sahpool`, which **does not support WAL** — a
 * `PRAGMA journal_mode = WAL` there is rejected or silently downgraded, and a
 * multi-statement `exec()` that mixes it with DDL behaves differently from one
 * driver to the next.
 *
 * So:
 *
 *   - `schema.sql` and `migrate-v2-v3.sql` contain **no pragma at all** except
 *     `PRAGMA user_version` (which is a stored value, not a connection setting);
 *   - `applySchema()` / `migrateV2ToV3()` only run DDL + stamp the version;
 *   - each executor picks its own list from this table when it opens the
 *     database (`NodeSqlExecutor` does it in its constructor, after
 *     `DatabaseSync` has opened).
 *
 * A browser/RN executor is deliberately **not** represented here: it must decide
 * for itself (`opfs-sahpool`: no WAL; RN `expo-sqlite`: its own defaults), and a
 * guessed list would be worse than none. This table only names what the Node
 * driver does, so the choice is visible in one place instead of being an inline
 * string buried in a constructor.
 */
export const PRAGMAS = {
  /** A database file on disk: WAL is a real speedup and busy_timeout matters. */
  file: [
    'PRAGMA journal_mode = WAL',
    'PRAGMA synchronous = NORMAL',
    'PRAGMA busy_timeout = 5000',
  ],
  /**
   * `:memory:` — WAL does not apply (SQLite ignores it), so only the lock
   * timeout is kept: it costs nothing and keeps concurrent opens from failing
   * loudly for a reason that never happens in a single-process test.
   */
  memory: ['PRAGMA busy_timeout = 5000'],
} as const;

/** The pragmas for a database path (`':memory:'` is not a file). */
export function pragmasFor(path: string): readonly string[] {
  return path === ':memory:' ? PRAGMAS.memory : PRAGMAS.file;
}
