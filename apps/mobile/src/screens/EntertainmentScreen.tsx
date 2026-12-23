import AsyncStorage from '@react-native-async-storage/async-storage';
import { BUILT_IN_PACKS, builtInPack } from '@nini/game-runtime/packs';
import type { GamePack, GameState } from '@nini/game-runtime';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { classLabelKey, offlinePackList, packCards, type PackCard } from '../entertainment/catalog';
import { visualCards, visualGameUrl, type VisualGameCard } from '../entertainment/visual';
import { DetailBack } from '../components/DetailBack';
import {
  createLocalAgentPort,
  createNiniAgentPort,
  gamePromptPrefix,
  type AgentPort,
} from '../entertainment/agent';
import { createGameArchive, type PlayedEntry } from '../entertainment/archive';
import { formatTokens, planCost, PRICE_NOTE_KEY, usageTextKey } from '../entertainment/cost';
import {
  dailyAvailability,
  dailyEstimate,
  dailySeed,
  ensureDailyGame,
  localDateKey,
  type DailyRecord,
} from '../entertainment/daily';
import {
  buildReplayEntry,
  type ReplayEntry,
  type ReplaySummary,
} from '../entertainment/replay';
import { isResumable, loadSave, type GameSave } from '../entertainment/save';
import { createGameSession, type GameSession } from '../entertainment/session';
import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

import { GameCenterScreen } from './GameCenterScreen';
import { EntertainmentReplayScreen } from './EntertainmentReplayScreen';
import { EntertainmentRunScreen } from './EntertainmentRunScreen';
import { VisualGameScreen } from './VisualGameScreen';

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
  | { name: 'run'; pack: GamePack; session: GameSession; resumed: boolean }
  | { name: 'replay'; entry: ReplayEntry }
  | { name: 'visual'; card: VisualGameCard }
  | { name: 'classic' };

