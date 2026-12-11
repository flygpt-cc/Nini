/**
 * The browser smoke page for the OPFS `SqlExecutor` (`e2e-sqlite-wasm.mjs`
 * drives it). **Not** part of the console bundle: the e2e builds this directory
 * with the real `apps/web/vite.config.ts`, so what runs is the same worker/wasm
 * asset pipeline the app will use once T653 wires the executor in.
 *
 * Phases (via `?phase=`):
 *
 *   write    — open the OPFS database, write a plain row, create an FTS5 table
 *              and make a `MATCH` hit, run `probe()`, close, list OPFS.
 *   verify   — a *reloaded* page: reopen and read the row and the FTS5 hit back.
 *              Proves the bytes survived in OPFS rather than in a JS object.
 *   store    — the **real** store (`SqliteStorage` from the package, i.e. what
 *              `localBoot` hands the wasm executor) opened on this executor:
 *              schema created, FTS DDL applied, `searchCapability` reported.
 *              This is the T653 chain end to end, not a hand-written table.
 *
 * The isolation case is not a flag: it is the *server* not sending COOP/COEP.
 * T653 relaxed the gate (only a missing `Worker` / OPFS root is unsupported), so
 * a non-isolated page is expected to **run** and to report the missing isolation
 * as a diagnostic — `e2e-sqlite-wasm.mjs` phase A asserts exactly that.
 */

import {
  detectSqliteWasmEnvironment,
  describeEnvironmentDiagnostics,
  describeUnsupportedEnvironment,
  type SqliteWasmEnvironment,
} from '../../src/lib/sqliteWasm/environment';
import { createSqliteWasmExecutor } from '../../src/lib/sqliteWasm/executor';
import type { SqlOpenInfo } from '../../src/lib/sqliteWasm/protocol';
import type { SqliteProbeReport } from '../../src/lib/sqliteWasm/probe';

declare global {
  interface Window {
    __sqliteWasmSmoke?: Record<string, unknown>;
  }
}

const params = new URLSearchParams(location.search);
/**
 * Every phase takes its own database name: OPFS is per-origin, so two runs of the
 * same page see the same bytes — which is exactly what phase C relies on.
 */
const DATABASE = params.get('database') ?? 'nini-client-smoke';
const requested = params.get('phase');
const phase = requested === 'verify' || requested === 'store' ? requested : 'write';

const startedAt = Date.now();

void main();

async function main(): Promise<void> {
  const environment = detectSqliteWasmEnvironment();
  const executor = createSqliteWasmExecutor({ database: DATABASE });

  try {
    let opened: SqlOpenInfo;
    try {
      opened = await executor.ready;
    } catch (error) {
      // The degradation path the UI will use: a typed, readable refusal.
      publish(environment, {
        phase,
        opened: null,
        failure: {
          name: nameOf(error),
          message: messageOf(error),
          unsupported: isUnsupported(error),
        },
        elapsedMs: Date.now() - startedAt,
      });
      await executor.close();
      return;
    }

    let report: Record<string, unknown>;
    if (phase === 'store') report = await storePhase(executor);
    else if (phase === 'verify') report = await verifyPhase(executor, opened);
    else report = await writePhase(executor, opened);
    await executor.close();
    publish(environment, { phase, opened, ...report, elapsedMs: Date.now() - startedAt });
  } catch (error) {
    // Never a blank page: the node driver asserts on this object either way.
    publish(environment, {
      phase,
      failure: {
        name: nameOf(error),
        message: messageOf(error),
        unsupported: isUnsupported(error),
      },
      elapsedMs: Date.now() - startedAt,
    });
  }
}

