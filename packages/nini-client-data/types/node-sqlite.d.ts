/**
 * Minimal `node:sqlite` surface used by `@nini/client-data/sqlite`.
 *
 * Lives outside `src/` on purpose: the package compiles with `"types": []` so
 * that `domain/*` and `application/*` cannot reach a platform global by
 * accident, and a `.d.ts` inside `src/` would be emitted into `dist/` (where
 * `scripts/build.mjs` rejects unexpected files). The SQLite adapter pulls this
 * in with a single `/// <reference path="../../../types/node-sqlite.d.ts" />`
 * (see `src/infrastructure/sqlite/executor-node.ts`), so only the one file that
 * speaks to SQLite ever sees a Node-shaped API.
 *
 * Deliberately narrow: only what `storage-sqlite` calls. `node:sqlite` ships
 * with Node ≥ 22.5 (stable in 24); `DatabaseSync` there *is* the SQLite C
 * library — no native module to build.
 */
declare module 'node:sqlite' {
  export type SqliteValue = string | number | bigint | null | Uint8Array;

  export interface StatementSync {
    get(...params: SqliteValue[]): Record<string, unknown> | undefined;
    all(...params: SqliteValue[]): Array<Record<string, unknown>>;
    run(...params: SqliteValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  }

  export class DatabaseSync {
    constructor(path: string, options?: { open?: boolean; readOnly?: boolean; enableForeignKeyConstraints?: boolean });
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
    readonly isOpen: boolean;
  }
}
