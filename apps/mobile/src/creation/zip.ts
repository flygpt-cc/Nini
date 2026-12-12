/**
 * A ZIP writer small enough to live in the JS bundle (T821).
 *
 * Why hand-rolled instead of a dependency:
 *
 *   - the daemon has **no** export / archive route (checked: `apps/nini-service`
 *     exposes `files.raw` and nothing that zips a directory), so the phone has to
 *     produce the archive itself;
 *   - a native zip module cannot be delivered over the air, and this feature is
 *     JS-only on purpose — so a pure-JS writer keeps the OTA path intact;
 *   - `fflate` / `jszip` would add 8–100 KB to the bundle for one call. This file
 *     is ~2 KB minified and does exactly one thing: **store** (method 0), which
 *     every unzip implementation accepts. Chapters are UTF-8 Markdown; the
 *     ～30 % that DEFLATE would save is a fine trade for zero dependencies.
 *
 * Format notes (PKWARE APPNOTE 6.3.9, §4.3 structure):
 *
 *   - names are UTF-8 and bit 11 of the general-purpose flag is set, so a Chinese
 *     title unzips correctly instead of as mojibake;
 *   - offsets / sizes are little-endian 32-bit: a bundle at the 10 MiB-per-file
 *     cap stays far below 4 GiB, so no ZIP64 member is ever needed;
 *   - no extra field, no comment, no directory entries — directories are implied
 *     by the file names.
 *
 * Everything here is pure (Uint8Array in, Uint8Array out) so
 * `scripts/creation.test.mjs` can build a real archive in Node and verify it with
 * the system `unzip`.
 */

/* ------------------------------------------------------------------- crc32 */

/** Standard PKZIP CRC-32 table (polynomial 0xEDB88320), built once. */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

/** CRC-32 of `data`, as an unsigned 32-bit integer (the value a zip header stores). */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* -------------------------------------------------------------------- time */

/** The two MS-DOS fields every zip header carries. */
export interface ZipStamp {
  time: number;
  date: number;
}

/**
 * MS-DOS date / time, in **local** time (that is what the format means).
 *
 * Years before 1980 cannot be represented; they clamp to 1980 rather than
 * wrapping into a negative bit pattern.
 */
export function zipStamp(at: Date): ZipStamp {
  const year = Math.max(1980, at.getFullYear());
  const date = ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2);
  return { time: time & 0xffff, date: date & 0xffff };
}

/* ----------------------------------------------------------------- headers */

/** One member, once its bytes have been read (CRC and size are also in the header). */
export interface ZipMember {
  /** Path inside the archive, `/`-separated, UTF-8. */
  name: string;
  /** Uncompressed byte count (method 0 ⇒ compressed size is the same). */
  size: number;
  crc: number;
}

export const ZIP_LOCAL_SIGNATURE = 0x04034b50;
export const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
export const ZIP_END_SIGNATURE = 0x06054b50;

/** version needed to extract = 2.0 (the floor for a deflate/store member). */
const VERSION = 20;
/** Bit 11: file names and comments are UTF-8. */
const FLAG_UTF8 = 0x0800;
/** Method 0: stored. */
const METHOD_STORE = 0;

const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;

/**
 * UTF-8 bytes for a name, by hand.
 *
 * `TextEncoder` is **not** in Hermes (React Native 0.88 still ships without it),
 * and an archive whose Chinese file names throw at share time would be a very
 * quiet way to lose the user's export. Lone surrogates become U+FFFD, the same
 * thing any UTF-8 encoder does.
 */
