import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import {
  autoContinueLabel,
  budgetFromServer,
  currentTurnUsageTokens,
  secondsLabel,
  tokensLabel,
  turnBudgetSnapshot,
  turnStartedAtMs,
  type TurnBudgetSnapshot,
} from '../sessions/turn-budget';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * Contract §34 — remaining token / time budget of the current turn + the
 * auto-continue switch, as one quiet line above the composer (same slot as the
 * §34 `CheckpointBar`).
 *
 * Hidden when `/api/info` does not advertise the budget block (old service /
 * stub / pure external adapter) — `budgetFromServer` returns `null`. It never
 * touches the T1382 chrome: no header slogan, no list dots; the Composer stop
 * button and the bottom-left running pill stay untouched.
 */
export function TurnBudgetBar({ sessionId }: { sessionId: string }) {
  const {
    state,
    turnBudget,
    capabilities,
  } = useStore();
  const serverBudget = useMemo(
    () => turnBudget ?? budgetFromServer({ capabilities }),
    [turnBudget, capabilities],
  );
  const session = state.sessions[sessionId];
  const messages = state.messages[sessionId] ?? [];
  const turnKey = state.turnKey[sessionId];
  const checkpoints = state.checkpoints[sessionId] ?? [];
  const counter = state.turnUsage?.[sessionId];
  const running = session?.status === 'running' || state.pendingTurn?.[sessionId] === true;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!serverBudget || !running) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [serverBudget, running]);

  const snapshot: TurnBudgetSnapshot | null = useMemo(() => {
    if (!serverBudget) return null;
    const latest = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
    const counted = counter && (!turnKey || counter.turnKey === turnKey) ? counter.tokens : 0;
    const fromMessages = currentTurnUsageTokens(messages, turnKey);
    return turnBudgetSnapshot({
      budget: serverBudget,
      usageTokens: Math.max(counted, fromMessages),
      checkpointTokens: latest?.tokens_used ?? null,
      checkpointElapsedMs: latest?.elapsed_ms ?? null,
      turnStartedMs: turnStartedAtMs(messages, turnKey),
      nowMs: now,
    });
  }, [serverBudget, messages, turnKey, checkpoints, counter, now]);

  const styles = useThemedStyles(makeStyles);
  if (!snapshot) return null;
  const autoText = autoContinueLabel(snapshot.autoContinue);
  return (
    <View
      style={styles.bar}
      testID="turn-budget"
      accessibilityLabel={t('mobile.turnBudget.aria')}
    >
      <View style={styles.meters}>
        {snapshot.tokens ? (
          <View style={styles.item} testID="turn-budget-tokens">
            <Text style={styles.label} numberOfLines={1}>
              {tokensLabel(snapshot.tokens)}
            </Text>
            <View style={styles.track}>
              <View
                style={[styles.fill, { width: `${Math.round(snapshot.tokens.ratio * 100)}%` }]}
              />
            </View>
          </View>
        ) : null}
        {snapshot.seconds ? (
          <View style={styles.item} testID="turn-budget-seconds">
            <Text style={styles.label} numberOfLines={1}>
              {secondsLabel(snapshot.seconds)}
            </Text>
            <View style={styles.track}>
              <View
                style={[styles.fill, { width: `${Math.round(snapshot.seconds.ratio * 100)}%` }]}
              />
            </View>
          </View>
        ) : null}
      </View>
      {snapshot.autoContinue !== null ? (
        <Text
          style={[styles.auto, snapshot.autoContinue ? styles.autoOn : null]}
          numberOfLines={1}
          testID="turn-budget-auto"
        >
          {autoText}
        </Text>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    bar: {
      marginHorizontal: spacing.md,
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    meters: {
      flex: 1,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: spacing.sm,
    },
    item: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minWidth: 0,
    },
    label: {
      fontSize: 11,
      lineHeight: 15,
      color: colors.muted,
    },
    track: {
      width: 44,
      height: 4,
      borderRadius: radius.sm,
      backgroundColor: colors.line,
      overflow: 'hidden',
    },
    fill: {
      height: '100%',
      borderRadius: radius.sm,
      backgroundColor: colors.indigo,
    },
    auto: {
      fontSize: 11,
      lineHeight: 15,
      color: colors.muted,
    },
    autoOn: {
      color: colors.indigoText,
      fontWeight: '600',
    },
  });
