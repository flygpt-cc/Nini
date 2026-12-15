import AsyncStorage from '@react-native-async-storage/async-storage';
import { BUILT_IN_PACKS, builtInPack } from '@nini/game-runtime/packs';
import type { GamePack, GameState } from '@nini/game-runtime';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { classLabelKey, offlinePackList, packCards, type PackCard } from '../entertainment/catalog';
import {
  createLocalAgentPort,
  createNiniAgentPort,
  gamePromptPrefix,
  type AgentPort,
} from '../entertainment/agent';
import { createGameArchive, type PlayedEntry } from '../entertainment/archive';
import { formatTokens, planCost, PRICE_NOTE_KEY } from '../entertainment/cost';
import { isResumable, loadSave, type GameSave } from '../entertainment/save';
import { createGameSession, type GameSession } from '../entertainment/session';
import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

import { EntertainmentRunScreen } from './EntertainmentRunScreen';

/**
 * 娱乐 (T771) — the home of the entertainment tab.
 *
 * Three sections, all from local data:
 *   1. 「继续上一局」 — the newest unfinished save;
 *   2. the eight built-in packs as cards (name / class / one-liner / calls);
 *   3. 「我玩过的」 — the local play history.
 *
 * The home itself sends **no request**: the only network path is a run, and a
 * run starts only after the cost sheet is confirmed (see `GameSession.confirm`).
 * Demo mode and "no connection" both build a local port, so the cards still
 * work with a scripted transport or no daemon at all.
 */
type Flow =
  | { name: 'home' }
  | { name: 'confirm'; pack: GamePack }
  | { name: 'run'; pack: GamePack; session: GameSession; resumed: boolean };

