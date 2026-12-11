/**
 * Runtime-agnostic helpers shared by both transports.
 *
 * Nothing here may rely on Node only globals: the SDK runs in browsers,
 * React Native (Hermes) and Node. `btoa`/`atob`/`TextEncoder` are not
 * guaranteed on Hermes, so UTF-8 <-> base64 is implemented manually.
 */

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** UTF-8 byte length without allocating a `TextEncoder` (Hermes-safe). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes.push(code);
      continue;
    }
    if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        index += 1;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
        continue;
      }
    }
    bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return bytes;
}

function bytesToUtf8String(bytes: number[]): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] ?? 0;
    if (byte < 0x80) {
      out += String.fromCharCode(byte);
      continue;
    }
    if (byte < 0xe0 && index + 1 < bytes.length) {
      out += String.fromCharCode(((byte & 0x1f) << 6) | ((bytes[index + 1] ?? 0) & 0x3f));
      index += 1;
      continue;
    }
    if (byte < 0xf0 && index + 2 < bytes.length) {
      out += String.fromCharCode(
        ((byte & 0x0f) << 12) |
          (((bytes[index + 1] ?? 0) & 0x3f) << 6) |
          ((bytes[index + 2] ?? 0) & 0x3f),
      );
      index += 2;
      continue;
    }
    if (index + 3 < bytes.length) {
      const code =
        ((byte & 0x07) << 18) |
        (((bytes[index + 1] ?? 0) & 0x3f) << 12) |
        (((bytes[index + 2] ?? 0) & 0x3f) << 6) |
        ((bytes[index + 3] ?? 0) & 0x3f);
      const adjusted = code - 0x10000;
      out += String.fromCharCode(0xd800 + (adjusted >> 10), 0xdc00 + (adjusted & 0x3ff));
      index += 3;
      continue;
    }
    out += '\ufffd';
  }
  return out;
}

function bytesToBase64String(bytes: number[], urlSafe = false): string {
  const alphabet = urlSafe
    ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    : BASE64_ALPHABET;
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    out += alphabet[first >> 2];
    if (second === undefined) {
      out += alphabet[(first & 0x03) << 4];
      if (!urlSafe) out += '==';
      break;
    }
    out += alphabet[((first & 0x03) << 4) | (second >> 4)];
    if (third === undefined) {
      out += alphabet[(second & 0x0f) << 2];
      if (!urlSafe) out += '=';
      break;
    }
    out += alphabet[((second & 0x0f) << 2) | (third >> 6)];
    out += alphabet[third & 0x3f];
  }
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, amount: number): number {
  return (value >>> amount) | (value << (32 - amount));
}

/**
 * `base64url(sha256(utf8(text)))` without padding — the v1.3 §16 pairing hash.
 * The relay only ever receives this hash, never the plaintext code.
 */
export function sha256Base64Url(text: string): string {
  return bytesToBase64String(sha256Bytes(text), true);
}

/** UTF-8 text -> base64url, no padding (opaque cursors: URL/CLI/logs safe). */
export function utf8ToBase64Url(text: string): string {
  return bytesToBase64String(utf8Bytes(text), true);
}

/** Raw SHA-256 digest bytes of `text` (the 32-byte value inside both helpers). */
export function sha256Bytes(text: string): number[] {
  const bytes = utf8Bytes(text);
  const bitLength = bytes.length * 8;
  const padded = bytes.slice();
  padded.push(0x80);
  while (padded.length % 64 !== 56) padded.push(0);
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  padded.push((high >>> 24) & 0xff, (high >>> 16) & 0xff, (high >>> 8) & 0xff, high & 0xff);
  padded.push((low >>> 24) & 0xff, (low >>> 16) & 0xff, (low >>> 8) & 0xff, low & 0xff);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const base = offset + index * 4;
      w[index] =
        (((padded[base] ?? 0) << 24) |
          ((padded[base + 1] ?? 0) << 16) |
          ((padded[base + 2] ?? 0) << 8) |
          (padded[base + 3] ?? 0)) >>>
        0;
    }
    for (let index = 16; index < 64; index += 1) {
      const s0 =
        rotr(w[index - 15] ?? 0, 7) ^ rotr(w[index - 15] ?? 0, 18) ^ ((w[index - 15] ?? 0) >>> 3);
      const s1 =
        rotr(w[index - 2] ?? 0, 17) ^ rotr(w[index - 2] ?? 0, 19) ^ ((w[index - 2] ?? 0) >>> 10);
      w[index] = ((w[index - 16] ?? 0) + s0 + (w[index - 7] ?? 0) + s1) >>> 0;
    }

    let a = hash[0] ?? 0;
    let b = hash[1] ?? 0;
    let c = hash[2] ?? 0;
    let d = hash[3] ?? 0;
    let e = hash[4] ?? 0;
    let f = hash[5] ?? 0;
    let g = hash[6] ?? 0;
    let h = hash[7] ?? 0;

    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + choice + (SHA256_K[index] ?? 0) + (w[index] ?? 0)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = ((hash[0] ?? 0) + a) >>> 0;
    hash[1] = ((hash[1] ?? 0) + b) >>> 0;
    hash[2] = ((hash[2] ?? 0) + c) >>> 0;
    hash[3] = ((hash[3] ?? 0) + d) >>> 0;
    hash[4] = ((hash[4] ?? 0) + e) >>> 0;
    hash[5] = ((hash[5] ?? 0) + f) >>> 0;
    hash[6] = ((hash[6] ?? 0) + g) >>> 0;
    hash[7] = ((hash[7] ?? 0) + h) >>> 0;
  }

  const out: number[] = [];
  for (const word of hash) {
    out.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff);
  }
  return out;
}

