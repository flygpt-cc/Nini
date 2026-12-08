/**
 * Composer state ladder (`docs/brand/COMPOSER.md` §States).
 *
 * The composer has one accent (indigo) and a strict weight ladder:
 *
 *   idle → focus → has-text → running          (offline is a side exit)
 *
 * Nothing here touches the DOM: the component maps `sendTone` / `primary` onto
 * `data-*` attributes and `index.css` owns the paint. Keeping the ladder in a
 * pure function means the state table can be asserted without a browser and
 * the TUI / app renderers can port it one-to-one.
 */

export type ComposerState = 'idle' | 'focus' | 'has-text' | 'running' | 'offline';

/** `stop` is the filled slot while a turn runs; `send` is filled once there is a draft. */
export type ComposerPrimary = 'send' | 'stop';

export interface ComposerInput {
  /** No session, or the socket is down. Wins over every other state. */
  offline?: boolean;
  /** A turn is running on this session (local send or server `status: running`). */
  running?: boolean;
  /** Non-empty draft, or at least one staged image. */
  hasText?: boolean;
  /** Focus is anywhere inside the composer (`:focus-within`). */
  focused?: boolean;
  /**
   * The send action is actually allowed right now (connected, nothing
   * uploading). Defaults to true; `false` keeps the square dim even with a
   * draft so the button never promises a click it will refuse.
   */
  sendable?: boolean;
}

export interface ComposerVisual {
  state: ComposerState;
  /** Empty send is a dim outline; a real draft is brand-filled. */
  sendTone: 'dim' | 'filled';
  /** Which square owns the filled slot: `send` while idle/draft, `stop` while running. */
  primary: ComposerPrimary;
}

export function composerState(input: ComposerInput): ComposerState {
  if (input.offline) return 'offline';
  if (input.running) return 'running';
  if (input.hasText) return 'has-text';
  if (input.focused) return 'focus';
  return 'idle';
}

export function composerVisual(input: ComposerInput): ComposerVisual {
  const state = composerState(input);
  return {
    state,
    // While a turn runs the send square steps back: the filled slot is stop.
    sendTone: state === 'has-text' && input.sendable !== false ? 'filled' : 'dim',
    primary: state === 'running' ? 'stop' : 'send',
  };
}

export interface SteerHintInput {
  /** A turn is running on this session. */
  running: boolean;
  /** There is a draft to send into the running turn. */
  hasDraft: boolean;
  /** The daemon advertises `prompt.steer` (otherwise Enter queues, it does not steer). */
  steer: boolean;
}

/**
 * Should the context row carry the one keyboard hint we still show?
 *
 * 2026-12-07: the always-on `Enter 发送 · Shift+Enter 换行` line was removed — it
 * was noise after the first five minutes. The only shortcut that is not
 * discoverable from the buttons is "a draft + a running turn": Enter steers the
 * running turn, ⌘/Ctrl+Enter queues. It appears **only** in that state, and only
 * on a daemon that actually supports steering (else the copy would be a lie).
 */
export function showSteerHint(input: SteerHintInput): boolean {
  return input.running && input.hasDraft && input.steer;
}

export interface QueueFallbackHintInput {
  /** A turn is running on this session. */
  running: boolean;
  /** The daemon advertises `prompt.steer` at all. */
  daemonSteer: boolean;
  /** …and this conversation's agent supports it (`steerOn`). */
  steer: boolean;
  /** Enter queues on this session (`prompt.queue`), so the hint's promise is true. */
  queue: boolean;
}

/**
 * Should the context row explain *why* Enter queues instead of steering?
 *
 * `opencode` / `workbuddy` advertise the daemon capability but not the agent
 * one, so Enter queues and nothing visibly "steers". Without a line saying so,
 * the user reads the missing steer as a broken button. Shown for the whole
 * running turn (not just with a draft): the point is to say it **before** they
 * press Enter. A daemon that has no `prompt.steer` at all is not this case (its
 * Enter is an ordinary send, which already answers with the busy banner).
 */
export function showQueueFallbackHint(input: QueueFallbackHintInput): boolean {
  return input.running && input.daemonSteer && !input.steer && input.queue;
}
