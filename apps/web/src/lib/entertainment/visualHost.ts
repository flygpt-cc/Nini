/**
 * Web host adapter for `kind: 'visual'` cards.
 *
 * The web console does not embed the Godot Web export yet, so a pick builds the
 * same `nini.hostbridge/1` `host.launch` message the contract validates and
 * posts it to the parent window (the Tauri shell listens there) when running in
 * an iframe/window with a parent; otherwise `launchVisualCard` returns an
 * explicit placeholder. Nothing here fakes a launched runtime.
 */

import {
  launchVisualCard,
  type VisualGameCard,
  type VisualHostLike,
  type VisualLaunchResult,
} from '../../../../mobile/src/entertainment/visual';

export function webVisualHost(): VisualHostLike | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const target = window.parent;
    if (!target || typeof target.postMessage !== 'function') return undefined;
    return {
      postMessage(message, targetOrigin) {
        target.postMessage(message, targetOrigin);
      },
    };
  } catch {
    return undefined;
  }
}

export function launchVisualCardInWeb(card: VisualGameCard): VisualLaunchResult {
  return launchVisualCard(card, webVisualHost());
}