/** UTF-8 text -> base64 (relay `frame.payload`). */
export function utf8ToBase64(text: string): string {
  return bytesToBase64String(utf8Bytes(text));
}

/** UTF-8 text -> bytes (crypto inputs). */
export function utf8ToBytes(text: string): Uint8Array {
  return Uint8Array.from(utf8Bytes(text));
}

/** bytes -> UTF-8 text (decrypted payloads). */
export function bytesToUtf8(input: Uint8Array): string {
  return bytesToUtf8String(Array.from(input));
}

/** bytes -> base64 (sealed payloads, raw public keys). */
export function bytesToBase64(input: Uint8Array): string {
  return bytesToBase64String(Array.from(input));
}

/** base64/base64url -> bytes; malformed input throws. */
export function base64ToBytes(input: string): Uint8Array {
  const clean = input.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const bytes: number[] = [];
  for (let index = 0; index < padded.length; index += 4) {
    const a = BASE64_ALPHABET.indexOf(padded[index] ?? '');
    const b = BASE64_ALPHABET.indexOf(padded[index + 1] ?? '');
    if (a < 0 || b < 0) throw new Error('invalid base64 payload');
    const cChar = padded[index + 2] ?? '=';
    const dChar = padded[index + 3] ?? '=';
    const c = cChar === '=' ? -1 : BASE64_ALPHABET.indexOf(cChar);
    const d = dChar === '=' ? -1 : BASE64_ALPHABET.indexOf(dChar);
    if (cChar !== '=' && c < 0) throw new Error('invalid base64 payload');
    if (dChar !== '=' && d < 0) throw new Error('invalid base64 payload');
    bytes.push((a << 2) | (b >> 4));
    if (c >= 0) bytes.push(((b & 0x0f) << 4) | (c >> 2));
    if (c >= 0 && d >= 0) bytes.push(((c & 0x03) << 6) | d);
  }
  return Uint8Array.from(bytes);
}

/** Concatenate byte arrays (X25519 shared secret || sha256(code)). */
export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** base64 -> UTF-8 text; malformed input falls back to the raw string. */
export function base64ToUtf8(input: string): string {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, '');
  const bytes: number[] = [];
  for (let index = 0; index < clean.length; index += 4) {
    const a = BASE64_ALPHABET.indexOf(clean[index] ?? '');
    const b = BASE64_ALPHABET.indexOf(clean[index + 1] ?? '');
    const cChar = clean[index + 2] ?? '=';
    const dChar = clean[index + 3] ?? '=';
    const c = cChar === '=' ? -1 : BASE64_ALPHABET.indexOf(cChar);
    const d = dChar === '=' ? -1 : BASE64_ALPHABET.indexOf(dChar);
    if (a < 0 || b < 0) return input;
    bytes.push((a << 2) | (b >> 4));
    if (c >= 0) bytes.push(((b & 0x0f) << 4) | (c >> 2));
    if (c >= 0 && d >= 0) bytes.push(((c & 0x03) << 6) | d);
  }
  return bytesToUtf8String(bytes);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** `{"type":"pong","seq":n}` and friends carry no event payload. */
export function isControlFrame(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.type === 'ping' || record.type === 'pong';
}

/**
 * Frames whose `seq` is a *pointer* to the current maximum, not the position of
 * a durable event: `server.hello` is 0, `server.heartbeat` / `ack` / `error`
 * reuse the current seq, and `resync.required` names the newest seq it knows.
 * They must never be dropped by seq-dedupe, or the client would lose signals
 * (an error, a heartbeat, a resume instruction).
 */
export const SEQ_SHARED_FRAMES: ReadonlySet<string> = new Set([
  'server.hello',
  'server.heartbeat',
  'ack',
  'error',
  'resync.required',
]);

/**
 * Idempotency key for a retried write (`client_request_id`).
 *
 * `crypto.randomUUID` where available (browsers, Node 19+, Hermes with the
 * polyfill), otherwise `getRandomValues`, otherwise time+Math.random. The value
 * only has to be unique per client — the server scopes it by session.
 */
export function newRequestId(prefix = 'req'): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `${prefix}_${cryptoObj.randomUUID()}`;
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}${hex}`;
}
