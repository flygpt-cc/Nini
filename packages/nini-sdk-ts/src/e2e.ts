/**
 * End-to-end encryption for relay mode (contract v1.3 §17).
 *
 * The relay forwards opaque base64 frames, so after this handshake it only sees
 * ciphertext. Wire format:
 *
 *   service → client  {"t":"e2e.hello","v":1,"pk":"<b64 x25519 pub>","salt":"<b64 16B>"}
 *   client → service  {"t":"e2e.init","pk":"<b64 x25519 pub>"}
 *   both: shared = X25519(own_priv, peer_pub)
 *         ikm    = shared || sha256(utf8(canonical_code))
 *         key    = HKDF-SHA256(ikm, salt, info="nini-e2e-v1", len=32)
 *   client → service  {"t":"e2e.ready","proof":"<b64 HMAC(key,"client-ready")>"}
 *   service → client  {"t":"e2e.ok","proof":"<b64 HMAC(key,"server-ok")>"}
 *   then every payload = nonce(12) || AES-256-GCM(key, plaintext, aad=channel_id)
 *
 * Crypto primitives are the *same pure-JS libraries* on both ends of the JS
 * world (`@noble/curves` + `@noble/hashes` + `@noble/ciphers`), which is what
 * makes this run in a browser, in React Native/Hermes and in Node without a
 * WebCrypto dependency.
 */

import { gcm } from '@noble/ciphers/aes.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';

import { NiniApiError } from './errors.js';
import { base64ToBytes, bytesToBase64, bytesToUtf8, concatBytes, utf8ToBytes } from './util.js';

export const E2E_INFO = 'nini-e2e-v1';
export const E2E_VERSION = 1;
export const KEY_BYTES = 32;
export const SALT_BYTES = 16;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
const CLIENT_PROOF = 'client-ready';
const SERVER_PROOF = 'server-ok';

/**
 * Canonical pairing code — the *only* form that is hashed (contract §16).
 * Uppercase, no dashes/whitespace, Crockford confusions folded (I/L→1, O→0).
 * The 6-digit v1.2 codes pass through unchanged.
 */
export function normalizePairingCode(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase().replace(/[IL]/g, '1').replace(/O/g, '0');
}

export class E2EError extends NiniApiError {
  constructor(message: string) {
    super(0, 'e2e_failed', message);
    this.name = 'E2EError';
  }
}

/**
 * noble draws from `globalThis.crypto.getRandomValues`. Browsers and Node have
 * it; React Native/Hermes does **not** unless the app installs a polyfill
 * (`expo-standard-web-crypto` / `react-native-get-random-values`). Failing with
 * an actionable message beats a cryptic `undefined is not a function`, and it is
 * never acceptable to fall back to a weak RNG.
 */
function requireSecureRandom(): void {
  const source = (globalThis as { crypto?: { getRandomValues?: unknown } }).crypto;
  if (!source || typeof source.getRandomValues !== 'function') {
    throw new E2EError(
      '当前运行时不提供安全随机数（crypto.getRandomValues），无法完成 E2E 握手；' +
        'React Native 请安装 expo-standard-web-crypto 或 react-native-get-random-values',
    );
  }
}

function b64d(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !value) throw new E2EError('e2e 帧缺少 base64 字段');
  return base64ToBytes(value);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return diff === 0;
}

/** One handshake, one key. Construct per connection. */
export class E2ESession {
  private readonly codeDigest: Uint8Array;
  private readonly secretKey: Uint8Array;
  private readonly publicKey: Uint8Array;
  private key: Uint8Array | null = null;

  constructor(code: string) {
    requireSecureRandom();
    this.codeDigest = sha256(utf8ToBytes(normalizePairingCode(code)));
    this.secretKey = x25519.utils.randomSecretKey();
    this.publicKey = x25519.getPublicKey(this.secretKey);
  }

  get established(): boolean {
    return this.key !== null;
  }

  /** `e2e.init`, after deriving the key from the service's hello. */
  init(hello: Record<string, unknown>): Record<string, unknown> {
    if (hello.v !== undefined && hello.v !== E2E_VERSION) {
      throw new E2EError(`不支持的 E2E 版本 ${String(hello.v)}`);
    }
    const salt = b64d(hello.salt);
    if (salt.length !== SALT_BYTES) throw new E2EError('e2e.hello.salt 必须是 16 字节');
    const peer = b64d(hello.pk);
    if (peer.length !== 32) throw new E2EError('e2e.hello.pk 必须是 32 字节');
    let shared: Uint8Array;
    try {
      shared = x25519.getSharedSecret(this.secretKey, peer);
    } catch (error) {
      throw new E2EError(`无法完成 X25519 密钥交换：${(error as Error).message}`);
    }
    this.key = hkdf(
      sha256,
      concatBytes(shared, this.codeDigest),
      salt,
      utf8ToBytes(E2E_INFO),
      KEY_BYTES,
    );
    return { t: 'e2e.init', pk: bytesToBase64(this.publicKey) };
  }

  /** `e2e.ready` — proves we hold the same key as the service. */
  ready(): Record<string, unknown> {
    return { t: 'e2e.ready', proof: bytesToBase64(this.proof(CLIENT_PROOF)) };
  }

  /** Verify `e2e.ok`; throws `e2e_failed` (never downgrade) when it is wrong. */
  verifyOk(ok: Record<string, unknown>): void {
    const expected = this.proof(SERVER_PROOF);
    const got = b64d(ok.proof);
    if (!equalBytes(expected, got)) {
      throw new E2EError('服务端握手证明校验失败（配对码不匹配或链路被篡改），请重新配对');
    }
  }

  seal(plaintext: Uint8Array, aad: string): Uint8Array {
    const key = this.requireKey();
    const nonce = randomBytes(NONCE_BYTES);
    const sealed = gcm(key, nonce, utf8ToBytes(aad)).encrypt(plaintext);
    return concatBytes(nonce, sealed);
  }

  open(blob: Uint8Array, aad: string): Uint8Array {
    const key = this.requireKey();
    if (blob.length < NONCE_BYTES + TAG_BYTES) throw new E2EError('密文短于 nonce + tag');
    const nonce = blob.subarray(0, NONCE_BYTES);
    const body = blob.subarray(NONCE_BYTES);
    try {
      return gcm(key, nonce, utf8ToBytes(aad)).decrypt(body);
    } catch {
      throw new E2EError('解密失败（配对码不匹配、密文被篡改或通道不符），请重新配对');
    }
  }

  sealText(text: string, aad: string): Uint8Array {
    return this.seal(utf8ToBytes(text), aad);
  }

  openText(blob: Uint8Array, aad: string): string {
    return bytesToUtf8(this.open(blob, aad));
  }

  private proof(message: string): Uint8Array {
    return hmac(sha256, this.requireKey(), utf8ToBytes(message));
  }

  private requireKey(): Uint8Array {
    if (this.key === null) throw new E2EError('E2E 握手尚未完成');
    return this.key;
  }
}
