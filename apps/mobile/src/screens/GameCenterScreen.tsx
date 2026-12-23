/**
 * C100-011 — 经典 100 游戏中心（RN）：首页 / 目录卡 → 点开 `ClassicGameScreen`。
 *
 * 数据与 Web 壳同源：目录来自 `@nini/classic-games` 的 `CATALOG`，进度环 / 今日
 * 挑战 / 继续上一局 / 卡片状态 / 族分组 / 搜索都是同一套读模型（`classic.ts` 再导出），
 * 所以两端的 x/100、今日 3 款、存档状态是同一组数字。
 *
 * 壳仍是 `nini.classic.*` 的唯一写者：本屏从 AsyncStorage 水合一次
 * （`hydrateClassicStore(AsyncStorage)`），之后读是同步的，写由
 * `ClassicGameScreen` 收到页面消息后经 `StoragePort` 落库（写穿到 AsyncStorage）。
 *
 * `store` / `today` 可注入（测试直接传内存 store），不传时自己从 AsyncStorage 水合。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CatalogEntry, Progress, SaveEnvelope, StoragePort } from '@nini/classic-games';

import {
  CATALOG,
  dailyChallenge,
  familySections,
  filterCatalog,
  gameCardStatus,
  hydrateClassicStore,
  localDateKey,
  progressRing,
  readProgress,
  resumeTarget,
  saveFor,
} from '../entertainment/classic';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';
import { ClassicGameScreen } from './ClassicGameScreen';

export interface GameCenterScreenProps {
  /** The hydrated store, or null to hydrate AsyncStorage inside the screen. */
  store?: StoragePort | null;
  /** Local `YYYY-MM-DD` (defaults to the device's local date). */
  today?: string;
  /** Leave the game centre (the shell's own back chrome owns this). */
  onClose?(): void;
}

interface Playing {
  entry: CatalogEntry;
  resume: SaveEnvelope | null;
}

const FAMILY_KEYS: Record<string, string> = {
  board: 'classic.family.board',
  cards: 'classic.family.cards',
  puzzle: 'classic.family.puzzle',
  arcade: 'classic.family.arcade',
  word: 'classic.family.word',
  casual: 'classic.family.casual',
};