export function EntertainmentScreen({
  active = true,
  onDetailChange,
  onFullscreenChange,
}: {
  /** True while this pane is in front and connected (App's `tab + connected`). */
  active?: boolean;
  /** Reports `active && detail` so a hidden pane cannot leave a stale flag. */
  onDetailChange?: (detail: boolean) => void;
  /** T1352: reports `active && visual` so App can paint the notch black. */
  onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const lang = useLang();
  const store = useStore();
  const archive = useMemo(() => createGameArchive(AsyncStorage), []);
  const cards = useMemo(() => packCards(BUILT_IN_PACKS), []);
  const visual = useMemo(() => visualCards(), []);

  const [flow, setFlow] = useState<Flow>({ name: 'home' });
  // T1332/T1349: confirm / run / replay / visual are detail pages (no app
  // chrome). Report the flag to App; an inactive pane always reports `false`
  // and re-asserts when it comes back to the front.
  const detail = flow.name !== 'home';
  useEffect(() => {
    onDetailChange?.(active && detail);
  }, [active, detail, onDetailChange]);
  // T1352: the visual game flow is edge-to-edge black — App drops the
  // `insets.top` strip and paints the root black while we report true.
  const fullscreen = flow.name === 'visual';
  useEffect(() => {
    onFullscreenChange?.(active && fullscreen);
  }, [active, fullscreen, onFullscreenChange]);
  const [played, setPlayed] = useState<PlayedEntry[]>([]);
  const [saves, setSaves] = useState<Record<string, GameSave | null>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [replays, setReplays] = useState<ReplaySummary[]>([]);
  const today = useMemo(() => localDateKey(new Date()), []);
  const [daily, setDaily] = useState<{
    available: boolean;
    reasonKey: string | null;
    record: DailyRecord | null;
    busy: boolean;
  }>(() => ({
    ...dailyAvailability('local'),
    record: null,
    busy: false,
  }));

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
      setReplays(await archive.listReplays());
      const cachedDaily = await archive.readDaily(today);
      if (cachedDaily) {
        setDaily((prev) => ({ ...prev, available: true, reasonKey: null, record: cachedDaily }));
      }
    } catch {
      setPlayed([]);
      setSaves({});
    }
  }, [archive, today]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const closeConfirm = useCallback(() => setFlow({ name: 'home' }), []);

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

  const oldDaemon = useMemo(() => {
    const caps: unknown = store.capabilities;
    return Array.isArray(caps) && caps.length > 0 && !caps.includes('snapshot');
  }, [store.capabilities]);

  useEffect(() => {
    const availability = dailyAvailability(mode, { oldDaemon });
    setDaily((prev) => ({
      ...prev,
      available: prev.record ? true : availability.available,
      reasonKey: prev.record ? null : availability.reasonKey,
    }));
  }, [mode, oldDaemon]);

  const generateDaily = useCallback(async () => {
    if (mode === 'local') return;
    setDaily((prev) => ({ ...prev, busy: true }));
    const http = store.api;
    const port =
      mode === 'nini' && http
        ? createNiniAgentPort({
            request: (method, path, body) => http.transport.request(method, path, body),
            prefix: '你在为文字游戏应用设计今天的每日一局。',
            title: '每日一局',
            timeoutMs: 45_000,
          })
        : createLocalAgentPort();
    try {
      const availability = dailyAvailability(mode, { oldDaemon });
      const result = await ensureDailyGame({
        date: today,
        now: () => Date.now(),
        cache: {
          read: (date) => archive.readDaily(date),
          write: (record) => archive.writeDaily(record),
        },
        port,
        available: availability.available,
        unavailableReasonKey: availability.reasonKey,
      });
      if (!result.available || !result.record) {
        setDaily((prev) => ({
          ...prev,
          busy: false,
          available: false,
          reasonKey: result.reasonKey ?? 'entertainment.daily.unavailable.offline',
        }));
        return;
      }
      await archive.cachePack(result.record.pack).catch(() => undefined);
      setDaily((prev) => ({
        ...prev,
        busy: false,
        available: true,
        reasonKey: null,
        record: result.record,
      }));
    } catch {
      setDaily((prev) => ({ ...prev, busy: false }));
    } finally {
      await port.dispose().catch(() => undefined);
    }
  }, [archive, mode, oldDaemon, store.api, today]);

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
    (
      pack: GamePack,
      resumeState?: GameState,
      options: { seed?: number; resumeLog?: GameSave['replay']; resumeLabels?: string[] } = {},
    ) => {
      const port = buildPort(pack);
      const session = createGameSession({
        pack,
        port,
        seed: resumeState
          ? options.seed
          : (options.seed ?? Math.floor(Math.random() * 1_000_000_000)),
        resumeState,
        resumeLog: options.resumeLog ?? null,
        resumeLabels: options.resumeLabels,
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
      const snap = current?.session.snapshot ?? null;
      if (current) void current.session.dispose();
      const pack = current?.pack;
      void (async () => {
        if (pack && options.ended) {
          try {
            if (snap) {
              const entry = buildReplayEntry({
                pack,
                log: snap.replay,
                labels: snap.labels,
                outcome: options.outcome,
                calls: snap.calls,
                usage: snap.usage,
                endedAt: new Date().toISOString(),
              });
              if (entry) await archive.writeReplay(entry);
            }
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

  /**
   * T1332: swipe / Android back on the run page must do exactly what the
   * header's `entertainment-exit` does — `exit(false)` with the current
   * snapshot's ended / outcome. Same `exitRun` path (dispose + archive).
   */
  const exitCurrentRun = useCallback(() => {
    if (flow.name !== 'run') return;
    const snapshot = flow.session.snapshot;
    exitRun({ replay: false, ended: snapshot.ended, outcome: snapshot.outcome });
  }, [exitRun, flow]);

  /** Replay page back: home + refresh (same as its header onBack). */
  const leaveReplay = useCallback(() => {
    setFlow({ name: 'home' });
    void refresh();
  }, [refresh]);

  /**
   * T1349: a NGE visual card opens the in-app WebView player (`VisualGameScreen`)
   * when the card has a web-runnable platform. PICO/desktop-only cards say so
   * out loud — the old placeholder only wrote a notice at the top of the list,
   * which is off-screen when the user taps a card lower down.
   */
  const openVisual = useCallback((card: VisualGameCard) => {
    if (!visualGameUrl(card)) {
      Alert.alert(
        t('entertainment.visual.unsupportedTitle'),
        t('entertainment.visual.unsupportedBody'),
      );
      return;
    }
    setNotice(null);
    setFlow({ name: 'visual', card });
  }, []);

  /** Visual game back: home (same as its header onClose). */
  const leaveVisual = useCallback(() => setFlow({ name: 'home' }), []);

  /** 经典 100 back: home (GameCenterScreen owns its own back button). */
  const leaveClassic = useCallback(() => setFlow({ name: 'home' }), []);

  const startDaily = useCallback(() => {
    const record = daily.record;
    if (!record) return;
    setNotice(null);
    startRun(record.pack, undefined, { seed: record.seed ?? dailySeed(today) });
  }, [daily.record, startRun, today]);

  const openReplay = useCallback(
    async (id: string) => {
      const entry = await archive.readReplay(id);
      if (!entry) {
        setNotice(t('entertainment.replay.missing'));
        return;
      }
      setNotice(null);
      setFlow({ name: 'replay', entry });
    },
    [archive],
  );

  const replayFromRun = useCallback(
    (pack: GamePack) => {
      if (flow.name !== 'run') return;
      const snap = flow.session.snapshot;
      const entry = buildReplayEntry({
        pack,
        log: snap.replay,
        labels: snap.labels,
        outcome: snap.outcome,
        calls: snap.calls,
        usage: snap.usage,
        endedAt: new Date().toISOString(),
      });
      void flow.session.dispose();
      if (!entry) {
        setNotice(t('entertainment.replay.missing'));
        setFlow({ name: 'home' });
        return;
      }
      void archive.writeReplay(entry).catch(() => undefined);
      void archive
        .recordPlay({ packId: pack.id, title: pack.title, outcome: snap.outcome })
        .catch(() => undefined);
      setFlow({ name: 'replay', entry });
    },
    [archive, flow],
  );

  const resume = useCallback(
    async (save: GameSave) => {
      const pack = builtInPack(save.packId) ?? (await archive.readCachedPack(save.packId));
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
      startRun(pack, loaded.state, {
        seed: save.seed,
        resumeLog: save.replay ?? null,
        resumeLabels: save.labels ?? [],
      });
    },
    [archive, startRun],
  );

  if (flow.name === 'run') {
    return (
      <DetailBack enabled={active} onBack={exitCurrentRun}>
        <EntertainmentRunScreen
          pack={flow.pack}
          session={flow.session}
          resumed={flow.resumed}
          onExit={exitRun}
          onReplay={() => replayFromRun(flow.pack)}
        />
      </DetailBack>
    );
  }

  if (flow.name === 'replay') {
    return (
      <DetailBack enabled={active} onBack={leaveReplay}>
        <EntertainmentReplayScreen entry={flow.entry} onBack={leaveReplay} />
      </DetailBack>
    );
  }

  if (flow.name === 'confirm') {
    return (
      <DetailBack enabled={active} onBack={closeConfirm}>
        <ConfirmSheet
          pack={flow.pack}
          mode={mode}
          onCancel={closeConfirm}
          onStart={() => startRun(flow.pack)}
        />
      </DetailBack>
    );
  }

  if (flow.name === 'visual') {
    // T1352: no DetailBack here — iOS would wrap the game in SwipeBack and let
    // an edge swipe quit mid-game; VisualGameScreen swallows Android back and
    // only its floating bar's 退出 leaves the game.
    return <VisualGameScreen card={flow.card} onClose={leaveVisual} />;
  }

  if (flow.name === 'classic') {
    // C100-011: 经典 100 游戏中心（零 token / 离线）。No DetailBack — same reason
    // as visual: an iOS edge swipe would otherwise drop a running game; the game
    // centre's own back button (`gamecenter-close`) and ClassicGameScreen's
    // BackHandler own the exit.
    return <GameCenterScreen onClose={leaveClassic} />;
  }

  return (
    <ScrollView testID="entertainment-home" style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.title}>{t('entertainment.home.title')}</Text>
      <Text style={styles.subtitle}>{t('entertainment.home.subtitle')}</Text>

      <Text style={styles.section}>{t('entertainment.daily.title')}</Text>
      <Text style={styles.subtitle}>{t('entertainment.daily.subtitle')}</Text>
      {!daily.available ? (
        <Text testID="entertainment-daily-unavailable" style={styles.notice}>
          {t(daily.reasonKey ?? 'entertainment.daily.unavailable.offline')}
        </Text>
      ) : daily.record ? (
        <View testID="entertainment-daily-ready" style={styles.card}>
          <Text style={styles.cardTitle}>{daily.record.pack.title}</Text>
          <Text style={styles.cardLine}>
            {daily.record.source === 'builtin'
              ? t('entertainment.daily.source.builtin', {
                  reason: t(
                    `entertainment.daily.fallback.${daily.record.fallbackReason ?? 'agent_failed'}`,
                  ),
                })
              : t('entertainment.daily.source.agent')}
          </Text>
          <Text testID="entertainment-daily-usage" style={styles.cardMeta}>
            {t('entertainment.daily.usage', {
              usage: daily.record.usage
                ? t(usageTextKey(daily.record.usage), {
                    input: daily.record.usage.input,
                    output: daily.record.usage.output,
                    cached: daily.record.usage.cached,
                  })
                : t(usageTextKey(null)),
            })}
          </Text>
          <Pressable testID="entertainment-daily-start" style={styles.primary} onPress={startDaily}>
            <Text style={styles.primaryText}>{t('entertainment.daily.start')}</Text>
          </Pressable>
        </View>
      ) : (
        <View testID="entertainment-daily-generate-wrap">
          <Text testID="entertainment-daily-estimate" style={styles.cardMeta}>
            {t('entertainment.daily.estimate', {
              calls: dailyEstimate(today).calls,
              tokens: dailyEstimate(today).tokens,
            })}
          </Text>
          <Pressable
            testID="entertainment-daily-generate"
            style={styles.primary}
            disabled={daily.busy}
            onPress={() => void generateDaily()}
          >
            <Text style={styles.primaryText}>
              {daily.busy ? t('entertainment.daily.generating') : t('entertainment.daily.generate')}
            </Text>
          </Pressable>
        </View>
      )}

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

      <Text style={styles.section}>{t('classic.home.title')}</Text>
      <Pressable
        testID="entertainment-classic"
        style={styles.card}
        onPress={() => {
          setNotice(null);
          setFlow({ name: 'classic' });
        }}
        accessibilityRole="button"
        accessibilityLabel={t('classic.home.title')}
      >
        <Text style={styles.cardTitle}>{t('classic.home.title')}</Text>
        <Text style={styles.cardLine}>{t('classic.home.subtitle')}</Text>
      </Pressable>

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

      <Text style={styles.section}>{t('entertainment.home.visual')}</Text>
      {visual.map((card) => (
        <Pressable
          key={card.id}
          testID={`entertainment-visual-${card.packId}`}
          style={styles.card}
          onPress={() => openVisual(card)}
          accessibilityRole="button"
          accessibilityLabel={card.title}
        >
          <View style={styles.cardHead}>
            <Text style={styles.cardTitle}>{card.title}</Text>
            <View style={styles.chip}>
              <Text style={styles.chipText}>{card.gameFormat}</Text>
            </View>
          </View>
          <Text style={styles.cardLine}>{card.oneLiner}</Text>
          <Text style={styles.cardMeta}>{card.platforms.join(' · ')}</Text>
        </Pressable>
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

      <Text style={styles.section}>{t('entertainment.replay.title')}</Text>
      {replays.length === 0 ? (
        <Text testID="entertainment-replays-empty" style={styles.empty}>
          {t('entertainment.replay.empty')}
        </Text>
      ) : (
        <View testID="entertainment-replays">
          {replays.map((row) => (
            <Pressable
              key={row.id}
              testID={`entertainment-replay-${row.id}`}
              style={styles.playedRow}
              onPress={() => void openReplay(row.id)}
            >
              <Text style={styles.playedText}>
                {row.title} · {row.turns}
              </Text>
              {row.outcomeTitle ? <Text style={styles.playedOutcome}>{row.outcomeTitle}</Text> : null}
            </Pressable>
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
