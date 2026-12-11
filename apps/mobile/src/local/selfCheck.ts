/**
 * On-device self-check for the encrypted local store — **opt-in at bundle time**.
 *
 * It exists because three of this slice's acceptance criteria can only be
 * proven on a real build:
 *
 *   1. `PRAGMA cipher_version` is non-empty (the binary really is SQLCipher);
 *   2. a wrong key **fails** and does not modify the file;
 *   3. with no reachable key, nothing is opened at all.
 *
 * The check is compiled in only when `EXPO_PUBLIC_NINI_LOCAL_SELFCHECK` was set
 * when the JS bundle was built (Expo inlines `process.env.EXPO_PUBLIC_*`
 * statically), so a normal build contains this module but never runs it. That
 * keeps it out of a user's launch path without hiding it in a `__DEV__` branch
 * that a Release build could not exercise — which is exactly the build under
 * test.
 *
 * Usage (see the task report for the exact commands):
 *
 *   EXPO_PUBLIC_NINI_LOCAL_SELFCHECK=full     create/open/marker/wrong-key
 *   EXPO_PUBLIC_NINI_LOCAL_SELFCHECK=wrongkey only the wrong-key attempt
 *   EXPO_PUBLIC_NINI_LOCAL_SELFCHECK=boot     the real runtime + a no-key boot
 *   EXPO_PUBLIC_NINI_LOCAL_SELFCHECK=nokey    simulated unreachable SecureStore
 *
 * Every line is one JSON object prefixed `[nini-local][selfcheck]`, so the host
 * can grep the launch console. The key itself is never logged.
 */

import { defaultDatabaseDirectory, openDatabaseAsync } from 'expo-sqlite';
import { File } from 'expo-file-system';

import { openEncryptedDatabase } from './cipher';
import { DB_KEY_SECURE_STORE_KEY, isDbKeyHex } from './key';
import { loadOrCreateDbKey, type SecureKeyValueStore } from './vault';
import { expoSecureStore } from './secureStore';
import { mobileAccountScope, mobileDatabaseName } from './scope';
import { bootMobileLocal } from './boot';

/** The key a "wrong key" run uses when no real key can be read. */
const FALLBACK_WRONG_KEY = '11'.repeat(32);

/** The diagnostic database: separate from the app's real database on purpose. */
const SELF_CHECK_SERVER = 'selfcheck';
const MARKER_TABLE = 'selfcheck_marker';

export type SelfCheckMode = 'full' | 'wrongkey' | 'boot' | 'nokey';

export function selfCheckMode(): SelfCheckMode | null {
  // Static access so Expo's babel plugin can inline the value at build time.
  const raw = process.env.EXPO_PUBLIC_NINI_LOCAL_SELFCHECK;
  if (raw === '1') return 'full';
  if (raw === 'full' || raw === 'wrongkey' || raw === 'boot' || raw === 'nokey') return raw;
  return null;
}

function log(step: string, data: Record<string, unknown> = {}): void {
  // One line per fact; the host greps `[nini-local][selfcheck]`.
  console.log(`[nini-local][selfcheck] ${JSON.stringify({ step, ...data })}`);
}

function describe(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: 'Unknown', message: String(error) };
}

function selfCheckDatabaseName(): string {
  return mobileDatabaseName(mobileAccountScope(SELF_CHECK_SERVER));
}

/** `exists` / `size` of the database file (evidence the file is on disk). */
async function fileFacts(databaseName: string): Promise<Record<string, unknown>> {
  try {
    const file = new File(defaultDatabaseDirectory as string, databaseName);
    return { exists: file.exists, size: file.size };
  } catch (error) {
    return { exists: null, size: null, statError: describe(error).message };
  }
}

async function realKey(store: SecureKeyValueStore): Promise<{ keyHex: string; created: boolean }> {
  return loadOrCreateDbKey(store);
}

/** A key guaranteed to differ from `keyHex` by one hex digit. */
function wrongKeyFor(keyHex: string | null): string {
  const base = keyHex !== null && isDbKeyHex(keyHex) ? keyHex : FALLBACK_WRONG_KEY;
  return (base[0] === '0' ? '1' : '0') + base.slice(1);
}

