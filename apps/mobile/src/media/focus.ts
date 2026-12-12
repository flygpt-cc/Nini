/**
 * One media focus for the whole app: audio and video never play together.
 *
 * The phone can hold several players at once (a podcast block and a video block
 * in the same session). Without an arbiter, starting the video leaves the
 * podcast running underneath it — two soundtracks, one of them invisible.
 *
 * So every player claims this focus before it makes noise:
 *
 *   audio.play()  → mediaFocus.claim('audio')
 *   video.play()  → mediaFocus.claim('video')
 *
 * Claiming is a broadcast: the previous owner hears the new owner and pauses
 * itself (`shouldPause`). Releasing only works for the current owner, and it
 * never resumes the other player implicitly — resuming is always a user tap.
 *
 * Dependency-free (a tiny observer, no React) so the test can drive it.
 */

export type MediaOwner = 'audio' | 'video';

export type MediaFocusListener = (owner: MediaOwner | null) => void;

export class MediaFocus {
  private owner: MediaOwner | null = null;
  private readonly listeners = new Set<MediaFocusListener>();

  /** The player currently allowed to make sound. */
  current(): MediaOwner | null {
    return this.owner;
  }

  /** Subscribe to owner changes; returns the unsubscribe function. */
  subscribe(listener: MediaFocusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Take the focus. A repeat claim by the same owner is a no-op. */
  claim(owner: MediaOwner): void {
    if (this.owner === owner) return;
    this.owner = owner;
    for (const listener of [...this.listeners]) listener(owner);
  }

  /** Give the focus back — only if this owner still holds it. */
  release(owner: MediaOwner): void {
    if (this.owner !== owner) return;
    this.owner = null;
    for (const listener of [...this.listeners]) listener(null);
  }
}

/**
 * Should `owner` pause now that `active` holds the focus? `null` (nobody) or
 * this owner's own claim both mean "no".
 */
export function shouldPause(owner: MediaOwner, active: MediaOwner | null): boolean {
  return active !== null && active !== owner;
}

/** The app-wide arbiter. Components import this instance; tests use their own. */
export const mediaFocus = new MediaFocus();
