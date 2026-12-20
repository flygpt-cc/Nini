/**
 * T1341: runtime polyfills for the older WebKit (Safari 14 / macOS 11) that
 * Intel Macs stuck on older macOS still ship.
 *
 * This module is imported as the **first** import of `main.tsx`, so it is
 * evaluated before React or any other application module. Every polyfill is
 * feature-detected: an existing (native) implementation is never overwritten.
 * The `typeof` guards keep the same file safe to evaluate under Node in tests.
 *
 * The build target (`apps/web/vite.config.ts`) lowers syntax to ES2020 /
 * Safari 14; this file covers the *runtime* APIs that target cannot polyfill
 * at build time.
 */

type AnyRecord = Record<string, unknown>;

const hasFunction = (target: object, key: string): boolean =>
  typeof (target as AnyRecord)[key] === 'function';

const define = (target: object, key: string, value: unknown): void => {
  if (hasFunction(target, key)) return;
  try {
    Object.defineProperty(target, key, { value, writable: true, configurable: true });
  } catch {
    /* frozen / non-configurable prototype: leave it alone and continue */
  }
};

const toIntegerOrInfinity = (value: unknown): number => {
  const number = Number(value);
  if (Number.isNaN(number) || number === 0) return 0;
  if (!Number.isFinite(number)) return number;
  return number < 0 ? Math.ceil(number) : Math.floor(number);
};

const sliceLike = (value: unknown): unknown[] => Array.prototype.slice.call(value) as unknown[];

if (typeof Array !== 'undefined') {
  // Safari 15.4+ (Chrome 92+, Firefox 90+).
  define(Array.prototype, 'at', function at(this: unknown[], index: unknown): unknown {
    const length = this.length >>> 0;
    let k = toIntegerOrInfinity(index);
    if (k < 0) k += length;
    if (k < 0 || k >= length) return undefined;
    return this[k];
  });

  // Safari 15.4+ (Chrome 97+, Firefox 104+).
  define(
    Array.prototype,
    'findLast',
    function findLast(
      this: unknown[],
      predicate: (value: unknown, index: number, array: unknown[]) => unknown,
      thisArg?: unknown,
    ): unknown {
      if (typeof predicate !== 'function') {
        throw new TypeError('findLast predicate must be a function');
      }
      for (let i = this.length - 1; i >= 0; i -= 1) {
        if (predicate.call(thisArg, this[i], i, this)) return this[i];
      }
      return undefined;
    },
  );

  define(
    Array.prototype,
    'findLastIndex',
    function findLastIndex(
      this: unknown[],
      predicate: (value: unknown, index: number, array: unknown[]) => unknown,
      thisArg?: unknown,
    ): number {
      if (typeof predicate !== 'function') {
        throw new TypeError('findLastIndex predicate must be a function');
      }
      for (let i = this.length - 1; i >= 0; i -= 1) {
        if (predicate.call(thisArg, this[i], i, this)) return i;
      }
      return -1;
    },
  );

  // ES2023 change-array-by-copy methods (Safari 16+).
  define(
    Array.prototype,
    'toSorted',
    function toSorted(
      this: unknown[],
      compareFn?: (a: unknown, b: unknown) => number,
    ): unknown[] {
      const copy = sliceLike(this);
      if (typeof compareFn === 'function') copy.sort(compareFn);
      else copy.sort();
      return copy;
    },
  );

  define(Array.prototype, 'toReversed', function toReversed(this: unknown[]): unknown[] {
    return sliceLike(this).reverse();
  });

  define(
    Array.prototype,
    'with',
    function withValue(this: unknown[], index: unknown, value: unknown): unknown[] {
      const copy = sliceLike(this);
      const length = copy.length;
      let k = toIntegerOrInfinity(index);
      if (k < 0) k += length;
      if (k < 0 || k >= length) {
        throw new RangeError(`Invalid index: ${String(index)}`);
      }
      copy[k] = value;
      return copy;
    },
  );
}

