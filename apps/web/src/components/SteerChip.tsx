/**
 * Mid-turn delivery chips (ADR-0007 §8) — the Web view of one steer row.
 *
 * The chip is the only *status* surface for a steer; the row keeps its own
 * message body (unlike the TUI, which folds chip + snippet into one block). The
 * copy is the frozen §8 set (`steer.chip.*`), and the state always comes from
 * the service — `pending` seconds tick locally, but the client never decides
 * that a steer has timed out (the service pushes `turn.steer_dropped`).
 */

import { memo, useEffect, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import {
  breakLineLabel,
  evictedLineLabel,
  isPendingVisible,
  steerChipLabel,
  type BreakInfo,
} from '../lib/steer';
import type { BreakLine } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

export const SteerChipLine = memo(function SteerChipLine({ messageId }: { messageId: string }) {
  // Copy: resubscribe so a language flip re-renders the line.
  useLang();
  const message = useStore((state) => state.messageById[messageId]);
  const meta = useStore((state) => state.steerMeta?.[messageId]);
  const phase = useStore((state) => {
    const sid = message?.session;
    return sid ? state.turnPhase?.[sid] : undefined;
  });
  const retract = useStore((state) => state.retractSteer);
  const state = message?.data?.steer_state;
  const pending = isPendingVisible(state);

  // The pending seconds start when this chip mounts and tick every second;
  // there is no timeout judgement here (the service owns the 90 s rule).
  const acceptedAt = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pending]);

  if (!state) return null;
  const elapsedSeconds = pending ? Math.max(0, Math.floor((now - acceptedAt.current) / 1000)) : 0;
  const label = steerChipLabel(
    {
      state,
      step: message?.data?.step,
      confirmedStep: meta?.step,
      position: meta?.position,
      elapsedSeconds,
      phase,
    },
    t,
  );

  return (
    <div
      className="steer-chip"
      data-steer-message={messageId}
      data-steer-state={state}
      data-state={pending ? 'running' : undefined}
    >
      {pending && (
        <span className="run-dot" aria-hidden="true">
          ●
        </span>
      )}
      <span className="steer-chip-text">{label}</span>
      {(pending || state === 'queued') && (
        <span className="steer-chip-actions">
          <button
            type="button"
            className="steer-chip-action"
            data-steer-action="switch"
            onClick={() => retract(messageId, 'switch')}
          >
            {t('steer.action.switch')}
          </button>
          <button
            type="button"
            className="steer-chip-action"
            data-steer-action="withdraw"
            onClick={() => retract(messageId, 'withdraw')}
          >
            {t('steer.action.withdraw')}
          </button>
        </span>
      )}
    </div>
  );
});

/** One quiet line under the break message (200 kept work / 202 sends after). */
export const BreakMark = memo(function BreakMark({ info }: { info: BreakLine | BreakInfo }) {
  useLang();
  const normalised: BreakInfo = {
    queuedNext: info.queuedNext,
    position: info.position,
    keptPartial: info.keptPartial,
  };
  return (
    <div className="break-mark" data-break-queued={normalised.queuedNext ? '1' : '0'}>
      {breakLineLabel(normalised, t)}
    </div>
  );
});

/** §7.6: closes a turn whose window dropped some steers. */
export const EvictedMark = memo(function EvictedMark({ count }: { count: number }) {
  useLang();
  return (
    <div className="evicted-mark" data-steers-evicted={count}>
      {evictedLineLabel(count, t)}
    </div>
  );
});