/**
 * `full`: open with the real key, write a marker, then prove a wrong key fails
 * and leaves the file's size unchanged.
 */
async function runFull(store: SecureKeyValueStore): Promise<void> {
  const name = selfCheckDatabaseName();
  const before = await fileFacts(name);
  log('file-before', { database: name, ...before });

  const { keyHex, created } = await realKey(store);
  log('key', { created, source: 'expo-secure-store', bytes: keyHex.length / 2 });

  const opened = await openEncryptedDatabase({ databaseName: name, keyHex });
  log('open', { cipherVersion: opened.cipherVersion, cipherIsSqlcipher: opened.cipherVersion !== '' });
  try {
    await opened.db.execAsync(
      `CREATE TABLE IF NOT EXISTS ${MARKER_TABLE} (k TEXT PRIMARY KEY, v TEXT)`,
    );
    await opened.db.runAsync(
      `INSERT OR REPLACE INTO ${MARKER_TABLE} (k, v) VALUES ('schema_version', '5')`,
    );
    const row = await opened.db.getFirstAsync<{ v: string }>(
      `SELECT v FROM ${MARKER_TABLE} WHERE k = 'schema_version'`,
    );
    log('marker', { readable: row?.v === '5', value: row?.v ?? null });
  } finally {
    await opened.db.closeAsync();
  }

  const beforeWrong = await fileFacts(name);
  const wrong = wrongKeyFor(keyHex);
  let wrongResult: Record<string, unknown>;
  try {
    const wrongOpen = await openEncryptedDatabase({ databaseName: name, keyHex: wrong });
    // Reaching here would mean the wrong key opened the file: a hard failure.
    await wrongOpen.db.closeAsync();
    wrongResult = { opened: true, error: null };
  } catch (error) {
    const described = describe(error);
    wrongResult = { opened: false, error: described.name, message: described.message };
  }
  const afterWrong = await fileFacts(name);
  log('wrong-key', {
    ...wrongResult,
    sizeBefore: beforeWrong.size,
    sizeAfter: afterWrong.size,
    unchanged: beforeWrong.size === afterWrong.size,
  });
  log('done', { ok: wrongResult.opened === false && beforeWrong.size === afterWrong.size });
}

/** `wrongkey`: only the failed open, on an existing file, with no writes. */
async function runWrongKey(store: SecureKeyValueStore): Promise<void> {
  const name = selfCheckDatabaseName();
  const before = await fileFacts(name);
  log('file-before', { database: name, ...before });
  if (before.exists === false) {
    log('done', { ok: false, reason: 'database-missing: run the full self-check first' });
    return;
  }
  const stored = await store.getItemAsync(DB_KEY_SECURE_STORE_KEY).catch(() => null);
  const wrong = wrongKeyFor(isDbKeyHex(stored) ? stored : null);
  let result: Record<string, unknown>;
  try {
    const opened = await openEncryptedDatabase({ databaseName: name, keyHex: wrong });
    await opened.db.closeAsync();
    result = { opened: true, error: null };
  } catch (error) {
    const described = describe(error);
    result = { opened: false, error: described.name, message: described.message };
  }
  const after = await fileFacts(name);
  log('wrong-key', {
    ...result,
    sizeBefore: before.size,
    sizeAfter: after.size,
    unchanged: before.size === after.size,
  });
  log('done', { ok: result.opened === false && before.size === after.size });
}

/** `nokey`: a SecureStore that throws must stop the boot before any open. */
async function runNoKey(): Promise<void> {
  let opened = 0;
  const unavailable: SecureKeyValueStore = {
    async getItemAsync() {
      throw new Error('simulated: keychain unavailable');
    },
    async setItemAsync() {
      throw new Error('simulated: keychain unavailable');
    },
  };
  const runtime = await bootMobileLocal({
    serverId: SELF_CHECK_SERVER,
    secureStore: unavailable,
    openDatabase: async () => {
      opened += 1;
      return openDatabaseAsync(selfCheckDatabaseName());
    },
    warn: () => undefined,
  });
  log('no-key', {
    status: runtime.status,
    reason: runtime.reason,
    openCalls: opened,
    refusedBeforeOpen: runtime.status === 'failed' && opened === 0,
  });
  log('done', { ok: runtime.status === 'failed' && opened === 0 });
}

