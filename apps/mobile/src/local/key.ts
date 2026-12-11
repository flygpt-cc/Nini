/**
 * Local database key — generation, validation and the SQLCipher `PRAGMA key`
 * statement (pure, no expo import).
 *
 * Why a raw 32-byte key and not a passphrase: SQLCipher derives a key from a
 * passphrase through PBKDF2 on **every open**, and the KDF parameters are part
 * of the file format — a passphrase is therefore a second, silent format
 * decision. A raw key (`PRAGMA key = "x'<64 hex>'") opens with no KDF, is exactly
 * the 32 bytes we generated, and the only thing that can go wrong is "the bytes
 * changed", which is the error we want (a wrong key must fail loudly).
 *
 * The value is hex, validated character by character before it is interpolated:
 * `PRAGMA key` does **not** take ordinary bound parameters, so the only
 * injection surface this statement has is the string itself. Refusing anything
 * that is not `[0-9a-f]{64}` is what makes the interpolation safe.
 *
 * Storage is `expo-secure-store` (Keychain / Android Keystore) — see `vault.ts`.
 * This file deliberately knows nothing about where the key lives so the same
 * functions run in a node test.
 */

/** Keychain item name. Versioned so a future format change is a new item. */
export const DB_KEY_SECURE_STORE_KEY = 'nini.local.dbkey.v1';

/**
 * iOS keychain service. Set explicitly so the item is owned by this app's
 * "local data" purpose rather than the default access group entry, and so a
 * future second database (a second account) can use a second service.
 */
export const DB_KEY_KEYCHAIN_SERVICE = 'cc.flygpt.nini.localdata';

/** Raw key length. 32 bytes = 256 bits, the SQLCipher default key size. */
export const DB_KEY_BYTES = 32;

/** `32 bytes` as hex (64 characters). */
export const DB_KEY_HEX_LENGTH = DB_KEY_BYTES * 2;

/** Source of random bytes; injected so a test is deterministic. */
export type RandomBytes = (length: number) => Uint8Array;

export class DbKeyError extends Error {
  readonly code: 'secure-store-unavailable' | 'invalid-stored-key' | 'random-source-missing';

  constructor(code: DbKeyError['code'], message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DbKeyError';
    this.code = code;
  }
}

const HEX64 = /^[0-9a-f]{64}$/;

/** The platform CSPRNG, or a readable failure — never a `Math.random` fallback. */
export function platformRandomBytes(length: number): Uint8Array {
  const source = (
    globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }
  ).crypto;
  if (typeof source?.getRandomValues !== 'function') {
    // `react-native-get-random-values` installs this on launch; a build without
    // it must fail here rather than encrypt with predictable bytes.
    throw new DbKeyError(
      'random-source-missing',
      'crypto.getRandomValues is unavailable; refusing to generate a database key',
    );
  }
  const bytes = new Uint8Array(length);
  source.getRandomValues(bytes);
  return bytes;
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** 32 random bytes → 64 lowercase hex characters. */
export function generateDbKeyHex(random: RandomBytes = platformRandomBytes): string {
  const bytes = random(DB_KEY_BYTES);
  if (!(bytes instanceof Uint8Array) || bytes.length !== DB_KEY_BYTES) {
    throw new DbKeyError(
      'random-source-missing',
      `random source returned ${bytes?.length ?? 0} bytes, expected ${DB_KEY_BYTES}`,
    );
  }
  return toHex(bytes);
}

/** `true` only for exactly 64 lowercase hex characters. */
export function isDbKeyHex(value: unknown): value is string {
  return typeof value === 'string' && HEX64.test(value);
}

/** Validate a key read back from the vault; a bad value is never "regenerate". */
export function assertDbKeyHex(value: unknown): string {
  if (!isDbKeyHex(value)) {
    throw new DbKeyError(
      'invalid-stored-key',
      'the stored database key is not 64 hex characters; refusing to open (a new key would make the existing ciphertext unreadable)',
    );
  }
  return value;
}

/**
 * `PRAGMA key = "x'<hex>'"` — the SQLCipher raw-key form.
 *
 * Returns the statement, or throws for anything that is not validated hex. The
 * caller must run it **first**, before any schema read.
 */
export function sqlcipherKeyPragma(keyHex: unknown): string {
  return `PRAGMA key = "x'${assertDbKeyHex(keyHex)}'"`;
}