if (typeof String !== 'undefined') {
  define(String.prototype, 'at', function at(this: string, index: unknown): string | undefined {
    const text = String(this);
    const length = text.length;
    let k = toIntegerOrInfinity(index);
    if (k < 0) k += length;
    if (k < 0 || k >= length) return undefined;
    return text.charAt(k);
  });

  // Safari 13.1+ (Chrome 85+, Firefox 77+): Safari 14 has it, older webviews do not.
  define(
    String.prototype,
    'replaceAll',
    function replaceAll(
      this: string,
      search: unknown,
      replacement: unknown,
    ): string {
      const text = String(this);
      if (search instanceof RegExp) {
        if (!search.global) {
          throw new TypeError('replaceAll must be called with a global RegExp');
        }
        const replaced = text.replace(search, replacement as string);
        return replaced;
      }
      const needle = String(search);
      const replacementText =
        typeof replacement === 'function'
          ? (replacement as (match: string, offset: number, whole: string) => string)
          : null;
      if (needle === '') {
        let out = '';
        for (let i = 0; i <= text.length; i += 1) {
          out += replacementText
            ? replacementText('', i, text)
            : String(replacement);
          if (i < text.length) out += text.charAt(i);
        }
        return out;
      }
      const parts = text.split(needle);
      if (!replacementText) return parts.join(String(replacement));
      let out = parts[0];
      let offset = 0;
      for (let i = 1; i < parts.length; i += 1) {
        offset += parts[i - 1].length; // index of the next match
        out += replacementText(needle, offset, text);
        offset += needle.length;
        out += parts[i];
      }
      return out;
    },
  );
}

if (typeof Object !== 'undefined') {
  // Safari 15.4+ (Chrome 93+, Firefox 92+).
  define(Object, 'hasOwn', function hasOwn(object: unknown, key: PropertyKey): boolean {
    if (object === null || object === undefined) {
      throw new TypeError('Cannot convert undefined or null to object');
    }
    return Object.prototype.hasOwnProperty.call(Object(object), key);
  });
}

// `crypto.randomUUID` is Safari 15.4+ (Chrome 92+, Firefox 95+). Safari 14 has
// `crypto.getRandomValues`, so build an RFC 4122 v4 UUID from 16 random bytes.
if (typeof globalThis !== 'undefined') {
  const cryptoObject = (globalThis as { crypto?: Crypto }).crypto;
  if (
    cryptoObject &&
    typeof cryptoObject.randomUUID !== 'function' &&
    typeof cryptoObject.getRandomValues === 'function'
  ) {
    const randomUUID = (): `${string}-${string}-${string}-${string}-${string}` => {
      const bytes = new Uint8Array(16);
      cryptoObject.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
      bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
      let hex = '';
      for (let i = 0; i < bytes.length; i += 1) {
        hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      }
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as `${string}-${string}-${string}-${string}-${string}`;
    };
    try {
      Object.defineProperty(cryptoObject, 'randomUUID', {
        value: randomUUID,
        writable: true,
        configurable: true,
      });
    } catch {
      /* non-configurable crypto: callers already have a fallback */
    }
  }

  // Safari 15.4+ (Chrome 98+, Firefox 94+). JSON round-trip is the documented
  // fallback for the plain data the console clones; exotic values still throw
  // like they did before the API existed.
  if (typeof (globalThis as { structuredClone?: unknown }).structuredClone !== 'function') {
    const structuredCloneFallback = <T>(value: T): T => {
      if (value === undefined) return value;
      if (typeof value === 'function' || typeof value === 'symbol') {
        throw new TypeError('structuredClone fallback cannot clone functions or symbols');
      }
      return JSON.parse(JSON.stringify(value)) as T;
    };
    try {
      Object.defineProperty(globalThis, 'structuredClone', {
        value: structuredCloneFallback,
        writable: true,
        configurable: true,
      });
    } catch {
      /* ignore */
    }
  }

  // Safari 17.4+ (Chrome 119+, Firefox 121+); some dependencies use it.
  const promiseCtor = Promise as unknown as {
    withResolvers?: <T>() => {
      promise: Promise<T>;
      resolve: (value: T | PromiseLike<T>) => void;
      reject: (reason?: unknown) => void;
    };
  };
  if (typeof promiseCtor.withResolvers !== 'function') {
    try {
      promiseCtor.withResolvers = function withResolvers<T>() {
        let resolve!: (value: T | PromiseLike<T>) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };
    } catch {
      /* ignore */
    }
  }
}

export {};
