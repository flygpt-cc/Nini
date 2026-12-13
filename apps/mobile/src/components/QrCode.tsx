/**
 * The QR itself — one `<View>` per dark *run*, not per module (T826).
 *
 * Two decisions that are not cosmetics:
 *
 *   - **Fixed black on white**, never the palette. A dark-theme QR (light
 *     modules on a dark card) is inverted for many scanners, and a translucent
 *     one fails outright. Scannability outranks theming.
 *   - **A quiet zone is mandatory.** ISO 18004 §6.3.5 asks for 4 modules; the
 *     card's padding provides it, and it is why the symbol is drawn inside a
 *     white box with its own margin rather than flush against the card edge.
 *
 * The matrix comes from `pairings/qr.ts` (pure, decode-tested); this file only
 * paints it, so a broken encoder cannot hide behind a pretty component.
 */

import { memo, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';

import { qrSymbol } from '../pairings/qr';

/** Modules of white border kept around the symbol (the spec's 4, one spare). */
const QUIET_MODULES = 5;

export interface QrCodeProps {
  /** The exact string to encode (a `nini://pair…` link). */
  value: string;
  /** Painted width/height in points. */
  size?: number;
  /** For the accessibility tree: what this code is for, never the code. */
  accessibilityLabel?: string;
  testID?: string;
}

/**
 * `memo` on purpose: the card around it re-renders once a second (countdown)
 * while the symbol itself never changes, and this is ~800 nodes. Without it the
 * whole matrix is reconciled 600 times over a ten-minute code.
 */
export const QrCode = memo(function QrCode({
  value,
  size = 220,
  accessibilityLabel,
  testID,
}: QrCodeProps) {
  const symbol = useMemo(() => {
    try {
      return qrSymbol(value);
    } catch {
      // Too long for version 40 is a programming error; an empty box is still
      // better than a crash on a settings screen. The card hides the QR when it
      // cannot build a link, so this is unreachable in practice.
      return null;
    }
  }, [value]);

  if (!symbol) return <View style={[styles.blank, { width: size, height: size }]} />;

  // Whole-point modules: a fractional module blurs one edge column and is the
  // single most common reason a clean QR fails to scan on a phone screen.
  const module = Math.max(1, Math.floor(size / (symbol.size + QUIET_MODULES * 2)));
  const side = module * (symbol.size + QUIET_MODULES * 2);
  const offset = module * QUIET_MODULES;

  return (
    <View
      style={[styles.canvas, { width: side, height: side }]}
      accessibilityRole="image"
      accessibilityLabel={accessibilityLabel}
      testID={testID}
    >
      {symbol.rows.map((runs, y) =>
        runs.map((run, index) => (
          <View
            key={`${y}:${index}`}
            style={{
              position: 'absolute',
              left: offset + run.x * module,
              top: offset + y * module,
              width: run.width * module,
              height: module,
              backgroundColor: '#000000',
            }}
          />
        )),
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  canvas: { backgroundColor: '#ffffff', borderRadius: 8 },
  blank: { backgroundColor: '#ffffff', borderRadius: 8 },
});