/**
 * `boot`: the **production** runtime (`boot.ts` → `SqliteStorage` → seam), then
 * the no-key case. This is the only mode that proves the numbers the app runs
 * with: `schema_version` (must be 5, shared with Web/desktop/Node),
 * `searchCapability` (FTS5 probed, not assumed) and the cipher version.
 */
async function runBoot(store: SecureKeyValueStore): Promise<void> {
  const runtime = await bootMobileLocal({
    serverId: SELF_CHECK_SERVER,
    secureStore: store,
    warn: (message, detail) =>
      log('runtime-warn', { message, error: detail instanceof Error ? detail.message : String(detail ?? '') }),
    info: (message, detail) => log('runtime-info', { message, ...(detail as Record<string, unknown>) }),
  });

  const stamp = new Date().toISOString();
  const envelope = { account_id: 'selfcheck', rev: 1, server_seq: 0, deleted: 0, updated_at: stamp };
  let readBack = -1;
  let hits = -1;
  let searchStatus = 'not-run';
  if (runtime.status === 'open' && runtime.layer && runtime.storage) {
    // The three scenarios, on the device, through the shipped code:
    // write (seam → storage) → read back (seam) → index → FTS search.
    await runtime.layer.writeSession({
      session: {
        ...envelope,
        id: 'selfcheck-session',
        title: 'selfcheck',
        cwd: null,
        model: null,
        status: 'idle',
        created_at: stamp,
      },
      messages: [
        {
          ...envelope,
          id: 'selfcheck-message',
          session_id: 'selfcheck-session',
          role: 'user',
          created_at: stamp,
        },
      ],
      parts: [
        {
          ...envelope,
          id: 'selfcheck-part',
          message_id: 'selfcheck-message',
          session_id: 'selfcheck-session',
          type: 'text',
          text: '登录流程 sqlcipher selfcheck',
        },
      ],
    });
    const bundle = await runtime.layer.readSession('selfcheck-session');
    readBack = bundle?.messages.length ?? 0;
    await runtime.storage.startSearchIndex();
    // Mobile debounce is 3 s per session: poll, never sleep blindly.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const page = await runtime.search('登录流程');
      searchStatus = page.status;
      if (page.status === 'ok') {
        hits = page.items.length;
        if (hits > 0) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  // Capture the numbers **before** close() (it resets them by design).
  const bootReport = {
    status: runtime.status,
    databaseName: runtime.databaseName,
    cipherVersion: runtime.cipherVersion,
    schemaVersion: runtime.schemaVersion,
    searchCapability: runtime.searchCapability,
    minCharsAll: runtime.minChars('all'),
    keyCreated: runtime.keyCreated,
    reason: runtime.reason,
  };
  log('boot', bootReport);
  log('read-write-search', { readBackMessages: readBack, searchStatus, hits });

  await runtime.close();
  // The "no key" case is independent of the real store: it injects a vault
  // that throws and asserts the boot refuses before opening anything.
  await runNoKey();
  log('done', {
    ok:
      bootReport.status === 'open' &&
      bootReport.cipherVersion !== null &&
      bootReport.cipherVersion !== '' &&
      bootReport.schemaVersion === 5 &&
      bootReport.searchCapability === 'fts5' &&
      readBack === 1 &&
      hits > 0,
  });
}

/** Run the requested mode. Never throws: a failure is a `done` line. */
export async function runLocalSelfCheck(mode: SelfCheckMode): Promise<void> {
  const store = expoSecureStore();
  try {
    if (mode === 'full') await runFull(store);
    else if (mode === 'wrongkey') await runWrongKey(store);
    else if (mode === 'boot') await runBoot(store);
    else await runNoKey();
  } catch (error) {
    log('done', { ok: false, error: describe(error) });
  }
}
