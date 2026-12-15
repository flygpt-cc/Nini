import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import type { ScrollViewInstance } from 'react-native';
import type { GamePack, GameValue } from '@nini/game-runtime';

import { usageTextKey, type Usage } from '../entertainment/cost';
import { buildShareCard } from '../entertainment/share';
import type { GameSession } from '../entertainment/session';
import { t } from '../i18n';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

/**
 * 对局页 (T771) — renders the engine's output, nothing else.
 *
 * Every visible thing comes from `GameSession.snapshot`, which is the projection
 * of one `step()` result: narration lines, the projected options, the public
 * state, the outcome. This file has **no** `step` / `startRun` import and no
 * `/api` path: if a rule is wrong, the fix belongs in the pack or the engine.
 *
 * The page also owns the two honest surfaces of the feature:
 *   - the timer, which only exists when the scene declares `timeout.seconds`;
 *   - the cost bar, which shows real usage or 「未获取到用量」 — never a guess.
 */
export function EntertainmentRunScreen({
  pack,
  session,
  resumed,
  onExit,
  onReplay,
}: {
  pack: GamePack;
  session: GameSession;
  resumed: boolean;
  onExit(options: { replay: boolean; ended: boolean; outcome: string | null }): void;
  onReplay?: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const snapshot = useSyncExternalStore(session.subscribe, () => session.snapshot);
  const [draft, setDraft] = useState('');
  const total = session.timerSeconds();
  const turnKey = `${snapshot.view?.scene ?? ''}:${snapshot.view?.turn ?? 0}`;
  const [left, setLeft] = useState<number | null>(total);
  const fired = useRef('');
  const transcript = useRef<ScrollViewInstance | null>(null);

  // The cost confirmation happened on the previous screen; this is the start.
  useEffect(() => {
    void session.confirm();
  }, [session]);

  useEffect(() => {
    setLeft(session.timerSeconds());
  }, [session, turnKey]);

  useEffect(() => {
    if (left === null || snapshot.ended) return;
    if (snapshot.awaiting) return;
    if (left <= 0) {
      if (fired.current === turnKey) return;
      fired.current = turnKey;
      void session.timeOut();
      return;
    }
    const handle = setTimeout(() => setLeft((value) => (value === null ? null : value - 1)), 1000);
    return () => clearTimeout(handle);
  }, [left, snapshot.ended, snapshot.awaiting, session, turnKey]);

  const choices = snapshot.view?.choices ?? [];
  const pending = snapshot.pending;
  const outcome = snapshot.outcome ? pack.outcomes?.[snapshot.outcome] : undefined;
  const usage: Usage | null = snapshot.usage;

  const send = useCallback(() => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    void session.submit(text);
  }, [draft, session]);

  const exit = (replay: boolean): void => {
    onExit({ replay, ended: snapshot.ended, outcome: snapshot.outcome });
  };

  const shareOutcome = async (): Promise<void> => {
    const card = buildShareCard({
      title: pack.title,
      turns: snapshot.view?.turn ?? 0,
      outcomeTitle: snapshot.outcome
        ? (pack.outcomes?.[snapshot.outcome]?.title ?? snapshot.outcome)
        : null,
      calls: snapshot.calls,
      usage: snapshot.usage,
    });
    try {
      await Share.share({ message: card.text, title: pack.title });
    } catch {
      // Sharing is best effort; the outcome card stays visible.
    }
  };

  return (
    <View testID="entertainment-run" style={styles.root}>
      <View style={styles.header}>
        <Pressable testID="entertainment-exit" onPress={() => exit(false)} accessibilityRole="button">
          <Text style={styles.headerAction}>{t('entertainment.run.exit')}</Text>
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {pack.title}
        </Text>
        <Text style={styles.headerMeta}>{t('entertainment.run.turn', { turn: snapshot.view?.turn ?? 0 })}</Text>
      </View>

      {snapshot.degraded ? (
        <Text testID="entertainment-degraded" style={styles.banner}>
          {t('entertainment.run.local')}
        </Text>
      ) : null}
      {resumed ? <Text style={styles.bannerMuted}>{t('entertainment.run.paused')}</Text> : null}
      {snapshot.capReached ? <Text style={styles.bannerMuted}>{t('entertainment.run.capReached')}</Text> : null}

      <ScrollView
        ref={transcript}
        testID="entertainment-transcript"
        style={styles.transcript}
        contentContainerStyle={styles.transcriptContent}
        onContentSizeChange={() => transcript.current?.scrollToEnd({ animated: true })}
      >
        {snapshot.lines.map((line) => (
          <Text
            key={line.id}
            style={
              line.kind === 'user'
                ? styles.lineUser
                : line.kind === 'narration'
                  ? styles.lineNarration
                  : styles.lineSystem
            }
          >
            {line.text}
          </Text>
        ))}
        {snapshot.lines.length === 0 ? <Text style={styles.lineSystem}>…</Text> : null}
        {snapshot.awaiting ? <Text style={styles.thinking}>{t('entertainment.run.thinking')}</Text> : null}
      </ScrollView>

      <View testID="entertainment-state" style={styles.state}>
        {publicVars(pack, snapshot.view?.vars ?? {}).map(([name, value]) => (
          <Text key={name} style={styles.stateRow}>
            {name} · {renderValue(value)}
          </Text>
        ))}
        <Text style={styles.stateRow}>
          {t('entertainment.run.calls', { calls: snapshot.calls })}
        </Text>
      </View>

      <View testID="entertainment-timer" style={styles.timer}>
        <Text style={styles.timerText}>
          {left === null ? t('entertainment.run.noTimer') : t('entertainment.run.timer', { seconds: Math.max(0, left) })}
        </Text>
      </View>

      {choices.length > 0 && !snapshot.ended ? (
        <View testID="entertainment-options" style={styles.options}>
          {choices.map((choice) => (
            <Pressable
              key={choice.id}
              testID={`entertainment-option-${choice.id}`}
              style={styles.option}
              onPress={() => void session.choose(choice.id)}
              disabled={snapshot.awaiting || snapshot.ended}
              accessibilityRole="button"
            >
              <Text style={styles.optionText}>{choice.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {pending?.kind === 'text' && !snapshot.ended ? (
        <View testID="entertainment-input" style={styles.inputRow}>
          <TextInput
            style={styles.input}
            value={draft}
            onChangeText={setDraft}
            placeholder={pending.placeholder ?? t('entertainment.run.input')}
            placeholderTextColor={colors.faint}
            maxLength={pending.max_chars}
            onSubmitEditing={send}
            editable={!snapshot.awaiting}
            returnKeyType="send"
            accessibilityLabel={pending.label ?? t('entertainment.run.input')}
          />
          <Pressable
            testID="entertainment-send"
            style={styles.send}
            onPress={send}
            disabled={snapshot.awaiting || draft.trim() === ''}
            accessibilityRole="button"
          >
            <Text style={styles.sendText}>{t('entertainment.run.send')}</Text>
          </Pressable>
        </View>
      ) : null}

      <View testID="entertainment-cost-bar" style={styles.cost}>
        <Text style={styles.costText}>{t('entertainment.run.calls', { calls: snapshot.calls })}</Text>
        <Text style={styles.costText}>
          {usage
            ? t(usageTextKey(usage), {
                input: usage.input,
                output: usage.output,
                cached: usage.cached,
              })
            : t(usageTextKey(null))}
        </Text>
      </View>

      {snapshot.ended ? (
        <View testID="entertainment-outcome" style={styles.outcome}>
          <Text style={styles.outcomeTitle}>{outcome?.title ?? t('entertainment.run.outcome')}</Text>
          {outcome?.text ? <Text style={styles.outcomeText}>{outcome.text}</Text> : null}
          <Text style={styles.costText}>
            {usage
              ? t(usageTextKey(usage), {
                  input: usage.input,
                  output: usage.output,
                  cached: usage.cached,
                })
              : t(usageTextKey(null))}
          </Text>
          <View style={styles.sheetActions}>
            <Pressable
              testID="entertainment-share"
              style={styles.secondary}
              onPress={() => void shareOutcome()}
              accessibilityRole="button"
            >
              <Text style={styles.secondaryText}>{t('entertainment.share.send')}</Text>
            </Pressable>
            {onReplay ? (
              <Pressable
                testID="entertainment-replay-open"
                style={styles.secondary}
                onPress={onReplay}
                accessibilityRole="button"
              >
                <Text style={styles.secondaryText}>{t('entertainment.replay.open')}</Text>
              </Pressable>
            ) : null}
            <Pressable testID="entertainment-back" style={styles.secondary} onPress={() => exit(false)}>
              <Text style={styles.secondaryText}>{t('entertainment.run.back')}</Text>
            </Pressable>
            <Pressable testID="entertainment-again" style={styles.primary} onPress={() => exit(true)}>
              <Text style={styles.primaryText}>{t('entertainment.run.again')}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/**
 * The state panel: public *counters* only (§4.4 `StatePanel` = 分数 / 轮次 /
 * 剩余次数). Strings and lists are narration-side data — `verdict`, `reply`,
 * `answer` — and would read as debug output, so they stay out.
 */
function publicVars(pack: GamePack, vars: Record<string, GameValue>): [string, GameValue][] {
  return Object.keys(vars)
    .filter((name) => pack.vars[name]?.scope === 'public')
    .filter((name) => {
      const value = vars[name];
      return typeof value === 'number' || typeof value === 'boolean';
    })
    .slice(0, 5)
    .map((name) => [name, vars[name]] as [string, GameValue]);
}

function renderValue(value: GameValue): string {
  if (Array.isArray(value)) return value.join(' / ');
  if (typeof value === 'boolean') return value ? '✓' : '—';
  return String(value);
}

const makeStyles = (palette: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: palette.bg },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: palette.line,
    },
    headerAction: { fontSize: 13, color: palette.indigoText },
    headerTitle: { flex: 1, fontSize: 15, fontWeight: '600', color: palette.text },
    headerMeta: { fontSize: 11, color: palette.faint },
    banner: {
      marginHorizontal: spacing.lg,
      marginTop: spacing.sm,
      fontSize: 11,
      color: palette.warn,
      lineHeight: 17,
    },
    bannerMuted: {
      marginHorizontal: spacing.lg,
      marginTop: spacing.sm,
      fontSize: 11,
      color: palette.faint,
      lineHeight: 17,
    },
    transcript: { flex: 1, marginTop: spacing.sm },
    transcriptContent: { paddingHorizontal: spacing.lg, gap: spacing.sm, paddingBottom: spacing.md },
    lineNarration: { fontSize: 14, lineHeight: 22, color: palette.text },
    lineUser: { fontSize: 13, lineHeight: 20, color: palette.indigoText, textAlign: 'right' },
    lineSystem: { fontSize: 12, lineHeight: 19, color: palette.faint },
    thinking: { fontSize: 12, color: palette.faint, fontStyle: 'italic' },
    state: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: palette.line,
    },
    stateRow: { fontSize: 11, color: palette.muted },
    timer: { paddingHorizontal: spacing.lg },
    timerText: { fontSize: 11, color: palette.faint },
    options: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm, gap: spacing.sm },
    option: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.lineStrong,
      borderRadius: radius.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      backgroundColor: palette.surface,
    },
    optionText: { fontSize: 13, color: palette.text },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
    },
    input: {
      flex: 1,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.line,
      borderRadius: radius.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      fontSize: 13,
      color: palette.text,
      backgroundColor: palette.surface,
    },
    send: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: palette.primary,
    },
    sendText: { fontSize: 13, fontWeight: '600', color: palette.onPrimary },
    cost: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: palette.line,
      marginTop: spacing.sm,
    },
    costText: { fontSize: 11, color: palette.faint },
    outcome: {
      margin: spacing.lg,
      marginTop: spacing.sm,
      borderWidth: 1,
      borderColor: palette.lineStrong,
      borderRadius: radius.lg,
      padding: spacing.md,
      gap: spacing.xs,
      backgroundColor: palette.surface,
    },
    outcomeTitle: { fontSize: 16, fontWeight: '600', color: palette.text },
    outcomeText: { fontSize: 12, lineHeight: 19, color: palette.muted },
    sheetActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm, marginTop: spacing.sm },
    primary: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: palette.primary,
    },
    primaryText: { fontSize: 13, fontWeight: '600', color: palette.onPrimary },
    secondary: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.line,
    },
    secondaryText: { fontSize: 13, color: palette.muted },
  });
