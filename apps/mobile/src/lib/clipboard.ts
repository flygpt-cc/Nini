/**
 * The app's only door to the system clipboard.
 *
 * RN 0.88 still ships `Clipboard` inside `react-native` (`Clipboard.setString`).
 * It is deprecated — the getter warns once, telling you to install
 * `@react-native-clipboard/clipboard` — but it is *not* removed and it is the
 * only write path available: this repo has no `expo-clipboard` dependency and
 * new packages cannot be installed right now. So the warning is accepted, and
 * kept where it does the least harm: the deprecated getter is read lazily (on
 * the first copy, via Metro's use-site property access), not at module load.
 *
 * The whole deprecation is contained here. Swapping to `expo-clipboard` later
 * means: one import (`setStringAsync`) and the body of `writeClipboard` — no
 * caller changes, because `copyText` is already Promise-shaped.
 */

import { Clipboard } from 'react-native';

import { runCopy } from './copy';

/** Copy `text` (trimmed) to the system clipboard. Never throws. */
export function copyText(text: string): Promise<boolean> {
  return runCopy(text, writeClipboard);
}

function writeClipboard(value: string): void {
  Clipboard.setString(value);
}
