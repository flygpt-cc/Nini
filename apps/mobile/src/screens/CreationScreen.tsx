import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { DetailBack } from '../components/DetailBack';
import { createRecentStore, type RecentWork } from '../creation/recent';
import { TEMPLATES, type CreationForm } from '../creation/templates';
import type { WorkHandle } from '../creation/works';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

import { CreationNewScreen } from './CreationNewScreen';
import { CreationWorkScreen } from './CreationWorkScreen';

/**
 * 创作 (T774) — the home of the creation tab.
 *
 * Three sections: the templates (三种文本形态 + 两种需要本机生成器的媒体形态),
 * 「最近作品」, and 新建. **This screen sends no request.** The recents come from
 * the device-local shortcut list, so the first frame paints offline and without
 * touching the daemon (§13.1 首帧不发请求). `work.json` / `meta.json` are read
 * only once a work is opened — that is `CreationWorkScreen`'s job.
 */
type Flow =
  | { name: 'home' }
  | { name: 'new'; form: CreationForm }
  | { name: 'work'; work: WorkHandle; fresh: boolean };

export function CreationScreen({
  active = true,
  onDetailChange,
}: {
  /** True while this pane is in front and connected (App's `tab + connected`). */
  active?: boolean;
  /** Reports `active && detail` so a hidden pane cannot leave a stale flag. */
  onDetailChange?: (detail: boolean) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const [flow, setFlow] = useState<Flow>({ name: 'home' });
  const [recent, setRecent] = useState<RecentWork[]>([]);

  // Memoised: a new store object per render would re-run the effect forever.
  const store = useMemo(() => createRecentStore(AsyncStorage), []);

  const refresh = useCallback(async () => {
    // Local storage only: a broken index degrades to "no recents", never a crash
    // and never a request.
    setRecent(await store.read());
  }, [store]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // T1332: new / work (and the run nested in work) are detail pages — no app
  // chrome, swipe / Android back returns to home. Report the flag to App; an
  // inactive pane reports `false` and re-asserts on active change.
  const detail = flow.name !== 'home';
  useEffect(() => {
    onDetailChange?.(active && detail);
  }, [active, detail, onDetailChange]);

  const openNew = useCallback((form: CreationForm) => {
    setFlow({ name: 'new', form });
  }, []);

  const cancelNew = useCallback(() => setFlow({ name: 'home' }), []);

  const backHome = useCallback(() => {
    void refresh();
    setFlow({ name: 'home' });
  }, [refresh]);

  if (flow.name === 'new') {
    return (
      <DetailBack enabled={active} onBack={cancelNew}>
        <CreationNewScreen
          initialForm={flow.form}
          onCancel={cancelNew}
          onCreated={(work) => {
            void refresh();
            setFlow({ name: 'work', work, fresh: true });
          }}
        />
      </DetailBack>
    );
  }

  if (flow.name === 'work') {
    // One `DetailBack` for work + its nested run lives inside CreationWorkScreen,
    // so the run can pop back to the work page (not straight home).
    return (
      <CreationWorkScreen
        work={flow.work}
        fresh={flow.fresh}
        active={active}
        onBack={backHome}
      />
    );
  }

  return (
    <ScrollView testID="creation-home" style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.title}>{t('creation.home.title')}</Text>
      <Text style={styles.subtitle}>{t('creation.home.subtitle')}</Text>

      <Text style={styles.section}>{t('creation.home.templates')}</Text>
      {TEMPLATES.map((template) => (
        <Pressable
          key={template.form}
          testID={`creation-template-${template.form}`}
          style={styles.card}
          onPress={() => openNew(template.form)}
          accessibilityRole="button"
          accessibilityLabel={t(template.labelKey)}
        >
          <Text style={styles.cardTitle}>{t(template.labelKey)}</Text>
          <Text style={styles.cardLine}>{t(template.hintKey)}</Text>
        </Pressable>
      ))}

      <Text style={styles.section}>{t('creation.home.recent')}</Text>
      {recent.length === 0 ? (
        <Text testID="creation-recent-empty" style={styles.empty}>
          {t('creation.home.recentEmpty')}
        </Text>
      ) : (
        <View testID="creation-recent">
          {recent.map((row) => (
            <Pressable
              key={row.slug}
              testID={`creation-recent-${row.slug}`}
              style={styles.recentRow}
              onPress={() =>
                setFlow({
                  name: 'work',
                  work: {
                    slug: row.slug,
                    workspace: row.workspace,
                    title: row.title,
                    form: row.form,
                  },
                  fresh: false,
                })
              }
              accessibilityRole="button"
            >
              <Text style={styles.recentTitle}>{row.title}</Text>
              <Text style={styles.recentMeta}>
                {t('creation.home.recentMeta', {
                  done: row.chaptersDone,
                  units: row.units,
                  at: row.updatedAt.slice(0, 16).replace('T', ' '),
                })}
              </Text>
            </Pressable>
          ))}
        </View>
      )}

      <Pressable
        testID="creation-new"
        style={styles.primary}
        onPress={() => openNew('novel')}
        accessibilityRole="button"
      >
        <Text style={styles.primaryText}>{t('creation.home.new')}</Text>
      </Pressable>

      <Text style={styles.footnote}>{t('creation.home.footnote')}</Text>
    </ScrollView>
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
    card: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      padding: spacing.md,
      backgroundColor: colors.surface,
      gap: 2,
    },
    cardTitle: { fontSize: 15, fontWeight: '600', color: colors.text },
    cardLine: { fontSize: 11, color: colors.faint },
    empty: { fontSize: 12, lineHeight: 18, color: colors.faint },
    recentRow: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      backgroundColor: colors.surface,
      gap: 2,
    },
    recentTitle: { fontSize: 14, fontWeight: '600', color: colors.text },
    recentMeta: { fontSize: 11, color: colors.faint },
    primary: {
      marginTop: spacing.lg,
      alignSelf: 'flex-start',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    primaryText: { fontSize: 13, fontWeight: '600', color: colors.onPrimary },
    footnote: { marginTop: spacing.lg, fontSize: 11, lineHeight: 17, color: colors.faint },
  });