export function EntertainmentScreen() {
  const styles = useThemedStyles(makeStyles);
  const lang = useLang();
  const store = useStore();
  const archive = useMemo(() => createGameArchive(AsyncStorage), []);
  const cards = useMemo(() => packCards(BUILT_IN_PACKS), []);

  const [flow, setFlow] = useState<Flow>({ name: 'home' });
  const [played, setPlayed] = useState<PlayedEntry[]>([]);
  const [saves, setSaves] = useState<Record<string, GameSave | null>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    // Storage is best effort here: a broken archive must not take the tab down.
    try {
      const index = await archive.readIndex();
      setPlayed(index);
      const entries = await Promise.all(
        index.map(async (row) => {
          const save = await archive.readSave(row.packId);
          // A finished run's save is spent: drop it so 「继续上一局」 never offers
          // a game that is already over (this also cleans up after a kill on the
          // outcome screen).
          if (save && save.ended) {
            await archive.clearSave(row.packId);
            return [row.packId, null] as const;
          }
          return [row.packId, save] as const;
        }),
      );
      setSaves(Object.fromEntries(entries));
    } catch {
      setPlayed([]);
      setSaves({});
    }
  }, [archive]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Newest save that is not finished — 「继续上一局」. */
  const resumable = useMemo(() => {
    const candidates = Object.values(saves).filter(
      (save): save is GameSave => save !== null && isResumable(save),
    );
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1))[0];
  }, [saves]);

  const mode = useMemo<'nini' | 'local'>(() => {
    if (store.config?.mode === 'demo') return 'local';
    if (store.phase !== 'online' || !store.api) return 'local';
    return 'nini';
  }, [store.config?.mode, store.phase, store.api]);

  const buildPort = useCallback(
    (pack: GamePack): AgentPort => {
      if (mode === 'local') return createLocalAgentPort();
      const http = store.api;
      if (!http) return createLocalAgentPort();
      return createNiniAgentPort({
        request: (method, path, body) => http.transport.request(method, path, body),
        prefix: gamePromptPrefix(pack),
        title: pack.title,
        timeoutMs: (pack.model_policy?.timeout_s ?? 45) * 1000,
      });
    },
    [mode, store.api],
  );

  const startRun = useCallback(
    (pack: GamePack, resumeState?: GameState) => {
      const port = buildPort(pack);
      const session = createGameSession({
        pack,
        port,
        seed: resumeState ? undefined : Math.floor(Math.random() * 1_000_000_000),
        resumeState,
        onSave: (save) => {
          void archive.writeSave(save).catch(() => undefined);
          setSaves((prev) => ({ ...prev, [save.packId]: save }));
        },
      });
      setFlow({ name: 'run', pack, session, resumed: Boolean(resumeState) });
    },
    [archive, buildPort],
  );

  const exitRun = useCallback(
    (options: { replay: boolean; ended: boolean; outcome: string | null }) => {
      const current = flow.name === 'run' ? flow : null;
      if (current) void current.session.dispose();
      const pack = current?.pack;
      void (async () => {
        if (pack && options.ended) {
          try {
            await archive.recordPlay({ packId: pack.id, title: pack.title, outcome: options.outcome });
            await archive.clearSave(pack.id);
          } catch {
            // The run is over either way; a missing history row is not a failure.
          }
          setSaves((prev) => ({ ...prev, [pack.id]: null }));
        }
        await refresh();
      })();
      if (pack && options.replay) setFlow({ name: 'confirm', pack });
      else setFlow({ name: 'home' });
    },
    [archive, flow, refresh],
  );

  const resume = useCallback(
    (save: GameSave) => {
      const pack = builtInPack(save.packId);
      if (!pack) {
        setNotice(t('entertainment.save.different'));
        return;
      }
      const loaded = loadSave(save, pack);
      if (!loaded.ok) {
        setNotice(t(loaded.messageKey));
        void archive.clearSave(save.packId).catch(() => undefined);
        setSaves((prev) => ({ ...prev, [save.packId]: null }));
        return;
      }
      setNotice(null);
      startRun(pack, loaded.state);
    },
    [archive, startRun],
  );

  if (flow.name === 'run') {
    return (
      <EntertainmentRunScreen
        pack={flow.pack}
        session={flow.session}
        resumed={flow.resumed}
        onExit={exitRun}
      />
    );
  }

  if (flow.name === 'confirm') {
    return (
      <ConfirmSheet
        pack={flow.pack}
        mode={mode}
        onCancel={() => setFlow({ name: 'home' })}
        onStart={() => startRun(flow.pack)}
      />
    );
  }

  return (
    <ScrollView testID="entertainment-home" style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.title}>{t('entertainment.home.title')}</Text>
      <Text style={styles.subtitle}>{t('entertainment.home.subtitle')}</Text>

      {resumable ? (
        <Pressable
          testID="entertainment-continue"
          style={styles.continue}
          onPress={() => resume(resumable)}
          accessibilityRole="button"
        >
          <Text style={styles.continueLabel}>{t('entertainment.home.continue')}</Text>
          <Text style={styles.continueMeta}>
            {t('entertainment.home.continueHint', {
              title: resumable.title,
              turn: turnOf(resumable),
            })}
          </Text>
        </Pressable>
      ) : null}

      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <Text style={styles.section}>{t('entertainment.home.packs')}</Text>
      {cards.map((card) => (
        <PackRow
          key={card.id}
          card={card}
          styles={styles}
          onPress={() => {
            const pack = builtInPack(card.id);
            if (!pack) return;
            setNotice(null);
            setFlow({ name: 'confirm', pack });
          }}
        />
      ))}

      <Text style={styles.section}>{t('entertainment.home.played')}</Text>
      {played.length === 0 ? (
        <Text testID="entertainment-played-empty" style={styles.empty}>
          {t('entertainment.home.playedEmpty')}
        </Text>
      ) : (
        <View testID="entertainment-played">
          {played.map((row) => (
            <View key={row.packId} style={styles.playedRow}>
              <Text style={styles.playedText}>
                {t('entertainment.home.playedRow', { title: row.title, plays: row.plays })}
              </Text>
              {outcomeTitle(row) ? <Text style={styles.playedOutcome}>{outcomeTitle(row)}</Text> : null}
            </View>
          ))}
        </View>
      )}

      <Text style={styles.footnote}>
        {t('entertainment.home.offlineNote', { packs: offlinePackList(cards, lang) })}
      </Text>
    </ScrollView>
  );
}

/** The pack's own outcome title, never the raw id (`clear`, `perfect` …). */
function outcomeTitle(row: PlayedEntry): string | null {
  if (!row.lastOutcome) return null;
  return builtInPack(row.packId)?.outcomes?.[row.lastOutcome]?.title ?? null;
}

function turnOf(save: GameSave): string {
  try {
    const parsed = JSON.parse(save.state) as { turn?: unknown };
    return typeof parsed.turn === 'number' ? String(parsed.turn) : '0';
  } catch {
    return '0';
  }
}

type Styles = ReturnType<typeof makeStyles>;

