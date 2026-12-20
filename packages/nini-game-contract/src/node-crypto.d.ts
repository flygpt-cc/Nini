/**
 * Minimal ambient declaration of the `node:crypto` surface this package uses.
 *
 * The package compiles with `"types": []` (same convention as
 * `@nini/client-data`, whose node-only adapter carries its own declarations) so
 * the rest of the source never sees Node globals. Keeping the declaration local
 * avoids adding `@types/node` to the frozen lockfile.
 */
declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: 'hex' | 'base64'): string;
    digest(): Uint8Array;
  }
  export interface KeyObject {
    export(options: { type: 'spki' | 'pkcs8'; format: 'pem' | 'der' }): string | Uint8Array;
  }
  export function createHash(algorithm: string): Hash;
  export function generateKeyPairSync(
    type: 'ed25519',
  ): { publicKey: KeyObject; privateKey: KeyObject };
  export function createPrivateKey(key: string | Uint8Array | KeyObject): KeyObject;
  export function createPublicKey(key: string | Uint8Array | KeyObject): KeyObject;
  export function sign(algorithm: null, data: Uint8Array, key: KeyObject): Uint8Array;
  export function verify(
    algorithm: null,
    data: Uint8Array,
    key: KeyObject,
    signature: Uint8Array,
  ): boolean;
  export function randomBytes(size: number): Uint8Array;
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}