/** Plain table + FTS5 table + the probe, then the OPFS listing. */
async function writePhase(
  executor: ReturnType<typeof createSqliteWasmExecutor>,
  opened: SqlOpenInfo,
): Promise<Record<string, unknown>> {
  await executor.exec(`
    CREATE TABLE IF NOT EXISTS smoke_notes (
      id    INTEGER PRIMARY KEY,
      body  TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS smoke_notes_fts USING fts5(body);
  `);
  const inserted = await executor.run('INSERT INTO smoke_notes (body) VALUES (?)', [
    'hello from opfs',
  ]);
  const rows = await executor.all<{ id: number; body: string }>(
    'SELECT id, body FROM smoke_notes ORDER BY id',
  );

  await executor.run('INSERT INTO smoke_notes_fts (body) VALUES (?)', ['alpha beta gamma delta']);
  const hits = await executor.all<{ rowid: number; body: string }>(
    'SELECT rowid, body FROM smoke_notes_fts WHERE smoke_notes_fts MATCH ?',
    ['beta'],
  );

  const probe = await executor.probe();
  const opfs = await listOpfs();

  // Where the engine and the pragmas actually landed, independent of `probe()`.
  const journalMode = await executor.get<{ journal_mode: string }>('PRAGMA journal_mode');
  const tableHash = await executor.get<{ n: number }>('SELECT count(*) AS n FROM smoke_notes');

  return {
    inserted,
    rows,
    hits,
    probe,
    journalMode: journalMode?.journal_mode ?? null,
    rowCount: tableHash?.n ?? null,
    vfs: opened.vfs,
    opfs,
  };
}

/**
 * The T653 chain: the package's `SqliteStorage` over the wasm executor.
 *
 * Everything the console does at boot — `open(scope)` (schema + migrate + FTS
 * probe + `parts_fts`), `searchCapability` — run against real OPFS. The executor
 * is closed by `SqliteStorage.close()` through `onClose`, exactly as
 * `localBoot` wires it.
 */
async function storePhase(
  executor: ReturnType<typeof createSqliteWasmExecutor>,
): Promise<Record<string, unknown>> {
  const { SqliteStorage } = await import('@nini/client-data/storage-sqlite');
  const storage = new SqliteStorage({ executor, onClose: () => executor.close() });
  const scope = { server_id: 'smoke', user_id: 'web', account_key: 'smokeaccount01' };
  try {
    await storage.open(scope);
    // The FTS index table is created *by the probe* during `open()` (T631): its
    // presence is the evidence that the DDL ran on this VFS.
    const fts = await executor.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE name = 'parts_fts'",
    );
    const version = await executor.get<{ user_version: number }>('PRAGMA user_version');
    return {
      capability: storage.searchCapability,
      ftsTable: fts?.name ?? null,
      userVersion: version?.user_version ?? 0,
    };
  } finally {
    // Stops the indexer/purger timers and terminates the worker (onClose).
    await storage.close();
  }
}

/** The reloaded page: nothing but reads, all of them from OPFS. */
async function verifyPhase(
  executor: ReturnType<typeof createSqliteWasmExecutor>,
  opened: SqlOpenInfo,
): Promise<Record<string, unknown>> {
  const rows = await executor.all<{ id: number; body: string }>(
    'SELECT id, body FROM smoke_notes ORDER BY id',
  );
  const hits = await executor.all<{ rowid: number; body: string }>(
    'SELECT rowid, body FROM smoke_notes_fts WHERE smoke_notes_fts MATCH ?',
    ['beta'],
  );
  const probe: SqliteProbeReport = await executor.probe();
  return { rows, hits, probe, vfs: opened.vfs, opfs: await listOpfs() };
}

/** Every entry under the OPFS root, so "the database is really on disk" is visible. */
async function listOpfs(): Promise<Array<{ path: string; size: number }>> {
  const entries: Array<{ path: string; size: number }> = [];
  const root = await navigator.storage.getDirectory();
  const walk = async (directory: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
    for await (const [name, handle] of directory.entries()) {
      const full = `${prefix}/${name}`;
      if (handle.kind === 'directory') {
        await walk(handle, full);
        continue;
      }
      const file = await (handle as FileSystemFileHandle).getFile();
      entries.push({ path: full, size: file.size });
    }
  };
  await walk(root, '');
  return entries;
}

function publish(environment: SqliteWasmEnvironment, payload: Record<string, unknown>): void {
  const result = {
    ...payload,
    environment,
    unsupportedDescription: environment.supported
      ? null
      : describeUnsupportedEnvironment(environment),
    diagnosticsDescription: environment.diagnostics.length
      ? describeEnvironmentDiagnostics(environment)
      : null,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    userAgent: navigator.userAgent,
  };
  window.__sqliteWasmSmoke = result;
  const out = document.getElementById('out');
  if (out) out.textContent = JSON.stringify(result, null, 2);
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnsupported(error: unknown): boolean {
  return nameOf(error) === 'SqliteWasmUnsupportedError';
}
