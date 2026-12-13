/**
 * Minimal typing for the one file we import from `qrcode`.
 *
 * `@types/qrcode` describes the package **entry point**, which is Node-flavoured
 * (`lib/index.js` → `renderer/png` → `pngjs` → `zlib`); Metro cannot resolve
 * `zlib` in React Native, so importing `qrcode` at all would break the bundle at
 * runtime. Only the *core* folder is pure ECMAScript with no `Buffer`, and it
 * has no public types — hence this shim.
 *
 * What we need is exactly one function: `create(text, opts)` → the module
 * matrix. Everything else (rendering) is ours (`src/pairings/qr.ts`).
 */
declare module 'qrcode/lib/core/qrcode' {
  export interface QrBitMatrix {
    /** Modules per side (`21` for version 1 … `177` for version 40). */
    size: number;
    /** Row-major `0|1`, `size * size` long. */
    data: Uint8Array;
  }

  export interface QrCode {
    modules: QrBitMatrix;
    /** 1–40; chosen automatically unless `options.version` pins it. */
    version: number;
    maskPattern: number;
    errorCorrectionLevel: { bit: number };
  }

  export interface QrCreateOptions {
    errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H';
    version?: number;
    maskPattern?: number;
    toSJISFunc?: (text: string) => number | undefined;
  }

  export function create(text: string, options?: QrCreateOptions): QrCode;
}