function PackRow({
  card,
  styles,
  onPress,
}: {
  card: PackCard;
  styles: Styles;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={`entertainment-card-${card.id}`}
      style={styles.card}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${card.title} · ${t(classLabelKey(card.klass))}`}
    >
      <View style={styles.cardHead}>
        <Text style={styles.cardTitle}>{card.title}</Text>
        <View style={styles.chip}>
          <Text style={styles.chipText}>{t(classLabelKey(card.klass))}</Text>
        </View>
      </View>
      <Text style={styles.cardLine}>{card.oneLiner}</Text>
      <Text style={styles.cardMeta}>
        {card.calls === 0 ? t('entertainment.card.noCalls') : t('entertainment.card.calls', { calls: card.calls })}
        {' · '}
        {t('entertainment.card.minutes', { minutes: card.minutes })}
      </Text>
    </Pressable>
  );
}

/**
 * The cost gate (§7.1). Nothing is requested before 「开始」 is pressed; the
 * sheet shows calls × chars and the derived tokens, and says out loud that no
 * unit price is configured — so no amount of money appears anywhere.
 */
function ConfirmSheet({
  pack,
  mode,
  onCancel,
  onStart,
}: {
  pack: GamePack;
  mode: 'nini' | 'local';
  onCancel: () => void;
  onStart: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const plan = planCost(pack);
  return (
    <View testID="entertainment-confirm" style={styles.root}>
      <View style={styles.sheet}>
        <Text style={styles.sheetTitle}>{t('entertainment.confirm.title', { title: pack.title })}</Text>
        <Text style={styles.sheetLine}>
          {t('entertainment.confirm.calls', { calls: plan.calls, chars: plan.charsPerCall })}
        </Text>
        <Text style={styles.sheetLine}>
          {t('entertainment.confirm.tokens', {
            input: formatTokens(plan.inTokens),
            output: formatTokens(plan.outTokens),
          })}
        </Text>
        <Text style={styles.sheetLine}>{t('entertainment.confirm.cap', { cap: plan.callsCap })}</Text>
        <Text style={styles.sheetNote}>
          {plan.needsModel ? t(PRICE_NOTE_KEY) : t('entertainment.confirm.offline')}
        </Text>
        {mode === 'local' && plan.needsModel ? (
          <Text style={styles.sheetNote}>{t('entertainment.run.local')}</Text>
        ) : null}
        <View style={styles.sheetActions}>
          <Pressable testID="entertainment-cancel" style={styles.secondary} onPress={onCancel}>
            <Text style={styles.secondaryText}>{t('entertainment.confirm.cancel')}</Text>
          </Pressable>
          <Pressable testID="entertainment-start" style={styles.primary} onPress={onStart}>
            <Text style={styles.primaryText}>{t('entertainment.confirm.start')}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    content: { paddingHorizontal: spacing.lg, paddingVertical: spacing.lg, gap: spacing.sm },
    title: { fontSize: 22, fontWeight: '700', color: colors.text },
    subtitle: { fontSize: 12, lineHeight: 18, color: colors.faint, marginBottom: spacing.md },
    section: {
      marginTop: spacing.lg,
      fontSize: 11,
      letterSpacing: 0.6,
      textTransform: 'uppercase',
      color: colors.faint,
    },
    continue: {
      borderWidth: 1,
      borderColor: colors.lineStrong,
      borderRadius: radius.md,
      padding: spacing.md,
      backgroundColor: colors.surface,
      gap: 2,
    },
    continueLabel: { fontSize: 13, fontWeight: '600', color: colors.indigoText },
    continueMeta: { fontSize: 12, color: colors.muted },
    notice: { fontSize: 12, color: colors.warn, marginTop: spacing.sm },
    card: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      padding: spacing.md,
      backgroundColor: colors.surface,
      gap: 4,
    },
    cardHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    cardTitle: { fontSize: 16, fontWeight: '600', color: colors.text, flexShrink: 1 },
    chip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
      borderRadius: radius.pill,
      backgroundColor: colors.selected,
    },
    chipText: { fontSize: 10, color: colors.muted },
    cardLine: { fontSize: 12, lineHeight: 18, color: colors.muted },
    cardMeta: { fontSize: 11, color: colors.faint },
    empty: { fontSize: 12, color: colors.faint },
    playedRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 },
    playedText: { fontSize: 12, color: colors.text },
    playedOutcome: { fontSize: 11, color: colors.faint },
    footnote: { marginTop: spacing.lg, fontSize: 11, lineHeight: 17, color: colors.faint },
    sheet: {
      marginTop: spacing.xl,
      borderWidth: 1,
      borderColor: colors.line,
      borderRadius: radius.lg,
      padding: spacing.lg,
      backgroundColor: colors.surface,
      gap: spacing.sm,
    },
    sheetTitle: { fontSize: 17, fontWeight: '600', color: colors.text },
    sheetLine: { fontSize: 12, lineHeight: 18, color: colors.muted },
    sheetNote: { fontSize: 11, lineHeight: 17, color: colors.faint },
    sheetActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm, marginTop: spacing.md },
    primary: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    primaryText: { fontSize: 13, fontWeight: '600', color: colors.onPrimary },
    secondary: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    secondaryText: { fontSize: 13, color: colors.muted },
  });
