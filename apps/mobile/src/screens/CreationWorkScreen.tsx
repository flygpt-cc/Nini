import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  buildExportBundle,
  exportAction,
  workRelativeFiles,
  type ExportBundle,
} from '../creation/export';
import { createRecentStore } from '../creation/recent';
import { createCreationRunner, type CreationRunner } from '../creation/runner';
import {
  createDaemonTransport,
  readSessionUsage,
  readWorkTree,
  type DaemonTransport,
  type RequestFn,
} from '../creation/transport';
import {
  chapterLabel,
  chapterRows,
  parseWorkRecord,
  previewText,
  rootRows,
  type TreeEntry,
  type WorkHandle,
  type WorkRecord,
} from '../creation/works';
import { t } from '../i18n';
import { copyText } from '../lib/clipboard';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

import { CreationRunScreen } from './CreationRunScreen';

/**
 * 作品详情 (P4) — 目录树 + 正文预览 + 版本/时间 + 导出.
 *
 * The directory on the daemon is the truth: this screen reads `work.json` /
 * `meta.json` / the tree on open and shows what they say. Chapter bodies go
 * through `files/content` (UTF-8 text), not through `files/raw` — the raw route
 * exists for image/audio/video bytes and, on a daemon without the bit, must not
 * be requested at all (§41.5).
 *
 * Every run starts here, so this is where the runner's confirmation lives: a
 * work opened from 「最近作品」 does not run until 「继续第 N 章」 is pressed.
 */
type Tab = 'body' | 'versions' | 'export';

