/**
 * Contract §34 — the current turn's remaining budget bar (web console).
 *
 * Sits in the floating composer band (like the §34 pause banner), never in the
 * transcript. Rules and copy live in `lib/turnBudget.ts`; this file only reads
 * the store and paints:
 *
 *   - token budget: `剩余 312k / 400k tokens` + a thin progress track;
 *   - time budget: `剩余 18 分钟 / 30 分钟` + a thin progress track, ticking once
 *     a second while the turn is live;
 *   - auto-continue: `自动继续：开 / 关` from `auto_continue_on_budget`;
 *   - an older daemon / stub / pure external adapter reports none of the §34
 *     fields → `budgetFromServer` returns `null` and nothing renders.
 *
 * It deliberately does not touch the T1382 chrome: no header TurnStatus copy,
 * no header stop button, no list dot; the Composer stop button and the
 * bottom-left running pill stay exactly as they were.
 */

import { useEffect, useMemo, useState } from 'react';

import { t } from '../lib/i18n';
import {
  autoContinueLabel,
  budgetFromServer,
  currentTurnUsageTokens,
  secondsLabel,
  tokensLabel,
  turnBudgetSnapshot,
  turnStartedAtMs,
} from '../lib/turnBudget';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const EMPTY_IDS: string[] = [];

export function TurnBudgetBar({ sessionId }: { sessionId: string }) {
  // Copy changes with the language toggle.
  useLang();
  const server = useStore((state) => state.server);
  const budget = useMemo(() => budgetFromServer(server), [server]);
  const messageIds = useStore((state) => state.messages[sessionId] ?? EMPTY_IDS);
  const messageById = useStore((state) => state.messageById);
  const turnKey = useStore((state) => state.turnKey?.[sessionId]);
  const checkpoints = useStore((state) => state.checkpoints?.[sessionId]);
  const status = useStore((state) => state.sessions[sessionId]?.status);
  const pendingTurn = useStore((state) => state.pendingTurn?.[sessionId] === true);
  const live = status === 'running' || pendingTurn;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!budget || !live) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [budget, live]);

  // Ordered message list for the open session (the store keeps ids + a map).
  const messages = useMemo(
    () =>
      messageIds
        .map((id) => messageById[id])
        .filter((message): message is NonNullable<typeof message> => Boolean(message)),
    [messageIds, messageById],
  );

  const snapshot = useMemo(() => {
    if (!budget) return null;
    const latest = checkpoints && checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
    return turnBudgetSnapshot({
      budget,
      usageTokens: currentTurnUsageTokens(messages, turnKey),
      checkpointTokens: latest?.tokensUsed ?? null,
      checkpointElapsedMs: latest?.elapsedMs ?? null,
      turnStartedMs: turnStartedAtMs(messages, turnKey),
      nowMs: now,
    });
  }, [budget, messages, turnKey, checkpoints, now]);

  if (!snapshot) return null;
  const autoText = autoContinueLabel(snapshot.autoContinue);

  return (
    <div className="turn-budget" role="status" aria-label={t('turn.budget.aria')} data-turn-budget="1">
      {snapshot.tokens && (
        <span className="turn-budget-item" data-budget="tokens" data-ratio={snapshot.tokens.ratio.toFixed(3)}>
          <span className="turn-budget-label">{tokensLabel(snapshot.tokens)}</span>
          <span className="turn-budget-track" aria-hidden="true">
            <span
              className="turn-budget-fill"
              style={{ width: `${Math.round(snapshot.tokens.ratio * 100)}%` }}
            />
          </span>
        </span>
      )}
      {snapshot.seconds && (
        <span className="turn-budget-item" data-budget="seconds" data-ratio={snapshot.seconds.ratio.toFixed(3)}>
          <span className="turn-budget-label">{secondsLabel(snapshot.seconds)}</span>
          <span className="turn-budget-track" aria-hidden="true">
            <span
              className="turn-budget-fill"
              style={{ width: `${Math.round(snapshot.seconds.ratio * 100)}%` }}
            />
          </span>
        </span>
      )}
      {snapshot.autoContinue !== null && (
        <span
          className="turn-budget-auto"
          data-auto-continue={snapshot.autoContinue ? '1' : '0'}
        >
          {autoText}
        </span>
      )}
    </div>
  );
}
