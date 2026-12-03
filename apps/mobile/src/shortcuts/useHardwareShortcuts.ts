/**
 * Hardware-key hook for the four iPad shortcuts.
 *
 * Reality check for RN 0.88 on iOS (see `keys.ts`): there is no core API that
 * delivers ⌘-combinations to JS — `View.onKeyDown` is typed but not dispatched
 * by the iOS Fabric view manager, and `TextInput.onKeyPress` drops modifiers.
 * So this hook:
 *
 *   1. binds a DOM `keydown` listener on the web build (works today);
 *   2. binds `globalThis.NiniKeyCommands` when a native `UIKeyCommand` bridge
 *      is present (documented seam, not shipped in this change);
 *   3. otherwise reports `supported: false`, and the UI keeps its tap targets
 *      (`⌘K` chip, `⌘N` button, send/stop buttons) so every action stays
 *      reachable without a keyboard.
 *
 * It never throws and never swallows typing: the listener only fires on a full
 * match and calls `preventDefault` on that match alone.
 */

import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';

import { matchShortcut, type KeyPlatform, type KeyStroke, type ShortcutAction } from './keys';

export type ShortcutHandler = (action: ShortcutAction) => void;

interface KeyboardEventLike extends KeyStroke {
  preventDefault?: () => void;
}

interface NativeBridge {
  /** Subscribe to native key events; returns an unsubscribe function. */
  addListener?: (
    event: 'key',
    listener: (payload: KeyStroke) => void,
  ) => { remove?: () => void } | (() => void) | void;
  subscribe?: (listener: (payload: KeyStroke) => void) => () => void;
}

export interface HardwareShortcuts {
  /** True when some binding (web DOM or native bridge) is live. */
  supported: boolean;
  /** Platform used for label formatting (`⌘K` vs `Ctrl K`). */
  platform: KeyPlatform;
}

function currentPlatform(): KeyPlatform {
  if (Platform.OS === 'ios') return 'ios';
  if (Platform.OS === 'android') return 'android';
  if (Platform.OS === 'web') return 'web';
  return 'other';
}

function nativeBridge(): NativeBridge | undefined {
  const scope = globalThis as unknown as { NiniKeyCommands?: NativeBridge };
  return scope.NiniKeyCommands;
}

export function useHardwareShortcuts(handler: ShortcutHandler): HardwareShortcuts {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const platform = currentPlatform();
  const [supported, setSupported] = useState<boolean>(() => platform === 'web');

  useEffect(() => {
    const dispatch = (stroke: KeyStroke) => {
      const action = matchShortcut(stroke, platform);
      if (action) handlerRef.current(action);
      return action !== null;
    };

    if (platform === 'web') {
      const scope = globalThis as unknown as {
        addEventListener?: (type: string, listener: (event: KeyboardEventLike) => void) => void;
        removeEventListener?: (type: string, listener: (event: KeyboardEventLike) => void) => void;
      };
      if (typeof scope.addEventListener !== 'function') {
        setSupported(false);
        return;
      }
      const listener = (event: KeyboardEventLike) => {
        if (dispatch(event)) event.preventDefault?.();
      };
      scope.addEventListener('keydown', listener);
      setSupported(true);
      return () => scope.removeEventListener?.('keydown', listener);
    }

    const bridge = nativeBridge();
    if (!bridge) {
      setSupported(false);
      return;
    }
    let remove: (() => void) | undefined;
    if (typeof bridge.subscribe === 'function') {
      remove = bridge.subscribe((stroke) => {
        dispatch(stroke);
      });
    } else if (typeof bridge.addListener === 'function') {
      const subscription = bridge.addListener('key', (stroke) => {
        dispatch(stroke);
      });
      if (typeof subscription === 'function') remove = subscription;
      else if (subscription && typeof subscription.remove === 'function')
        remove = subscription.remove;
    }
    setSupported(true);
    return () => remove?.();
  }, [platform]);

  return { supported, platform };
}

/* Keeping the software keyboard off the composer (iPad landscape included) is
 * `useKeyboardInset`'s job in `src/keyboard`, not this hook's. */
