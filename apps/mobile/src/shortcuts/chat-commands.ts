/**
 * The conversation pane's command seam.
 *
 * `App.tsx` owns navigation and the command palette, but only `ChatScreen`
 * owns the draft text and the abort call. A tiny module-level bus keeps the two
 * apart without lifting message state into the shell (which the task forbids):
 * `ChatScreen` registers on mount, the shell / palette dispatch into whatever is
 * currently registered. Nothing is queued — a command with no live chat is a
 * no-op, which is what a palette pressed on the "select a session" placeholder
 * should do.
 */

export type ChatCommand = 'send' | 'stop';

export type ChatCommandHandler = (command: ChatCommand) => void;

const handlers = new Set<ChatCommandHandler>();

/** Register a handler; returns the unregister function for `useEffect`. */
export function registerChatCommandHandler(handler: ChatCommandHandler): () => void {
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}

/** Dispatch to every live handler (normally exactly one ChatScreen). */
export function dispatchChatCommand(command: ChatCommand): void {
  for (const handler of Array.from(handlers)) {
    try {
      handler(command);
    } catch {
      // A throwing handler must not break the palette action that follows.
    }
  }
}

/** Test helper: how many screens are listening (0 when none is mounted). */
export function chatCommandHandlerCount(): number {
  return handlers.size;
}
