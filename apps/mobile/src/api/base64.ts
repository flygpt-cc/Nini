/**
 * Minimal UTF-8 <-> base64 helpers.
 *
 * Hermes does not guarantee `atob` / `btoa` / `TextEncoder`, and we must not add
 * a dependency, so the relay bridge payloads are handled here in pure JS.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const LOOKUP: Record<string, number> = (() => {
  const table: Record<string, number> = {};
  for (let i = 0; i < ALPHABET.length; i += 1) {
    table[ALPHABET[i]] = i;
  }
  return table;
})();

/** UTF-8 string -> binary string (one char per byte). */
function toBinary(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) {
      out += String.fromCharCode(code);
    } else if (code < 0x800) {
      out += String.fromCharCode(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out += String.fromCharCode(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      out += String.fromCharCode(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return out;
}

/** Binary string (one char per byte) -> UTF-8 string. */
function fromBinary(binary: string): string {
  let out = '';
  let i = 0;
  while (i < binary.length) {
    const byte = binary.charCodeAt(i);
    if (byte < 0x80) {
      out += String.fromCharCode(byte);
      i += 1;
      continue;
    }
    // Both are assigned in every branch that does not `continue`, so leaving
    // them uninitialised is deliberate (and avoids a dead store).
    let need: number;
    let code: number;
    if ((byte & 0xe0) === 0xc0) {
      need = 1;
      code = byte & 0x1f;
    } else if ((byte & 0xf0) === 0xe0) {
      need = 2;
      code = byte & 0x0f;
    } else if ((byte & 0xf8) === 0xf0) {
      need = 3;
      code = byte & 0x07;
    } else {
      // Invalid lead byte: keep it losslessly rather than throwing.
      out += String.fromCharCode(byte);
      i += 1;
      continue;
    }
    if (i + need >= binary.length) {
      // Truncated sequence: emit the lead byte as-is.
      out += String.fromCharCode(byte);
      i += 1;
      continue;
    }
    let valid = true;
    for (let k = 1; k <= need; k += 1) {
      const cont = binary.charCodeAt(i + k);
      if ((cont & 0xc0) !== 0x80) {
        valid = false;
        break;
      }
      code = (code << 6) | (cont & 0x3f);
    }
    if (!valid) {
      out += String.fromCharCode(byte);
      i += 1;
      continue;
    }
    i += need + 1;
    if (code > 0x10ffff) {
      out += '\uFFFD';
    } else if (code >= 0x10000) {
      const c = code - 0x10000;
      out += String.fromCharCode(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

export function utf8ToBase64(input: string): string {
  const binary = toBinary(input);
  let out = '';
  for (let i = 0; i < binary.length; i += 3) {
    const b0 = binary.charCodeAt(i);
    const has1 = i + 1 < binary.length;
    const has2 = i + 2 < binary.length;
    const b1 = has1 ? binary.charCodeAt(i + 1) : 0;
    const b2 = has2 ? binary.charCodeAt(i + 2) : 0;
    out += ALPHABET[b0 >> 2];
    out += ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += has1 ? ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += has2 ? ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

export function base64ToUtf8(input: string): string {
  const clean = input.replace(/[^A-Za-z0-9+/]/g, '');
  let binary = '';
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = LOOKUP[clean[i]] ?? 0;
    const c1 = LOOKUP[clean[i + 1]] ?? 0;
    const c2 = LOOKUP[clean[i + 2]];
    const c3 = LOOKUP[clean[i + 3]];
    binary += String.fromCharCode((c0 << 2) | (c1 >> 4));
    if (c2 !== undefined) {
      binary += String.fromCharCode(((c1 & 0x0f) << 4) | (c2 >> 2));
    }
    if (c3 !== undefined) {
      binary += String.fromCharCode(((c2 & 0x03) << 6) | c3);
    }
  }
  return fromBinary(binary);
}