export function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      } else {
        code = 0xfffd; // a high surrogate with no low half is not a character
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd; // ... and neither is a stray low half
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

function header(size: number): { bytes: Uint8Array; view: DataView } {
  const bytes = new Uint8Array(size);
  return { bytes, view: new DataView(bytes.buffer) };
}

/** The 30-byte local file header that precedes each member's data. */
export function localHeader(member: ZipMember, stamp: ZipStamp): Uint8Array {
  const name = utf8Bytes(member.name);
  const { bytes, view } = header(LOCAL_HEADER_BYTES + name.length);
  view.setUint32(0, ZIP_LOCAL_SIGNATURE, true);
  view.setUint16(4, VERSION, true);
  view.setUint16(6, FLAG_UTF8, true);
  view.setUint16(8, METHOD_STORE, true);
  view.setUint16(10, stamp.time, true);
  view.setUint16(12, stamp.date, true);
  view.setUint32(14, member.crc, true);
  view.setUint32(18, member.size, true);
  view.setUint32(22, member.size, true);
  view.setUint16(26, name.length, true);
  view.setUint16(28, 0, true);
  bytes.set(name, LOCAL_HEADER_BYTES);
  return bytes;
}

/** One member plus where its local header actually landed. */
export interface ZipPlacedMember extends ZipMember {
  /** Byte offset of the local header inside the archive. */
  offset: number;
}

/** The 46-byte central directory header (one per member, all at the end). */
export function centralHeader(member: ZipPlacedMember, stamp: ZipStamp): Uint8Array {
  const name = utf8Bytes(member.name);
  const { bytes, view } = header(CENTRAL_HEADER_BYTES + name.length);
  view.setUint32(0, ZIP_CENTRAL_SIGNATURE, true);
  // version made by: 20 (MS-DOS / FAT, no external attributes worth reading).
  view.setUint16(4, VERSION, true);
  view.setUint16(6, VERSION, true);
  view.setUint16(8, FLAG_UTF8, true);
  view.setUint16(10, METHOD_STORE, true);
  view.setUint16(12, stamp.time, true);
  view.setUint16(14, stamp.date, true);
  view.setUint32(16, member.crc, true);
  view.setUint32(20, member.size, true);
  view.setUint32(24, member.size, true);
  view.setUint16(28, name.length, true);
  view.setUint16(30, 0, true); // extra field length
  view.setUint16(32, 0, true); // comment length
  view.setUint16(34, 0, true); // disk number start
  view.setUint16(36, 0, true); // internal attributes
  view.setUint32(38, 0, true); // external attributes
  view.setUint32(42, member.offset, true);
  bytes.set(name, CENTRAL_HEADER_BYTES);
  return bytes;
}

/** The 22-byte end-of-central-directory record. */
export function endRecord(count: number, centralSize: number, centralOffset: number): Uint8Array {
  const { bytes, view } = header(END_RECORD_BYTES);
  view.setUint32(0, ZIP_END_SIGNATURE, true);
  view.setUint16(4, 0, true); // this disk
  view.setUint16(6, 0, true); // disk with the central directory
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  view.setUint16(20, 0, true); // comment length
  return bytes;
}

/* -------------------------------------------------------------- whole zip */

export interface ZipSource {
  /** Path inside the archive (`chapters/ch-01.md`). */
  name: string;
  bytes: Uint8Array;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * A complete archive in memory.
 *
 * The phone does **not** use this path for a real work — an asset-heavy bundle
 * would hold every file at once (see `seal-run.ts`, which appends one member at a
 * time). This exists for tests and for tiny bundles, and shares the exact header
 * code with the streaming path so the tests cover both.
 */
export function zipStore(sources: readonly ZipSource[], at: Date): Uint8Array {
  const stamp = zipStamp(at);
  const parts: Uint8Array[] = [];
  const placed: ZipPlacedMember[] = [];
  let offset = 0;
  for (const source of sources) {
    const member: ZipPlacedMember = {
      name: source.name,
      size: source.bytes.length,
      crc: crc32(source.bytes),
      offset,
    };
    const local = localHeader(member, stamp);
    parts.push(local, source.bytes);
    placed.push(member);
    offset += local.length + source.bytes.length;
  }
  const central = placed.map((member) => centralHeader(member, stamp));
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  parts.push(...central, endRecord(placed.length, centralSize, offset));
  return concat(parts);
}

/** How many bytes the central directory of `count` members with these names takes. */
export function centralSizeOf(members: readonly ZipMember[]): number {
  return members.reduce(
    (sum, member) => sum + CENTRAL_HEADER_BYTES + utf8Bytes(member.name).length,
    0,
  );
}
