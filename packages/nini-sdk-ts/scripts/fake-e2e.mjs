/**
 * A *service-side* implementation of the §17 handshake, for tests and fixtures.
 *
 * Deliberately built on `node:crypto` (X25519, HKDF-SHA256, AES-256-GCM) rather
 * than on the SDK's noble primitives: if the SDK's handshake interoperates with
 * this, it is interoperable with an independent implementation, not just with
 * itself.
 *
 * Used by:
 *   - `packages/nini-sdk-ts/scripts/test.mjs`
 *   - `apps/mobile/scripts/relay-rpc.test.mjs`
 *   - `apps/web/scripts/e2e-relay-web.mjs`
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const E2E_INFO = Buffer.from('nini-e2e-v1', 'utf8');

export function normalizePairingCode(code) {
  return String(code).replace(/[\s-]/g, '').toUpperCase().replace(/[IL]/g, '1').replace(/O/g, '0');
}

function b64urlToB64(value) {
  return Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(
    'base64',
  );
}

export class FakeE2EServer {
  /** @param {string} code pairing code the fake service "printed" */
  constructor(code) {
    this.digest = createHash('sha256').update(normalizePairingCode(code), 'utf8').digest();
    this.key = null;
    this.privateKey = null;
    this.salt = null;
    this.sentOk = false;
  }

  get established() {
    return this.key !== null;
  }

  /** The plaintext `e2e.hello` payload (JSON string) — always the first frame. */
  hello() {
    const { publicKey, privateKey } = generateKeyPairSync('x25519');
    this.privateKey = privateKey;
    this.salt = randomBytes(16);
    const jwk = publicKey.export({ format: 'jwk' });
    return JSON.stringify({
      t: 'e2e.hello',
      v: 1,
      pk: b64urlToB64(jwk.x),
      salt: this.salt.toString('base64'),
    });
  }

  /**
   * Feed a plaintext control payload.
   * @returns {string|null} plaintext reply to send back (`e2e.ok`), or null
   */
  control(text) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return null;
    }
    if (frame.t === 'e2e.init') {
      const peer = createPublicKey({
        key: {
          kty: 'OKP',
          crv: 'X25519',
          x: Buffer.from(frame.pk, 'base64').toString('base64url'),
        },
        format: 'jwk',
      });
      const shared = diffieHellman({ privateKey: this.privateKey, publicKey: peer });
      this.key = Buffer.from(
        hkdfSync('sha256', Buffer.concat([shared, this.digest]), this.salt, E2E_INFO, 32),
      );
      this.clientProof = null;
      return null;
    }
    if (frame.t === 'e2e.ready') {
      if (!this.key) throw new Error('e2e.ready before e2e.init');
      const expected = createHmac('sha256', this.key).update('client-ready').digest();
      const got = Buffer.from(frame.proof, 'base64');
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
        throw new Error('client proof mismatch');
      }
      this.sentOk = true;
      return JSON.stringify({
        t: 'e2e.ok',
        proof: createHmac('sha256', this.key).update('server-ok').digest('base64'),
      });
    }
    throw new Error(`unexpected control frame ${frame.t}`);
  }

  sealText(text, aad) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    return Buffer.concat([nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  }

  sealJson(value, aad) {
    return this.sealText(JSON.stringify(value), aad);
  }

  /** @returns {string|null} plaintext, or null when the payload does not open */
  openText(buffer, aad) {
    if (!this.key || buffer.length < 28) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, buffer.subarray(0, 12));
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(buffer.subarray(buffer.length - 16));
      return Buffer.concat([
        decipher.update(buffer.subarray(12, buffer.length - 16)),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return null;
    }
  }

  openJson(buffer, aad) {
    const text = this.openText(buffer, aad);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
}