export function CreationWorkScreen({
  work,
  fresh,
  onBack,
}: {
  work: WorkHandle;
  fresh: boolean;
  onBack: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const store = useStore();
  const recent = useMemo(() => createRecentStore(AsyncStorage), []);

  const [record, setRecord] = useState<WorkRecord | null>(null);
  const [tree, setTree] = useState<TreeEntry[]>([]);
  const [tab, setTab] = useState<Tab>('body');
  const [preview, setPreview] = useState<{ file: string; text: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [bundle, setBundle] = useState<ExportBundle | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [run, setRun] = useState<CreationRunner | null>(null);
  const startedFresh = useRef(false);

  // Bound to the client on purpose: the transport's `request` is a method, and a
  // bare reference would drop `this` at the first call.
  const request = useMemo<RequestFn | undefined>(() => {
    const http = store.api;
    if (!http) return undefined;
    return (method, path, body) => http.transport.request(method, path, body);
  }, [store.api]);

  const transport = useMemo<DaemonTransport | null>(() => {
    if (!request) return null;
    return createDaemonTransport({
      request,
      workspace: work.workspace,
      slug: work.slug,
      title: `创作 · ${work.title}`,
    });
  }, [request, work.workspace, work.slug, work.title]);

  const load = useCallback(async () => {
    if (!transport || !request) {
      setLoadError(t('creation.new.needConnection'));
      return;
    }
    try {
      const [workText, metaText, entries] = await Promise.all([
        transport.readText({ path: 'work.json' }),
        transport.readText({ path: 'meta.json' }),
        readWorkTree({ request, workspace: work.workspace, slug: work.slug }),
      ]);
      const next = parseWorkRecord({
        slug: work.slug,
        workspace: work.workspace,
        workText,
        metaText,
      });
      if (!next) {
        setLoadError(t('creation.work.broken'));
        return;
      }
      setRecord(next);
      setTree(entries);
      setLoadError(null);
      // Repair the shortcut list from the directory (title / progress / tokens).
      void recent.remember({
        slug: next.slug,
        workspace: next.workspace,
        title: next.title,
        form: next.form,
        units: next.units,
        chaptersDone: next.chaptersDone,
        tokens: next.tokens,
        updatedAt: next.updatedAt,
      });
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : t('creation.work.broken'));
    }
  }, [recent, request, transport, work.slug, work.workspace]);

  useEffect(() => {
    void load();
  }, [load]);

  const startRun = useCallback(
    (target: WorkRecord): CreationRunner | null => {
      if (!transport || !request) return null;
      const runner = createCreationRunner({
        work: {
          workspace: target.workspace,
          slug: target.slug,
          title: target.title,
          form: target.form,
          budgetTokens: target.budgetTokens,
          chapters: target.chapters.map((chapter) => ({
            index: chapter.index,
            status: chapter.status,
          })),
        },
        transport,
        now: () => new Date(),
        readUsage: () => readSessionUsage(request, transport.sessionId()),
      });
      runner.confirm();
      setRun(runner);
      return runner;
    },
    [request, transport],
  );

  // A work that was just created has nothing to read first: go straight into
  // the first chapter (the confirmation already happened on the previous screen).
  useEffect(() => {
    if (!fresh || !record || startedFresh.current) return;
    startedFresh.current = true;
    const runner = startRun(record);
    if (!runner) return;
    void runner.start();
  }, [fresh, record, startRun]);

  const openChapter = useCallback(
    async (file: string) => {
      if (!transport) return;
      try {
        const text = await transport.readText({ path: file });
        setPreview({ file, text: previewText(text) });
      } catch {
        setPreview({ file, text: t('creation.work.noChapter') });
      }
    },
    [transport],
  );

  const doExport = useCallback(async () => {
    if (!record || !transport) return;
    const chapters: { index: number; file: string; text: string }[] = [];
    for (const chapter of record.chapters) {
      try {
        chapters.push({
          index: chapter.index,
          file: chapter.file,
          text: await transport.readText({ path: chapter.file }),
        });
      } catch {
        // An unwritten chapter contributes nothing to the manuscript.
      }
    }
    const next = buildExportBundle({
      title: record.title,
      form: record.form,
      slug: record.slug,
      updatedAt: record.updatedAt,
      chapters,
      extraFiles: workRelativeFiles(tree, record.slug).filter(
        (file) => !file.startsWith('chapters/'),
      ),
    });
    setBundle(next);
    const action = exportAction({ sharing: false });
    if (action.mode === 'copy') {
      await copyText(next.markdown);
      setNotice(t('creation.export.copied', { chars: next.chars }));
    }
  }, [record, transport, tree]);

  if (run) {
    return (
      <CreationRunScreen
        runner={run}
        title={work.title}
        onExit={() => {
          run.dispose();
          setRun(null);
          void load();
        }}
      />
    );
  }

  return (
    <View testID="creation-work" style={styles.root}>
      <View style={styles.header}>
        <Pressable testID="creation-work-back" onPress={onBack} accessibilityRole="button">
          <Text style={styles.headerAction}>{t('creation.work.back')}</Text>
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {record?.title ?? work.title}
        </Text>
        <Text style={styles.headerMeta}>
          {record ? `${record.chaptersDone}/${record.units}` : ''}
        </Text>
      </View>

      {loadError ? <Text style={styles.error}>{loadError}</Text> : null}
      {!record && !loadError ? (
        <Text style={styles.muted}>{t('creation.work.loading')}</Text>
      ) : null}

      {record ? (
        <>
          <View style={styles.metaLine}>
            <Text style={styles.metaText}>
              {t('creation.work.created', { at: record.createdAt.slice(0, 16).replace('T', ' ') })}
            </Text>
            <Text style={styles.metaText}>
              {t('creation.work.updated', { at: record.updatedAt.slice(0, 16).replace('T', ' ') })}
            </Text>
            {/* 0 measured tokens is not "free of charge": say the usage is unknown
                until the daemon has reported at least one call. */}
            <Text style={styles.metaText}>
              {record.tokens > 0 ? `${record.tokens} tokens` : t('creation.usage.missing')}
            </Text>
          </View>

          <View style={styles.tabs}>
            {(['body', 'versions', 'export'] as Tab[]).map((id) => (
              <Pressable
                key={id}
                testID={`creation-tab-${id}`}
                style={[styles.tab, tab === id ? styles.tabOn : null]}
                onPress={() => setTab(id)}
                accessibilityRole="button"
                accessibilityState={{ selected: tab === id }}
              >
                <Text style={[styles.tabText, tab === id ? styles.tabTextOn : null]}>
                  {t(`creation.work.tab.${id}`)}
                </Text>
              </Pressable>
            ))}
          </View>

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            {tab === 'body' ? (
              <>
                <Text testID="creation-tree" style={styles.section}>
                  {t('creation.work.tree')}
                </Text>
                {rootRows(tree).map((entry) => (
                  <Text key={entry.path} style={styles.fileRow}>
                    {entry.name}
                    {entry.size !== undefined ? ` · ${entry.size} B` : ''}
                  </Text>
                ))}
                {chapterRows(tree).map((entry) => (
                  <Pressable
                    key={entry.path}
                    testID={`creation-chapter-${entry.name}`}
                    onPress={() => void openChapter(relativeChapter(entry.path, record.slug))}
                    accessibilityRole="button"
                  >
                    <Text style={[styles.fileRow, styles.chapterRow]}>
                      {chapterLabel(entry.name)}
                      {entry.size !== undefined ? ` · ${entry.size} B` : ''}
                    </Text>
                  </Pressable>
                ))}
                <Text testID="creation-preview" style={styles.preview}>
                  {preview ? preview.text : t('creation.work.previewEmpty')}
                </Text>
              </>
            ) : null}

            {tab === 'versions' ? (
              <View testID="creation-versions" style={styles.versions}>
                <Text style={styles.metaText}>
                  {t('creation.work.created', {
                    at: record.createdAt.slice(0, 16).replace('T', ' '),
                  })}
                </Text>
                <Text style={styles.metaText}>
                  {t('creation.work.updated', {
                    at: record.updatedAt.slice(0, 16).replace('T', ' '),
                  })}
                </Text>
                {record.chapters.map((chapter) => (
                  <Text key={chapter.index} style={styles.fileRow}>
                    {chapterLabel(chapter.file)} · {chapter.status}
                  </Text>
                ))}
              </View>
            ) : null}

            {tab === 'export' ? (
              <View style={styles.export}>
                <Text style={styles.section}>{t('creation.work.exportTitle')}</Text>
                <Pressable
                  testID="creation-export"
                  style={styles.primary}
                  onPress={() => void doExport()}
                  accessibilityRole="button"
                >
                  <Text style={styles.primaryText}>
                    {t(exportAction({ sharing: false }).labelKey)}
                  </Text>
                </Pressable>
                <Text style={styles.note}>{t('creation.work.exportNote')}</Text>
                <Text style={styles.note}>{t(exportAction({ sharing: false }).noteKey)}</Text>
                {notice ? <Text style={styles.notice}>{notice}</Text> : null}
                {bundle ? (
                  <>
                    <Text style={styles.section}>{t('creation.export.files')}</Text>
                    {bundle.files.map((file) => (
                      <Text key={file} style={styles.fileRow} selectable>
                        {file}
                      </Text>
                    ))}
                  </>
                ) : null}
              </View>
            ) : null}
          </ScrollView>

          <View style={styles.footer}>
            {record.chapters.every((chapter) => chapter.status === 'done') ? (
              <Text style={styles.muted}>{t('creation.work.done')}</Text>
            ) : (
              <Pressable
                testID="creation-continue"
                style={styles.primary}
                onPress={() => {
                  const runner = startRun(record);
                  if (runner) void runner.start();
                }}
                accessibilityRole="button"
              >
                <Text style={styles.primaryText}>
                  {t(pendingKey(record), { chapter: nextPending(record) })}
                </Text>
              </Pressable>
            )}
          </View>
        </>
      ) : null}
    </View>
  );
}

/** `nini-works/<slug>/chapters/ch-01.md` → `chapters/ch-01.md`. */
function relativeChapter(path: string, slug: string): string {
  const prefix = `nini-works/${slug}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** 「重试」 only when the chapter actually failed; otherwise 「继续」. */
function pendingKey(record: WorkRecord): string {
  const pending = record.chapters.find((chapter) => chapter.status !== 'done');
  return pending?.status === 'failed' ? 'creation.work.retry' : 'creation.work.continue';
}

function nextPending(record: WorkRecord): number {
  const pending = record.chapters.find((chapter) => chapter.status !== 'done');
  return pending ? pending.index : record.chapters.length;
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      gap: spacing.sm,
    },
    headerAction: { fontSize: 13, color: colors.indigoText },
    headerTitle: { fontSize: 15, fontWeight: '600', color: colors.text, flex: 1 },
    headerMeta: { fontSize: 11, color: colors.faint },
    metaLine: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.sm,
    },
    metaText: { fontSize: 11, color: colors.faint },
    tabs: {
      flexDirection: 'row',
      gap: spacing.xs,
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.sm,
    },
    tab: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    tabOn: { backgroundColor: colors.selected, borderColor: colors.lineStrong },
    tabText: { fontSize: 12, color: colors.muted },
    tabTextOn: { color: colors.indigoText, fontWeight: '600' },
    body: { flex: 1 },
    bodyContent: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl, gap: 2 },
    section: { marginTop: spacing.md, fontSize: 11, color: colors.faint },
    fileRow: { fontSize: 12, color: colors.muted, paddingVertical: 2 },
    chapterRow: { color: colors.text },
    preview: {
      marginTop: spacing.md,
      padding: spacing.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      fontSize: 13,
      lineHeight: 21,
      color: colors.text,
    },
    versions: { gap: 2 },
    export: { gap: spacing.sm },
    note: { fontSize: 11, lineHeight: 17, color: colors.faint },
    notice: { fontSize: 12, color: colors.indigoText },
    muted: { fontSize: 12, color: colors.faint },
    error: { paddingHorizontal: spacing.lg, fontSize: 12, color: colors.warn },
    footer: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
    },
    primary: {
      alignSelf: 'flex-start',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    primaryText: { fontSize: 13, fontWeight: '600', color: colors.onPrimary },
  });
