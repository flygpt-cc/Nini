/**
 * "Can this browser run SQLite over OPFS at all?" — asked **before** a worker is
 * created, so the answer is a sentence the UI can show instead of a blank page.
 *
 * The two questions are not interchangeable, and each one fails in its own way:
 *   - `Worker`            — `opfs-sahpool` only works off the main thread (it
 *                           needs synchronous access handles);
 *   - `navigator.storage.getDirectory` — the OPFS root; absent on old Safari and
 *                           in insecure contexts.
 *
 * Only those two are **hard**: without either one the VFS cannot run, and the
 * executor refuses up front with a typed error instead of failing deep inside a
 * worker.
 *
 * ## T653: isolation is a diagnostic, not a gate
 *
 * T652 measured (`e2e:sqlite-wasm`, Chrome headless, SQLite 3.55.0) that
 * `opfs-sahpool` runs on a **non-isolated** page: the same run opened the pool,
 * wrote a row and made an FTS5 `MATCH` hit without COOP/COEP. So
 * `crossOriginIsolated === false` and a missing `SharedArrayBuffer` are
 * **reported** (`diagnostics`) and never refused:
 *
 *   - COOP/COEP is a *deployment* choice — it constrains every cross-origin
 *     request the console makes (a remote-mode service, an image CDN), so
 *     requiring it here would silently trade the whole console's asset policy
 *     for the local store. The local store is optional by design; the console
 *     is not.
 *   - A store that only works on pages with two headers is a store that is off
 *     on most deployments. T653's rule is the reverse: use wasm SQLite wherever
 *     it boots, and fall back to IndexedDB when it does not (`./localBoot.ts`).
 *   - `SharedArrayBuffer` is only available on isolated pages, so in practice
 *     both diagnostics travel together. The executor no longer needs one — the
 *     data plane is `postMessage` + the pool's own synchronous handles.
 *
 * Keeping them as diagnostics keeps the evidence: `localBootStats().wasm`
 * reports exactly which of the four facts held when this console booted, and a
 * future regression ("it stopped working only when we turned COOP off") is one
 * look away instead of one debugging session away.
 *
 * Nothing here throws and nothing here touches the DOM beyond reading globals:
 * the caller decides whether an unsupported environment is a warning (keep using
 * the remote path) or an error.
 */

/** Why the environment **cannot** run the OPFS executor. Stable strings, not prose. */
export type SqliteWasmUnsupportedReason = 'no-worker' | 'no-opfs';

/** Measured capabilities that are reported but do not decide anything (T653). */
export type SqliteWasmDiagnostic = 'no-shared-array-buffer' | 'not-cross-origin-isolated';

export interface SqliteWasmEnvironment {
  /** `reasons.length === 0` — the VFS can run. */
  readonly supported: boolean;
  /** Hard failures only (no `Worker` / no OPFS root). */
  readonly reasons: readonly SqliteWasmUnsupportedReason[];
  /** Reported, never blocking: isolation and `SharedArrayBuffer` (see the header). */
  readonly diagnostics: readonly SqliteWasmDiagnostic[];
  /** `typeof Worker === 'function'`. */
  readonly worker: boolean;
  /** `navigator.storage.getDirectory` exists (OPFS root is reachable). */
  readonly opfs: boolean;
  readonly sharedArrayBuffer: boolean;
  readonly crossOriginIsolated: boolean;
  /** Reported, never blocking: without it OPFS is missing anyway. */
  readonly secureContext: boolean;
}

/** The subset of `globalThis` this probe reads, so a test can pass a fake. */
interface ProbeScope {
  Worker?: unknown;
  SharedArrayBuffer?: unknown;
  crossOriginIsolated?: unknown;
  isSecureContext?: unknown;
  navigator?: { storage?: { getDirectory?: unknown } };
}

export function detectSqliteWasmEnvironment(scope?: unknown): SqliteWasmEnvironment {
  const host = (scope ?? globalThis) as ProbeScope;
  const worker = typeof host.Worker === 'function';
  const opfs = typeof host.navigator?.storage?.getDirectory === 'function';
  const sharedArrayBuffer = typeof host.SharedArrayBuffer === 'function';
  const crossOriginIsolated = host.crossOriginIsolated === true;
  const secureContext = host.isSecureContext === true;

  const reasons: SqliteWasmUnsupportedReason[] = [];
  if (!worker) reasons.push('no-worker');
  if (!opfs) reasons.push('no-opfs');

  const diagnostics: SqliteWasmDiagnostic[] = [];
  if (!sharedArrayBuffer) diagnostics.push('no-shared-array-buffer');
  if (!crossOriginIsolated) diagnostics.push('not-cross-origin-isolated');

  return {
    supported: reasons.length === 0,
    reasons,
    diagnostics,
    worker,
    opfs,
    sharedArrayBuffer,
    crossOriginIsolated,
    secureContext,
  };
}

/** One line per missing capability, for a log line or a dialog body. */
export function describeUnsupportedEnvironment(environment: SqliteWasmEnvironment): string {
  const details: Record<SqliteWasmUnsupportedReason, string> = {
    'no-worker': 'Web Worker is unavailable',
    'no-opfs': 'navigator.storage.getDirectory (OPFS) is unavailable',
  };
  return environment.reasons.map((reason) => details[reason]).join('; ');
}

/**
 * The non-blocking half: what the page lacks that might matter later. Empty on
 * an isolated page, and never a reason to refuse — see the header.
 */
export function describeEnvironmentDiagnostics(environment: SqliteWasmEnvironment): string {
  const details: Record<SqliteWasmDiagnostic, string> = {
    'no-shared-array-buffer': 'SharedArrayBuffer is unavailable',
    'not-cross-origin-isolated':
      'the page is not cross-origin isolated (no COOP: same-origin + COEP: require-corp)',
  };
  return environment.diagnostics.map((reason) => details[reason]).join('; ');
}
