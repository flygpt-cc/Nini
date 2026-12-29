/**
 * Ed25519 signing + SHA-256 content addressing (node:crypto).
 *
 * Signing input is always `utf8Bytes(canonicalJson(payload))`, so a signature
 * is independent of JSON key order / whitespace. Key ids are derived from the
 * SPKI DER digest: a `keyId` in a signature block can never disagree with the
 * key that actually verifies it, which is what makes key rotation safe.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';

import { canonicalJson, utf8Bytes } from './canonical';
import { DSL, SHA256_HEX_PATTERN } from './limits';
import { issue, type Issue, type ValidationResult } from './result';

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8Bytes(input) : input;
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256Base64(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8Bytes(input) : input;
  return createHash('sha256').update(bytes).digest('base64');
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Pure-TS base64 (no DOM `btoa`, no Node `Buffer`). */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 63] : '=';
  }
  return out;
}

const B64_LOOKUP: Record<string, number> = {};
for (let i = 0; i < B64_ALPHABET.length; i += 1) B64_LOOKUP[B64_ALPHABET[i]] = i;

export function base64ToBytes(text: string): Uint8Array | null {
  if (!BASE64_PATTERN.test(text) || text.length % 4 !== 0) return null;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const c0 = B64_LOOKUP[text[i]];
    const c1 = B64_LOOKUP[text[i + 1]];
    const c2 = text[i + 2] === '=' ? 0 : B64_LOOKUP[text[i + 2]];
    const c3 = text[i + 3] === '=' ? 0 : B64_LOOKUP[text[i + 3]];
    if (c0 === undefined || c1 === undefined || c2 === undefined || c3 === undefined) return null;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out.push((triple >> 16) & 0xff);
    if (i + 2 < text.length - padding) out.push((triple >> 8) & 0xff);
    if (i + 3 < text.length - padding) out.push(triple & 0xff);
  }
  return Uint8Array.from(out);
}

export interface SigningKeyPair {
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface SignatureBlock {
  dsl: typeof DSL.signature;
  alg: 'ed25519';
  keyId: string;
  sig: string;
}

export interface SignedDocument<T> {
  payload: T;
  signature: SignatureBlock;
}

export interface TrustedKey {
  keyId?: string;
  publicKeyPem: string;
}

export type TrustedKeys = ReadonlyArray<TrustedKey> | Readonly<Record<string, string>>;

function publicKeyPemOf(key: unknown): string {
  const k = key as { type?: string; export?: (options: unknown) => unknown };
  if (k && k.type === 'public' && typeof k.export === 'function') {
    return String(k.export({ type: 'spki', format: 'pem' }));
  }
  const publicKey = createPublicKey(key as never);
  return String(publicKey.export({ type: 'spki', format: 'pem' }));
}

function privateKeyPemOf(key: unknown): string {
  const k = key as { export?: (options: unknown) => unknown };
  return String(k.export!({ type: 'pkcs8', format: 'pem' }));
}

/** Key id = first 16 hex chars of SHA-256(SPKI DER). */
export function keyIdForPublicKey(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  const bytes = typeof der === 'string' ? utf8Bytes(der) : (der as Uint8Array);
  return sha256Hex(bytes).slice(0, 16);
}

export function generateSigningKeypair(): SigningKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKeyPemOf(publicKey);
  const privateKeyPem = privateKeyPemOf(privateKey);
  return {
    keyId: keyIdForPublicKey(publicKeyPem),
    publicKeyPem,
    privateKeyPem,
  };
}

export function signPayload(payload: unknown, privateKeyPem: string): SignatureBlock {
  const privateKey = createPrivateKey(privateKeyPem);
  const publicKeyPem = publicKeyPemOf(publicKeyFromPrivate(privateKeyPem));
  const keyId = keyIdForPublicKey(publicKeyPem);
  const data = utf8Bytes(canonicalJson(payload));
  const signature = sign(null, data, privateKey);
  return {
    dsl: DSL.signature,
    alg: 'ed25519',
    keyId,
    sig: bytesToBase64(signature),
  };
}

function publicKeyFromPrivate(privateKeyPem: string): unknown {
  return createPublicKey(createPrivateKey(privateKeyPem));
}

export function signDocument<T>(payload: T, privateKeyPem: string): SignedDocument<T> {
  return { payload, signature: signPayload(payload, privateKeyPem) };
}

