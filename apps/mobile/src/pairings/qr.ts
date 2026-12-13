/**
 * The QR matrix, and the run-length form the phone actually paints (T826).
 *
 * `qrcode` is a Node package whose entry point pulls `pngjs` → `zlib`, which
 * React Native has no resolver for. The **core** encodes without any of that
 * (`lib/core/qrcode.js` requires only its siblings), so this module imports the
 * core directly and owns the two remaining decisions:
 *
 *   1. **Error correction `M`** — ~15% recoverable. `L` would make the matrix one
 *      version smaller and harder to read off a glossy phone screen at arm's
 *      length; `Q`/`H` buy tolerance we do not need for a 40-character payload
 *      and cost 4–8 modules per side. (A lost code is re-minted in one tap; the
 *      cost of a bad scan is much higher.)
 *   2. **Runs, not modules.** A version-5 symbol is 37×37 = 1369 cells; one
 *      `<View>` per dark cell is 700+ nodes on a screen that also has a
 *      countdown ticking every second. Grouping consecutive dark cells in a row
 *      into one rectangle cuts that to roughly a third, with identical output.
 *
 * Dependency-free apart from the type-only decoder above, so
 * `scripts/pairing-qr.test.mjs` compiles it with `tsc`, renders a PBM and has
 * OpenCV **decode** it — the matrix is verified against a real decoder, not just
 * against its own shape.
 */

import { create } from 'qrcode/lib/core/qrcode';

export interface QrRun {
  /** Left offset in modules (quiet zone excluded). */
  x: number;
  /** Width in modules. */
  width: number;
}

export interface QrSymbol {
  /** Modules per side, quiet zone excluded. */
  size: number;
  /** One entry per row; each is the dark runs of that row, left to right. */
  rows: QrRun[][];
  /** `1`–`40` — useful in a test and for logging *sizes*, never content. */
  version: number;
}

/** Dark cells of one row, coalesced into runs (same pixels, fewer nodes). */
function rowRuns(row: Uint8Array, size: number, offset: number): QrRun[] {
  const runs: QrRun[] = [];
  let start = -1;
  for (let x = 0; x <= size; x += 1) {
    const dark = x < size && row[offset + x] === 1;
    if (dark && start < 0) start = x;
    else if (!dark && start >= 0) {
      runs.push({ x: start, width: x - start });
      start = -1;
    }
  }
  return runs;
}

/**
 * Encode `text` at error-correction `M`.
 *
 * Throws (the library's own error) when the payload does not fit version 40 —
 * 2953 bytes at M. A pairing link is ~100 bytes, so this is a programming error,
 * not a runtime case; the screen catches nothing on purpose.
 */
export function qrSymbol(text: string): QrSymbol {
  const raw = (text ?? '').trim();
  if (!raw) throw new Error('qrSymbol: empty payload');
  const code = create(raw, { errorCorrectionLevel: 'M' });
  const { size, data } = code.modules;
  const rows: QrRun[][] = [];
  for (let y = 0; y < size; y += 1) rows.push(rowRuns(data, size, y * size));
  return { size, rows, version: code.version };
}

/** Plain `0|1` rows — the shape a PBM/PNG renderer or a test harness wants. */
export function qrBits(symbol: QrSymbol): number[][] {
  const grid: number[][] = Array.from({ length: symbol.size }, () =>
    new Array<number>(symbol.size).fill(0),
  );
  symbol.rows.forEach((runs, y) => {
    for (const run of runs) {
      for (let x = run.x; x < run.x + run.width; x += 1) grid[y][x] = 1;
    }
  });
  return grid;
}
