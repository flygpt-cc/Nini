/**
 * iPad keyboard shortcuts (pure, unit-tested).
 *
 * React Native 0.88 declares `onKeyDown` in `ViewPropTypes`, but the iOS
 * Fabric view manager does **not** dispatch it and `TextInput.onKeyPress`
 * carries no modifier flags (checked in `RCTTextInputComponentView.mm`: it
 * emits `{text, eventCount}` only). Global `⌘`-combinations on iPadOS
 * therefore need a native `UIKeyCommand` bridge. This module is the
 * platform-independent half: one normaliser that turns a DOM/bridge key event
 * into an `AppShortcut`, so the JS layer, the web build and a future native
 * bridge all agree on the mapping.
 *
 *   ⌘K    → palette      (command palette)
 *   ⌘N    → newSession
 *   ⌘⏎    → send
 *   Esc   → stop         (abort the running turn)
 *
 * On Android the primary modifier is Ctrl instead of ⌘.
 */

export type ShortcutAction = 'palette' | 'newSession' | 'send' | 'stop';

export type KeyPlatform = 'ios' | 'android' | 'web' | 'other';

/** The subset of `KeyboardEvent` / native bridge payload we read. */
export interface KeyStroke {
  key?: string | null;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

function normaliseKey(key: string | null | undefined): string | null {
  if (typeof key !== 'string' || key.length === 0) return null;
  const lower = key.toLowerCase();
  // DOM uses "Esc"/"Escape", native bridges use either; Enter too.
  if (lower === 'esc' || lower === 'escape') return 'escape';
  if (lower === 'enter' || lower === 'return') return 'enter';
  if (lower === ' ') return 'space';
  return lower;
}

/** ⌘ on Apple platforms and the web, Ctrl on Android. */
export function primaryModifier(platform: KeyPlatform): 'meta' | 'ctrl' {
  return platform === 'android' ? 'ctrl' : 'meta';
}

/**
 * Map a key stroke to an app shortcut, or `null` when it is ordinary typing.
 * Escape is modifier-free on purpose: it must work with the software keyboard
 * dismissed, and never fires while text is being composed.
 */
export function matchShortcut(
  stroke: KeyStroke | null | undefined,
  platform: KeyPlatform,
): ShortcutAction | null {
  if (!stroke) return null;
  const key = normaliseKey(stroke.key);
  if (!key) return null;
  if (key === 'escape') return 'stop';
  if (stroke.altKey) return null;
  const usesMeta = primaryModifier(platform) === 'meta';
  const primary = usesMeta ? stroke.metaKey === true : stroke.ctrlKey === true;
  if (!primary) return null;
  if (key === 'k') return 'palette';
  if (key === 'n') return 'newSession';
  if (key === 'enter') return 'send';
  return null;
}

const LABELS: Record<ShortcutAction, { mac: string; other: string; plain: string }> = {
  palette: { mac: '⌘K', other: 'Ctrl K', plain: 'K' },
  newSession: { mac: '⌘N', other: 'Ctrl N', plain: 'N' },
  send: { mac: '⌘⏎', other: 'Ctrl ⏎', plain: '⏎' },
  stop: { mac: 'Esc', other: 'Esc', plain: 'Esc' },
};

/** Human label for a hint chip (`⌘K` on iPad, `Ctrl K` elsewhere). */
export function shortcutLabel(action: ShortcutAction, platform: KeyPlatform): string {
  const entry = LABELS[action];
  if (platform === 'ios' || platform === 'web') return entry.mac;
  if (platform === 'android') return entry.other;
  return entry.plain;
}
