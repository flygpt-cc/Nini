/**
 * One-line feedback for the open screen — the toast slot `ChatScreen` owns.
 *
 * A module-level sink, the same shape as `notify/local.ts`. The copy buttons sit
 * deep inside the transcript (bubble → part → markdown → code block); drilling a
 * callback through those four components would buy nothing but churn, and the
 * sink lets `Markdown` stay a memoised, context-free renderer.
 *
 * `showToast` never throws, and with no sink wired it is a no-op (node tests,
 * screens that do not render a toast — copying still works, just silently).
 */

export type ToastSink = (message: string | null) => void;

let sink: ToastSink | null = null;

/** Wire the screen's toast state, or pass `null` on unmount. */
export function setToastSink(next: ToastSink | null): void {
  sink = next;
}

/** Show `message`; `null` hides the toast. */
export function showToast(message: string | null): void {
  try {
    sink?.(message);
  } catch {
    // A toast that fails to render must never break the copy that caused it.
  }
}
