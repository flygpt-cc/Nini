/**
 * Opening the encrypted database — and refusing to open it any other way.
 *
 * The sequence is fixed and short, because every step is a thing that must be
 * true *before* a single row is read:
 *
 *   1. `openDatabaseAsync(name)` — creates the file when absent.
 *   2. `PRAGMA key = "x'<hex>'"` **first**. SQLCipher decrypts page 1 with the
 *      key from that point on; a statement run before it reads the file as
 *      plaintext.
 *   3. `PRAGMA cipher_version` must answer a non-empty string. Empty means this
 *      binary is **not** SQLCipher (a build without `useSQLCipher`), and the
 *      file under the key would be plaintext. That is a hard failure: there is
 *      deliberately no "open unencrypted instead" branch anywhere in this file.
 *   4. Read `sqlite_master`. With a wrong key this is where SQLCipher rejects
 *      the file ("file is not a database"); the database handle is closed and
 *      the error surfaces. Nothing is written, so the file is byte-identical
 *      afterwards — a wrong key can only fail, never migrate.
 *
 * `open` and the database handle are injectable so a node test can prove the
 * order, the fail-closed behaviour and the close-without-write rule without a
 * native module.
 */

import type { SQLiteDatabase } from 'expo-sqlite';

import { sqlcipherKeyPragma } from './key';

/** What the caller needs to know after a successful encrypted open. */
export interface EncryptedOpenResult {
  db: SQLiteDatabase;
  /** `PRAGMA cipher_version` — e.g. `4.17.0 community`. */
  cipherVersion: string;
}

export type CipherFailureCode = 'cipher-missing' | 'wrong-key' | 'open-failed';

export class CipherUnavailableError extends Error {
  readonly code: CipherFailureCode;

  constructor(code: CipherFailureCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CipherUnavailableError';
    this.code = code;
  }
}

/** Default opener: the real expo-sqlite module, loaded on first use. */
async function defaultOpen(name: string): Promise<SQLiteDatabase> {
  const module = await import('expo-sqlite');
  return module.openDatabaseAsync(name);
}

export interface OpenEncryptedOptions {
  databaseName: string;
  /** 64 hex characters, from `vault.loadOrCreateDbKey`. */
  keyHex: string;
  /** Test seam; defaults to `expo-sqlite`'s `openDatabaseAsync`. */
  open?: (name: string) => Promise<SQLiteDatabase>;
}

/**
 * `PRAGMA cipher_version` of an open handle, or `''` when this is not SQLCipher.
 * Used by the boot's diagnostics and by the in-app self-check.
 */
export async function readCipherVersion(db: SQLiteDatabase): Promise<string> {
  const row = await db.getFirstAsync<{ cipher_version: unknown }>('PRAGMA cipher_version');
  const value = row?.cipher_version;
  return typeof value === 'string' ? value : '';
}

/**
 * Open `databaseName` with `keyHex`, prove it is SQLCipher, and prove the key
 * can read the schema. Throws {@link CipherUnavailableError} on any failure and
 * closes the handle it opened.
 */
export async function openEncryptedDatabase(
  options: OpenEncryptedOptions,
): Promise<EncryptedOpenResult> {
  const open = options.open ?? defaultOpen;
  let db: SQLiteDatabase;
  try {
    db = await open(options.databaseName);
  } catch (error) {
    throw new CipherUnavailableError(
      'open-failed',
      `could not open the local database "${options.databaseName}"`,
      error,
    );
  }

  try {
    // 1. Key first — nothing may touch the file before this line.
    await db.execAsync(sqlcipherKeyPragma(options.keyHex));

    // 2. This binary must be SQLCipher. An empty version is the one case where
    //    continuing would write plaintext, so it is a hard stop.
    const cipherVersion = await readCipherVersion(db);
    if (cipherVersion === '') {
      throw new CipherUnavailableError(
        'cipher-missing',
        'PRAGMA cipher_version is empty: this build is not SQLCipher; refusing to store data unencrypted',
      );
    }

    // 3. The key must actually decrypt page 1 / the schema. A wrong key throws
    //    here, before any schema statement can create or modify anything.
    await db.getFirstAsync<{ n: unknown }>('SELECT count(*) AS n FROM sqlite_master');
    return { db, cipherVersion };
  } catch (error) {
    await db.closeAsync().catch(() => undefined);
    if (error instanceof CipherUnavailableError) throw error;
    throw new CipherUnavailableError(
      'wrong-key',
      'the database could not be read with this key (wrong key, or a plaintext/foreign file); nothing was written',
      error,
    );
  }
}