export function normalizeTrustedKeys(keys: TrustedKeys): Map<string, string> {
  const map = new Map<string, string>();
  if (Array.isArray(keys)) {
    for (const entry of keys as ReadonlyArray<TrustedKey>) {
      const keyId = entry.keyId ?? keyIdForPublicKey(entry.publicKeyPem);
      map.set(keyId, entry.publicKeyPem);
    }
    return map;
  }
  for (const [keyId, pem] of Object.entries(keys as Readonly<Record<string, string>>)) {
    map.set(keyId, pem);
  }
  return map;
}

/** Structural check of a signature block (no crypto yet). */
export function validateSignatureBlock(block: unknown): ValidationResult<SignatureBlock> {
  const issues: Issue[] = [];
  if (typeof block !== 'object' || block === null || Array.isArray(block)) {
    return { ok: false, issues: [issue('signature', 'signature block must be an object')] };
  }
  const record = block as Record<string, unknown>;
  if (record.dsl !== DSL.signature) {
    issues.push(issue('signature.dsl', `expected ${DSL.signature}`, 'bad_dsl'));
  }
  if (record.alg !== 'ed25519') {
    issues.push(issue('signature.alg', 'alg must be ed25519', 'bad_alg'));
  }
  if (typeof record.keyId !== 'string' || !/^[0-9a-f]{16}$/.test(record.keyId)) {
    issues.push(issue('signature.keyId', 'keyId must be 16 lowercase hex chars', 'bad_key_id'));
  }
  if (typeof record.sig !== 'string') {
    issues.push(issue('signature.sig', 'sig must be base64 text', 'bad_signature'));
  } else {
    const raw = base64ToBytes(record.sig);
    if (!raw || raw.length !== 64) {
      issues.push(issue('signature.sig', 'ed25519 signature must be 64 bytes base64', 'bad_signature'));
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    issues: [],
    value: {
      dsl: DSL.signature,
      alg: 'ed25519',
      keyId: record.keyId as string,
      sig: record.sig as string,
    },
  };
}

export function verifyPayload(
  payload: unknown,
  block: unknown,
  keys: TrustedKeys,
): ValidationResult<SignatureBlock> {
  const shape = validateSignatureBlock(block);
  if (!shape.ok || !shape.value) return { ok: false, issues: shape.issues };
  const signature = shape.value;
  const trusted = normalizeTrustedKeys(keys);
  const pem = trusted.get(signature.keyId);
  if (!pem) {
    return {
      ok: false,
      issues: [issue('signature.keyId', `unknown signing key ${signature.keyId}`, 'unknown_key')],
    };
  }
  let derivedKeyId: string;
  try {
    derivedKeyId = keyIdForPublicKey(pem);
  } catch {
    return {
      ok: false,
      issues: [issue('signature.keyId', `trusted key ${signature.keyId} is not a valid public key`, 'bad_key')],
    };
  }
  if (derivedKeyId !== signature.keyId) {
    return {
      ok: false,
      issues: [
        issue(
          'signature.keyId',
          `key id ${signature.keyId} does not match key material (${derivedKeyId})`,
          'key_id_mismatch',
        ),
      ],
    };
  }
  const raw = base64ToBytes(signature.sig);
  if (!raw) {
    return { ok: false, issues: [issue('signature.sig', 'invalid base64 signature', 'bad_signature')] };
  }
  let valid: boolean;
  try {
    valid = verify(
      null,
      utf8Bytes(canonicalJson(payload)),
      createPublicKey(pem),
      raw,
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    return {
      ok: false,
      issues: [issue('signature.sig', 'signature verification failed', 'bad_signature')],
    };
  }
  return { ok: true, issues: [], value: signature };
}

export function verifyDocument<T>(
  document: unknown,
  keys: TrustedKeys,
): ValidationResult<SignedDocument<T>> {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return { ok: false, issues: [issue('document', 'signed document must be an object')] };
  }
  const record = document as Record<string, unknown>;
  if (!('payload' in record) || !('signature' in record)) {
    return { ok: false, issues: [issue('document', 'expected { payload, signature }')] };
  }
  const checked = verifyPayload(record.payload, record.signature, keys);
  if (!checked.ok) {
    return { ok: false, issues: checked.issues.map((item) => ({ ...item, path: `signature.${item.path}` })) };
  }
  return {
    ok: true,
    issues: [],
    value: { payload: record.payload as T, signature: checked.value as SignatureBlock },
  };
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}
