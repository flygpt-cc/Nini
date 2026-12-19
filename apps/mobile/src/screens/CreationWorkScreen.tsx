import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  buildExportBundle,
  exportAction,
  type ExportBundle,
} from '../creation/export';
import { createRecentStore } from '../creation/recent';
import { createCreationRunner, type CreationRunner } from '../creation/runner';
import {
  exportGate,
  sealProgress,
  slugSegment,
  type SealFileInput,
  type SealOutcome,
  type SealPlanRow,
  type SealReport,
} from '../creation/seal';
import { sealWork, shareZip, sharingAvailable } from '../creation/seal-native';
import {
  createDaemonTransport,
  creationCaps,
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
import { DetailBack } from '../components/DetailBack';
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
 *
 * 导出 has two shapes and this screen never assumes the good one (T821): the gate
 * (`seal.exportGate`) looks at the `files.raw` bit, the transport kind, the share
 * sheet and the slug, then either seals a real zip or falls back to T774's
 * 「复制全文 + 路径」 **with the reason on screen**. A failed download writes no
 * archive, and no line on this screen may call that a success.
 */
type Tab = 'body' | 'versions' | 'export';

export function CreationWorkScreen({
  work,
  fresh,
  onBack,
  active = true,
}: {
  work: WorkHandle;
  fresh: boolean;
  onBack: () => void;
  /** True while the creation pane is in front; inactive panes register no back handlers. */
  active?: boolean;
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
  /** Share sheet availability, asked once (false is a normal answer, not an error). */
  const [sharing, setSharing] = useState(false);
  /** 「第 n/总数」 while the bundle is downloading; `null` when idle. */
  const [sealing, setSealing] = useState<{ done: number; total: number } | null>(null);
  const [seal, setSeal] = useState<{
    rows: SealPlanRow[];
    report: SealReport;
    outcome: SealOutcome;
    fileName: string;
  } | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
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

  /**
   * Every file of the work directory, work-relative, with the size the tree
   * reported (a missing size means "ask the daemon, it will answer 413").
   */
  const workFiles = useMemo<SealFileInput[]>(() => {
    const slug = record?.slug ?? work.slug;
    const prefix = `nini-works/${slug}/`;
    return tree
      .filter((entry) => entry.type === 'file' && entry.path.startsWith(prefix))
      .map((entry) => ({ path: entry.path.slice(prefix.length), size: entry.size }))
      .sort((left, right) => left.path.localeCompare(right.path));
  }, [tree, record?.slug, work.slug]);

  /**
   * Which export this device can do — four facts, one answer, all visible.
   *
   * `relay` is "anything but a direct connection": a relay carries JSON frames
   * (§15), so `files.raw` bytes are out of reach even when the bit is advertised.
   */
  const gate = useMemo(
    () =>
      exportGate({
        files: workFiles.length,
        safeName: slugSegment(record?.slug ?? work.slug) !== null,
        canRaw: creationCaps(store.capabilities).canPreview,
        relay: store.config?.mode !== 'direct',
        sharing,
      }),
    [workFiles.length, record?.slug, work.slug, store.capabilities, store.config, sharing],
  );

  useEffect(() => {
    let alive = true;
    void sharingAvailable().then((answer) => {
      if (alive) setSharing(answer);
    });
    return () => {
      alive = false;
    };
  }, []);

  const sealLine = useMemo(() => {
    if (!seal) return null;
    return t(seal.outcome.key, {
      name: seal.fileName,
      count: seal.report.written,
      written: seal.report.written,
      skipped: seal.report.skipped,
      failed: seal.report.failed.length,
    });
  }, [seal]);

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

  /**
   * T774's degradation: the manuscript to the clipboard, every path listed.
   *
   * Used when the gate says the phone cannot build a real bundle, and also after a
   * failed download — the user still walks away with their text, but the failure
   * line above stays.
   */
  const copyExport = useCallback(
    async (target: WorkRecord) => {
      if (!transport) return null;
      const chapters: { index: number; file: string; text: string }[] = [];
      for (const chapter of target.chapters) {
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
        title: target.title,
        form: target.form,
        slug: target.slug,
        updatedAt: target.updatedAt,
        chapters,
        extraFiles: workFiles
          .map((file) => file.path)
          .filter((file) => !file.startsWith('chapters/')),
      });
      setBundle(next);
      const action = exportAction({ sharing: false });
      if (action.mode === 'copy') {
        await copyText(next.markdown);
        setNotice(t('creation.export.copied', { chars: next.chars }));
      }
      return next;
    },
    [transport, workFiles],
  );

  const doExport = useCallback(async () => {
    if (!record || !transport || gate.disabled || sealing) return;
    setShareError(null);
    setSeal(null);
    setNotice(null);
    const config = store.config;
    const slug = slugSegment(record.slug);
    if (gate.mode === 'copy' || !config || config.mode !== 'direct' || !slug) {
      await copyExport(record);
      return;
    }

    setSealing({ done: 0, total: workFiles.length });
    try {
      const result = await sealWork({
        slug,
        root: record.workspace,
        baseUrl: config.baseUrl,
        token: config.token,
        files: workFiles,
        now: new Date(),
        onProgress: (done, total) => setSealing(sealProgress(done, total)),
      });
      setSeal({
        rows: result.rows,
        report: result.report,
        outcome: result.outcome,
        fileName: result.fileName,
      });
      if (!result.uri) {
        // Nothing to hand over: fall back to the text, and keep the failure line.
        await copyExport(record);
        return;
      }
      try {
        await shareZip({
          uri: result.uri,
          dialogTitle: t('creation.export.shareDialog', { name: result.fileName }),
        });
      } catch (cause) {
        setShareError(cause instanceof Error ? cause.message : String(cause));
      }
    } catch (cause) {
      setShareError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSealing(null);
    }
  }, [copyExport, gate.disabled, gate.mode, record, sealing, store.config, transport, workFiles]);

  /**
   * T1332: run → work (same as `creation-run-back` / `CreationRunScreen onExit`:
   * dispose the runner, clear it, reload the work). The work page's own back
   * button / swipe → `onBack` (home). One `DetailBack` wraps both states, so
   * the run pops to work instead of straight home and there is never a nested
   * swipe wrapper.
   */
  const exitRun = useCallback(() => {
    if (!run) return;
    run.dispose();
    setRun(null);
    void load();
  }, [load, run]);

  const handleBack = run ? exitRun : onBack;

  return (
    <DetailBack enabled={active} onBack={handleBack}>
      {run ? (
        <CreationRunScreen runner={run} title={work.title} onExit={exitRun} />
      ) : (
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
                  style={[styles.primary, gate.disabled || sealing ? styles.primaryOff : null]}
                  disabled={gate.disabled || sealing !== null}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: gate.disabled || sealing !== null }}
                  onPress={() => void doExport()}
                >
                  <Text style={styles.primaryText}>
                    {t(exportAction({ sharing: gate.mode === 'bundle' }).labelKey)}
                  </Text>
                </Pressable>
                {/* Why the zip path is not available. An empty work is the only
                    case that disables the button; everything else degrades to copy. */}
                {gate.reasonKey ? (
                  <Text testID="creation-export-reason" style={styles.note}>
                    {t(gate.reasonKey)}
                  </Text>
                ) : null}
                <Text style={styles.note}>{t(exportAction({ sharing: gate.mode === 'bundle' }).noteKey)}</Text>
                <Text style={styles.note}>{t('creation.export.aiNote')}</Text>
                <Text style={styles.note}>{t('creation.work.exportNote')}</Text>
                {sealing ? (
                  <Text testID="creation-export-progress" style={styles.notice}>
                    {t('creation.export.progress', { done: sealing.done, total: sealing.total })}
                  </Text>
                ) : null}
                {sealLine ? (
                  <Text
                    testID="creation-export-outcome"
                    style={seal?.outcome.tone === 'failed' ? styles.failure : styles.notice}
                  >
                    {sealLine}
                  </Text>
                ) : null}
                {seal?.report.failed.map((file) => (
                  <Text key={file} style={styles.fileRow} selectable>
                    {file}
                  </Text>
                ))}
                {shareError ? (
                  <Text testID="creation-export-share-error" style={styles.failure}>
                    {t('creation.export.shareError', { message: shareError })}
                  </Text>
                ) : null}
                {notice ? <Text style={styles.notice}>{notice}</Text> : null}
                <Text style={styles.section}>{t('creation.export.files')}</Text>
                {(bundle?.files ?? workFiles.map((file) => `nini-works/${record.slug}/${file.path}`)).map(
                  (file) => (
                    <Text key={file} style={styles.fileRow} selectable>
                      {file}
                    </Text>
                  ),
                )}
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
      )}
    </DetailBack>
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
    primaryOff: { opacity: 0.4 },
    failure: { fontSize: 12, lineHeight: 18, color: colors.warn },
  });
