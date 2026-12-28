/**
 * Local offline signing key files (never read remote secrets).
 *
 * File shapes:
 *   single key:  { "dsl": "nge.key/1", "keyId", "publicKeyPem", "privateKeyPem" }
 *   key ring:    { "dsl": "nge.keyring/1", "keys": [ { keyId?, publicKeyPem, privateKeyPem? }, ... ] }
 *
 * A key file with private keys is for local signing; a public-only key ring is
 * what `verify`/`catalog`/`publish` can use to trust old + rotated keys.
 */

import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

export function loadKeyFile(filePath) {
  if (!existsSync(filePath)) throw new Error(`key file not found: ${filePath}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`cannot parse key file ${filePath}: ${error.message}`, { cause: error });
  }
  const entries = Array.isArray(raw?.keys) ? raw.keys : [raw];
  const keys = entries.map((entry, index) => {
    if (!entry || typeof entry.publicKeyPem !== 'string') {
      throw new Error(`key file ${filePath}: entry ${index} has no publicKeyPem`);
    }
    return {
      keyId: typeof entry.keyId === 'string' ? entry.keyId : undefined,
      publicKeyPem: entry.publicKeyPem,
      privateKeyPem: typeof entry.privateKeyPem === 'string' ? entry.privateKeyPem : undefined,
    };
  });
  if (keys.length === 0) throw new Error(`key file ${filePath} has no keys`);
  return { keys, raw };
}

export function signingKeyFrom(filePath) {
  const { keys } = loadKeyFile(filePath);
  const signing = keys.find((key) => typeof key.privateKeyPem === 'string');
  if (!signing) throw new Error(`key file ${filePath} has no private key (signing needs one)`);
  return signing;
}

export function trustedKeysFrom(filePath) {
  return loadKeyFile(filePath).keys.map((key) => ({
    ...(key.keyId ? { keyId: key.keyId } : {}),
    publicKeyPem: key.publicKeyPem,
  }));
}

export function writeKeyFile(filePath, keypair) {
  const payload = {
    dsl: 'nge.key/1',
    keyId: keypair.keyId,
    publicKeyPem: keypair.publicKeyPem,
    privateKeyPem: keypair.privateKeyPem,
  };
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
}
