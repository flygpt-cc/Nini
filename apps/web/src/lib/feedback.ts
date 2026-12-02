/**
 * When an action deserves a toast, and when it does not.
 *
 * A successful send / run / retry / import already has on-screen feedback (the
 * message row appears, the panel refreshes). Stacking a toast on top is noise —
 * the transcript is the record. Only failures need the floating layer, because
 * a failure otherwise leaves the screen looking unchanged.
 *
 * Kept dependency-free so a plain node test can assert the rule
 * (`apps/web/scripts/feedback.test.mjs`).
 */

export interface ActionOutcome {
  ok: boolean;
  /** Error detail; ignored on success. */
  message?: string;
}

export interface FailureToast {
  kind: 'error';
  text: string;
}

/** `null` on success (never toast); an error toast on failure. */
export function failureToast(outcome: ActionOutcome, prefix: string): FailureToast | null {
  if (outcome.ok) return null;
  const detail = (outcome.message ?? '').trim();
  return { kind: 'error', text: detail ? `${prefix}${detail}` : prefix };
}
