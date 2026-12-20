/**
 * Canonical JSON + UTF-8 helpers.
 *
 * Everything signed or hashed in NGE goes through `canonicalJson` so a payload
 * hashes to the same bytes on macOS, PICO, Android and the browser: sorted
 * object keys, no whitespace, `-0` normalised, no `undefined`/non-finite
 * numbers.
 */

export function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

export function utf8ByteLength(text: string): number {
  return utf8Bytes(text).length;
}

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'number') {
    const num = value as number;
    if (!Number.isFinite(num)) throw new TypeError('canonicalJson: non-finite number');
    return JSON.stringify(Object.is(num, -0) ? 0 : num);
  }
  if (kind === 'boolean') return value === true ? 'true' : 'false';
  if (kind === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (kind === 'object') {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const item = object[key];
      if (item === undefined) throw new TypeError(`canonicalJson: undefined at "${key}"`);
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`canonicalJson: unsupported ${kind}`);
}

/** True when `value` is JSON-serialisable (no undefined/functions/symbols/bigint). */
export function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (value === null) return true;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return true;
  if (kind === 'number') return Number.isFinite(value as number);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  if (kind === 'object') {
    const object = value as Record<string, unknown>;
    return Object.keys(object).every((key) => {
      const item = object[key];
      return item !== undefined && isJsonValue(item, depth + 1);
    });
  }
  return false;
}