export function GameCenterScreen({ store = null, today, onClose }: GameCenterScreenProps) {
  const insets = useSafeAreaInsets();
  const styles = useThemedStyles(makeStyles);
  const [hydrated, setHydrated] = useState<StoragePort | null>(store);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [saves, setSaves] = useState<Record<string, SaveEnvelope | null>>({});
  const [query, setQuery] = useState('');
  const [playing, setPlaying] = useState<Playing | null>(null);

  const day = useMemo(() => today ?? localDateKey(), [today]);

  useEffect(() => {
    if (store) {
      setHydrated(store);
      return undefined;
    }
    let alive = true;
    void hydrateClassicStore(AsyncStorage).then(
      (next) => {
        if (alive) setHydrated(next);
      },
      () => {
        if (alive) setHydrated(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [store]);

  const refresh = useCallback(() => {
    if (!hydrated) return;
    setProgress(readProgress(hydrated, day));
    const next: Record<string, SaveEnvelope | null> = {};
    for (const entry of CATALOG) next[entry.id] = saveFor(hydrated, entry);
    setSaves(next);
  }, [day, hydrated]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const openGame = useCallback((entry: CatalogEntry) => {
    setPlaying({ entry, resume: saves[entry.id] ?? null });
  }, [saves]);

  const closeGame = useCallback(() => {
    setPlaying(null);
    refresh();
  }, [refresh]);

  const progress0: Progress | null = progress;

  // Top-left back (to the entertainment home): the game centre owns the exit,
  // same as `ClassicGameScreen` — no DetailBack/SwipeBack around it, so an
  // edge swipe cannot drop a running game.
  const back = onClose ? (
    <Pressable
      testID="gamecenter-close"
      style={({ pressed }) => [styles.backLink, pressed ? styles.pressed : null]}
      onPress={onClose}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={t('classic.detail.back')}
    >
      <Text style={styles.secondaryText}>{t('classic.detail.back')}</Text>
    </Pressable>
  ) : null;

  if (playing) {
    return (
      <ClassicGameScreen
        entry={playing.entry}
        resume={playing.resume}
        today={day}
        store={hydrated}
        onClose={closeGame}
        onProgress={() => refresh()}
      />
    );
  }

  if (!hydrated || !progress0) {
    return (
      <View
        testID="gamecenter-screen"
        style={[styles.root, { paddingTop: insets.top + spacing.md, paddingHorizontal: spacing.md }]}
      >
        {back}
        <View style={styles.centered}>
          <Text style={styles.muted}>{t('classic.player.loading')}</Text>
        </View>
      </View>
    );
  }

  const ring = progressRing(progress0, CATALOG);
  const daily = dailyChallenge(day, progress0, CATALOG);
  const resume = resumeTarget(hydrated, CATALOG);
  const sections = familySections(CATALOG);
  const shown = filterCatalog(CATALOG, query);
  const played = CATALOG.filter((entry) => (progress0.games[entry.id]?.plays ?? 0) > 0);

  const card = (entry: CatalogEntry) => {
    const status = gameCardStatus(progress0, entry.id, saves[entry.id] ?? null);
    const badge =
      status.state === 'saved'
        ? t('classic.card.saved')
        : status.state === 'cleared'
          ? t('classic.card.cleared')
          : status.state === 'played'
            ? t('classic.card.plays', { plays: status.plays })
            : t('classic.card.new');
    return (
      <Pressable
        key={entry.id}
        testID={`classic-card-${entry.id}`}
        style={({ pressed }) => [styles.card, pressed ? styles.pressed : null]}
        onPress={() => openGame(entry)}
        accessibilityRole="button"
        accessibilityLabel={entry.titleZh}
      >
        <Text style={styles.cardTitle} numberOfLines={1}>
          {entry.titleZh}
        </Text>
        <Text style={styles.cardMeta} numberOfLines={1}>
          {badge}
        </Text>
      </Pressable>
    );
  };

  return (
    <ScrollView
      testID="gamecenter-screen"
      style={styles.root}
      contentContainerStyle={[styles.content, { paddingTop: insets.top + spacing.md }]}
    >
      <View style={styles.header}>
        {back}
        <Text style={styles.title}>{t('classic.home.title')}</Text>
        <Text style={styles.subtitle}>{t('classic.home.subtitle')}</Text>
        <Text testID="classic-ring" style={styles.ring}>
          {t('classic.ring.label', { cleared: ring.cleared, total: ring.total })}
        </Text>
        <Text style={styles.muted}>
          {t('classic.ring.played', { played: ring.played, live: ring.live })}
        </Text>
      </View>

      <View style={styles.block}>
        <Text style={styles.sectionTitle}>{t('classic.daily.title')}</Text>
        <Text style={styles.muted} testID="classic-daily">
          {t('classic.daily.progress', { done: daily.done, total: daily.entries.length })}
        </Text>
        <View style={styles.row}>{daily.entries.map(card)}</View>
      </View>

      <View style={styles.block}>
        <Text style={styles.sectionTitle}>{t('classic.resume.title')}</Text>
        {resume ? (
          <Pressable
            testID="classic-resume-button"
            style={({ pressed }) => [styles.primary, pressed ? styles.pressed : null]}
            onPress={() => setPlaying({ entry: resume.entry, resume: resume.save })}
            accessibilityRole="button"
            accessibilityLabel={t('classic.resume.button', { title: resume.entry.titleZh })}
          >
            <Text style={styles.primaryText}>
              {t('classic.resume.button', { title: resume.entry.titleZh })}
            </Text>
          </Pressable>
        ) : (
          <Text style={styles.muted} testID="classic-resume-empty">
            {t('classic.resume.empty')}
          </Text>
        )}
      </View>

      <TextInput
        testID="classic-search"
        style={styles.search}
        placeholder={t('classic.search.placeholder')}
        placeholderTextColor={palettePlaceholder}
        value={query}
        onChangeText={setQuery}
        autoCorrect={false}
        autoCapitalize="none"
      />

      {query.trim().length > 0 ? (
        shown.length > 0 ? (
          <View style={styles.grid}>{shown.map(card)}</View>
        ) : (
          <Text testID="classic-grid-empty" style={styles.muted}>
            {t('classic.search.empty')}
          </Text>
        )
      ) : (
        <>
          {sections.map((section) => (
            <View key={section.family} style={styles.block}>
              <Text style={styles.sectionTitle}>
                {t(FAMILY_KEYS[section.family] ?? 'classic.grid.title')}
              </Text>
              <View style={styles.grid}>{section.entries.map(card)}</View>
            </View>
          ))}
          {CATALOG.length === 0 ? (
            <Text style={styles.muted}>{t('classic.grid.empty')}</Text>
          ) : null}
        </>
      )}

      <View style={styles.block}>
        <Text style={styles.sectionTitle}>{t('classic.played.title')}</Text>
        {played.length === 0 ? (
          <Text testID="classic-played-empty" style={styles.muted}>
            {t('classic.played.empty')}
          </Text>
        ) : (
          played.map((entry) => (
            <Text key={entry.id} style={styles.rowText}>
              {t('classic.played.row', {
                title: entry.titleZh,
                plays: progress0.games[entry.id]?.plays ?? 0,
              })}
            </Text>
          ))
        )}
      </View>

      <View style={styles.block}>
        <Text style={styles.sectionTitle}>{t('classic.achievements.title')}</Text>
        {progress0.achievements.length === 0 ? (
          <Text testID="classic-achievements-empty" style={styles.muted}>
            {t('classic.achievements.empty')}
          </Text>
        ) : (
          <Text style={styles.rowText}>{progress0.achievements.join(' · ')}</Text>
        )}
      </View>

    </ScrollView>
  );
}

const palettePlaceholder = 'rgba(139,147,167,0.8)';

const makeStyles = (palette: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: palette.bg },
    content: { paddingHorizontal: spacing.md, paddingBottom: spacing.xl, gap: spacing.md },
    centered: { alignItems: 'center', justifyContent: 'center' },
    header: { gap: spacing.xs },
    backLink: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
    title: { fontSize: 22, fontWeight: '700', color: palette.text },
    subtitle: { fontSize: 12, color: palette.muted },
    ring: { fontSize: 15, fontWeight: '600', color: palette.text, marginTop: spacing.xs },
    block: { gap: spacing.xs },
    sectionTitle: { fontSize: 14, fontWeight: '600', color: palette.text },
    muted: { fontSize: 12, color: palette.muted },
    row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    card: {
      minWidth: 96,
      flexGrow: 1,
      padding: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: palette.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.line,
      gap: 2,
    },
    cardTitle: { fontSize: 13, fontWeight: '600', color: palette.text },
    cardMeta: { fontSize: 11, color: palette.muted },
    pressed: { opacity: 0.6 },
    primary: {
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: palette.primary,
    },
    primaryText: { fontSize: 14, fontWeight: '600', color: palette.onPrimary },
    secondary: {
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.lineStrong,
    },
    secondaryText: { fontSize: 14, color: palette.text },
    search: {
      minHeight: 40,
      paddingHorizontal: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.line,
      color: palette.text,
      backgroundColor: palette.surface,
      fontSize: 13,
    },
    rowText: { fontSize: 13, color: palette.text },
  });
