/**
 * 创作（T775，窄屏）—— 容器：作品列表 / 新建 / 进行中 / 作品详情。
 *
 * 与手机端同一套流程与同一份作品契约（`@nini/creative`），只有渲染层是 DOM。
 * 这一层只做「什么时候发哪个请求」，且刻意保持薄：
 *
 *   1. **首页与详情只读文件**：作品是 `nini-works/<slug>/` 下的文件，没有
 *      `/api/works` 索引接口，也不该有（v1 不新增表）。
 *   2. **一章一 turn**：`run` 屏上的「继续」= 新建一个 `createCreationTurn` 并
 *      `submit()` 一次。`turn.ts` 在发 prompt 之前用 `assertSingleChapterPrompt`
 *      数 marker，多章 prompt 一个请求都发不出去。
 *   3. **停止 = abort**：`turn.cancel()` 调 `POST /api/sessions/{id}/abort`，
 *      幂等、只发一次；已写的章节留在磁盘上（这就是「可续」）。
 *   4. **进度靠事件**：`fileVersion`（daemon 的 `file.changed` 会推它）变了就重读
 *      work.json / meta.json，不做轮询。
 *   5. **用量只读 console-log**：拿不到就写「未获取到用量」，不估、不显示金额。
 *
 * 外壳：首页是列表页（窄屏顶栏 + 底栏在），新建 / 进行中 / 详情是详情页
 * （`onDetailChange(true)` 收起外壳），与娱乐对局页同一口径。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { mediaCaps } from '../lib/media';
import { mediaOriginFor } from '../lib/mediaRuntime';
import { t } from '../lib/i18n';
import type { CreationScreen } from '../lib/narrow-shell';
import { useStore } from '../store/useStore';
import {
  LENGTH_UNITS,
  nextChapterOf,
  sortWorkCards,
  type WorkCard,
  type WorkSegment,
} from '../lib/creation/works';
import type { WorkDetail } from '../lib/creation/load';
import {
  chapterBytesOf,
  createWorkOnDaemon,
  loadUsage,
  loadWorkCards,
  loadWorkDetail,
  makeSlug,
  readChapterText,
} from '../lib/creation/load';
import { absoluteWorkDir, scopedPath, webCreativeTransport } from '../lib/creation/web';
import {
  createCreationTurn,
  type CreationTurn,
  type CreationTurnKind,
  type CreationTurnPhase,
} from '../lib/creation/turn';
import {
  buildExportBundle,
  downloadPlan,
  fullMarkdown,
  type ExportChapter,
} from '../lib/creation/export';
import type { CreationUsage } from '../lib/creation/usage';

import { CreationHome } from './CreationHome';
import { CreationNew, type CreationDraft } from './CreationNew';
import { CreationRun } from './CreationRun';
import { CreationWork, type WorkAsset, type WorkTab } from './CreationWork';

type Screen =
  | { name: 'home' }
  | { name: 'new' }
  | { name: 'run'; slug: string; title: string }
  | { name: 'work'; slug: string };

const DEFAULT_DRAFT: CreationDraft = { title: '', form: 'novel', length: 'medium', brief: '' };

export interface CreationPaneProps {
  /** False when the pane is kept mounted but another tab is in front. */
  active: boolean;
  /**
   * 当前这一屏（`home` / `new` / `run` / `work`）。外壳按它决定顶栏与底栏：
   * 只有 `home` 是列表页（`lib/narrow-shell.ts#showsNarrowChrome`）。
   */
  onScreenChange(screen: CreationScreen): void;
}

/** 浏览器下载：Blob + `<a download>`，不加任何依赖。 */
function downloadFile(name: string, text: string, mime: string): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // 下载是异步消费的：立刻 revoke 在部分版本上会得到空文件。
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function CreationPane({ active, onScreenChange }: CreationPaneProps) {
  const client = useStore((state) => state.transport);
  const server = useStore((state) => state.server);
  const status = useStore((state) => state.status);
  const appMode = useStore((state) => state.mode);
  const uploadBaseUrl = useStore((state) => state.uploadBaseUrl);
  const uploadToken = useStore((state) => state.uploadToken);
  const fileVersion = useStore((state) => state.fileVersion);

  const [screen, setScreen] = useState<Screen>({ name: 'home' });
  const [cards, setCards] = useState<WorkCard[]>([]);
  const [segment, setSegment] = useState<WorkSegment>('all');
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState<CreationDraft>(DEFAULT_DRAFT);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [detail, setDetail] = useState<WorkDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [tab, setTab] = useState<WorkTab>('text');
  const [chapter, setChapter] = useState<{
    index: number;
    file: string;
    text: string | null;
    error: string | null;
  } | null>(null);
  const [usage, setUsage] = useState<CreationUsage | null>(null);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);

  const [turn, setTurn] = useState<CreationTurn | null>(null);
  const [turnPhase, setTurnPhase] = useState<CreationTurnPhase>('idle');
  const [turnError, setTurnError] = useState<string | null>(null);

  /** 会话 id：同一个作品的所有 turn 共用一个会话（续作时上下文连续）。 */
  const sessionIds = useRef<Map<string, string>>(new Map());
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const workspace = typeof server?.workspace === 'string' ? server.workspace : null;
  const capabilities = useMemo(() => mediaCaps(server?.capabilities), [server?.capabilities]);
  const mediaOrigin = useMemo(
    () =>
      mediaOriginFor({
        mode: appMode === 'mock' ? 'mock' : appMode ? 'live' : null,
        uploadBaseUrl,
        uploadToken,
      }),
    [appMode, uploadBaseUrl, uploadToken],
  );

  const connected = appMode === 'mock' || (status === 'connected' && client !== null);
  const openSlug = screen.name === 'run' || screen.name === 'work' ? screen.slug : null;
  /** 当前作品已经读出来的那一份（不是别的作品的残留）。 */
  const activeDetail = detail && openSlug === detail.slug ? detail : null;

  /* --------------------------------------------------------------- reads */

  const refreshCards = useCallback(async () => {
    if (!client) {
      setCards([]);
      return;
    }
    const loaded = await loadWorkCards(client);
    if (!mounted.current) return;
    setCards(sortWorkCards(loaded.cards));
    // 「读不到」与「还没有作品」必须分开说：前者是故障，后者是空态。
    setNotice(loaded.error ? t('creation.home.readError', { reason: loaded.error }) : null);
  }, [client]);

  const refreshDetail = useCallback(
    async (slug: string): Promise<WorkDetail | null> => {
      if (!client) return null;
      const result = await loadWorkDetail(client, slug);
      if (!mounted.current) return result.detail;
      setDetail(result.detail);
      setDetailError(result.error);
      return result.detail;
    },
    [client],
  );

  const refreshUsage = useCallback(
    async (slug: string) => {
      const sessionId = sessionIds.current.get(slug);
      if (!client || !sessionId) {
        setUsage(null);
        return null;
      }
      const measured = await loadUsage(client, sessionId);
      if (!mounted.current) return measured;
      setUsage(measured);
      return measured;
    },
    [client],
  );

  // 首页在挂载 / `file.changed` 时重读：作品是文件，事件是唯一的进度源。
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void (async () => {
      if (cancelled) return;
      await refreshCards();
    })();
    return () => {
      cancelled = true;
    };
  }, [active, refreshCards, fileVersion]);

  // 详情 / 进行中：同一个作品重读 work.json + meta.json + 真实用量。
  useEffect(() => {
    if (!active || !openSlug) return;
    let cancelled = false;
    void (async () => {
      if (cancelled) return;
      await refreshDetail(openSlug);
      if (cancelled) return;
      await refreshUsage(openSlug);
    })();
    return () => {
      cancelled = true;
    };
  }, [active, openSlug, refreshDetail, refreshUsage, fileVersion]);

  // 外壳：只有首页是列表页（新建 / 进行中 / 详情都收起顶栏与底栏）。
  useEffect(() => {
    onScreenChange(screen.name);
  }, [screen.name, onScreenChange]);

  /* ----------------------------------------------------------------- new */

  const startCreation = useCallback(async () => {
    if (!client || !workspace) return;
    const title = draft.title.trim() || t('creation.new.untitled');
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createWorkOnDaemon(client, {
        workspace,
        title,
        form: draft.form,
        units: LENGTH_UNITS[draft.length],
        now: () => new Date(),
        slug: makeSlug(title),
      });
      await refreshCards();
      setDetail(null);
      setUsage(null);
      setChapter(null);
      setExportNote(null);
      setTab('text');
      setTurn(null);
      setTurnPhase('idle');
      setScreen({ name: 'run', slug: created.slug, title });
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : String(error));
    } finally {
      setCreating(false);
    }
  }, [client, draft, refreshCards, workspace]);

  /* ----------------------------------------------------------- turn /* run */

  /** 该作品的回合类型：没大纲就先出大纲，有大纲才逐章写。 */
  const runKind: CreationTurnKind =
    activeDetail && activeDetail.work.outline.length > 0 ? 'chapter' : 'outline';
  const runChapter =
    runKind === 'chapter' && activeDetail
      ? nextChapterOf(activeDetail.work.chapters, (chapter) =>
          chapterBytesOf(activeDetail, chapter),
        )
      : null;

  const beginTurn = useCallback(async () => {
    if (!client || !workspace || screen.name !== 'run') return;
    const loaded = activeDetail ?? (await refreshDetail(screen.slug));
    if (!loaded) {
      setTurnError(detailError ?? t('creation.run.loadError'));
      return;
    }
    const dir = absoluteWorkDir(workspace, screen.slug);
    if (!dir) {
      setTurnError(t('creation.run.noWorkspace'));
      return;
    }
    const kind: CreationTurnKind = loaded.work.outline.length > 0 ? 'chapter' : 'outline';
    // 内容优先（T884）：被停过但正文已落盘的章不再重写，那一章的钱已经花过了。
    const index = nextChapterOf(loaded.work.chapters, (chapter) => chapterBytesOf(loaded, chapter));
    const chapterRow = kind === 'chapter' ? loaded.work.chapters.find((row) => row.index === index) : null;
    if (kind === 'chapter' && !chapterRow) {
      setTurnError(t('creation.run.noChapter'));
      return;
    }

    const started = createCreationTurn({
      transport: webCreativeTransport(client, { dir: scopedPath('nini-works', screen.slug) }),
      work: loaded.work,
      kind,
      chapter: chapterRow,
      workDir: dir,
      sessionId: sessionIds.current.get(screen.slug) ?? null,
      now: () => new Date(),
    });
    setTurn(started);
    setTurnError(null);
    setTurnPhase('submitting');

    const result = await started.submit();
    if (started.snapshot.sessionId) sessionIds.current.set(screen.slug, started.snapshot.sessionId);
    if (!mounted.current) return;
    if (!result.ok) {
      setTurnError(result.error?.message ?? t('creation.run.loadError'));
      setTurnPhase(started.snapshot.phase);
      return;
    }
    setTurnPhase('running');
    // prompt 已受理：用量要等一下才有，但先按「拿不到就说拿不到」显示。
    void refreshUsage(screen.slug);
  }, [activeDetail, client, detailError, refreshDetail, refreshUsage, screen, workspace]);

  const stopTurn = useCallback(async () => {
    if (!turn) return;
    await turn.cancel();
    if (!mounted.current) return;
    setTurnPhase(turn.snapshot.phase);
    const last = turn.snapshot.error;
    setTurnError(last && last.code !== 'cancelled' ? last.message : null);
    // 已写的章节保留：重读一次 work.json，把停在 writing 的那章如实显示出来。
    if (screen.name === 'run') await refreshDetail(screen.slug);
  }, [turn, refreshDetail, screen]);

  /* ---------------------------------------------------------------- work */

  const openWork = useCallback(
    async (slug: string) => {
      setScreen({ name: 'work', slug });
      setTab('text');
      setChapter(null);
      setExportNote(null);
      await refreshDetail(slug);
      await refreshUsage(slug);
    },
    [refreshDetail, refreshUsage],
  );

  const openChapter = useCallback(
    async (index: number, file: string) => {
      if (!client || (screen.name !== 'work' && screen.name !== 'run')) return;
      const text = await readChapterText(client, screen.slug, file);
      if (!mounted.current) return;
      setChapter({ index, file, text, error: null });
    },
    [client, screen],
  );

  const exportBundleNow = useCallback(async (): Promise<{
    bundle: ReturnType<typeof buildExportBundle>;
  } | null> => {
    if (!client || !detail || screen.name !== 'work') return null;
    const chapters: ExportChapter[] = [];
    for (const row of detail.work.chapters) {
      const text = await readChapterText(client, screen.slug, row.file);
      if (text !== null) chapters.push({ index: row.index, path: row.file, text });
    }
    const bundle = buildExportBundle({
      slug: screen.slug,
      title: detail.meta?.title ?? detail.work.title,
      form: detail.work.form,
      chapters,
      usage: usage ? { calls: usage.calls, input: usage.input, output: usage.output } : null,
      exportedAt: new Date().toISOString(),
    });
    return { bundle };
  }, [client, detail, screen, usage]);

  const exportWork = useCallback(async () => {
    setExportBusy(true);
    setExportNote(null);
    try {
      const ready = await exportBundleNow();
      if (!ready) {
        setExportNote(t('creation.work.loadError'));
        return;
      }
      const plan = downloadPlan(ready.bundle);
      // 逐个下载：清单先下，正文按章号在后（浏览器下载目录是平的）。
      for (const file of plan) downloadFile(file.name, file.text, file.mime);
      setExportNote(t('creation.work.exportDone', { files: plan.length }));
    } catch (error) {
      setExportNote(error instanceof Error ? error.message : String(error));
    } finally {
      if (mounted.current) setExportBusy(false);
    }
  }, [exportBundleNow]);

  const copyAll = useCallback(async () => {
    setExportNote(null);
    try {
      const ready = await exportBundleNow();
      if (!ready) {
        setExportNote(t('creation.work.loadError'));
        return;
      }
      await navigator.clipboard.writeText(fullMarkdown(ready.bundle));
      setExportNote(t('creation.work.copyDone'));
    } catch (error) {
      setExportNote(error instanceof Error ? error.message : String(error));
    }
  }, [exportBundleNow]);

  /* -------------------------------------------------------------- render */

  if (screen.name === 'new') {
    return (
      <div className="creation-host" data-testid="creation-host">
        <CreationNew
          draft={draft}
          mediaReady={capabilities.canGenerate}
          canStart={connected && Boolean(workspace)}
          blockedReason={connected ? null : t('creation.new.needConnection')}
          busy={creating}
          error={createError}
          onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
          onCancel={() => {
            setCreateError(null);
            setScreen({ name: 'home' });
          }}
          onStart={() => void startCreation()}
        />
      </div>
    );
  }

  if (screen.name === 'run') {
    const loaded = activeDetail;
    return (
      <div className="creation-host" data-testid="creation-host">
        <CreationRun
          title={screen.title}
          kind={runKind}
          chapter={runChapter}
          chaptersDone={loaded?.meta?.chapters_done ?? 0}
          chaptersTotal={loaded?.work.chapters.length ?? 0}
          phase={turnPhase}
          usage={usage}
          spentTokens={loaded?.meta?.tokens.total ?? 0}
          error={turnError}
          onStop={() => void stopTurn()}
          onNext={() => void beginTurn()}
          onClose={() => {
            setTurn(null);
            setTurnPhase('idle');
            setTurnError(null);
            setScreen({ name: 'home' });
          }}
        />
      </div>
    );
  }

  if (screen.name === 'work') {
    const loaded = activeDetail;
    const card: WorkCard | null = loaded
      ? cards.find((row) => row.slug === screen.slug) ?? {
          slug: screen.slug,
          title: loaded.work.title,
          form: loaded.work.form,
          chaptersDone: loaded.meta?.chapters_done ?? 0,
          chaptersTotal: loaded.work.chapters.length,
          tokens: loaded.meta?.tokens.total ?? 0,
          updatedAt: loaded.meta?.updated_at ?? '',
          nextChapter: nextChapterOf(loaded.work.chapters, (chapter) =>
            chapterBytesOf(loaded, chapter),
          ),
          done: false,
          metaError: loaded.metaError,
        }
      : null;

    if (!loaded || !card) {
      return (
        <div className="creation-host" data-testid="creation-host">
          <div className="cr-page" data-testid="creation-work">
            <header className="cr-head">
              <button
                type="button"
                className="cr-back"
                data-testid="creation-work-back"
                onClick={() => setScreen({ name: 'home' })}
              >
                ‹ {t('creation.work.back')}
              </button>
              <h2 className="cr-head-title">{t('creation.work.title')}</h2>
            </header>
            <div className="cr-scroll">
              <p className="cr-error" role="alert">
                {detailError ?? t('creation.work.loadError')}
              </p>
            </div>
          </div>
        </div>
      );
    }

    const assets: WorkAsset[] = [];
    if (loaded.meta?.cover) {
      assets.push({ kind: 'cover', path: loaded.meta.cover, bytes: 0 });
    }
    for (const artifact of loaded.meta?.media?.artifacts ?? []) {
      if (assets.some((row) => row.path === artifact.path)) continue;
      assets.push({ kind: artifact.kind, path: artifact.path, bytes: artifact.bytes });
    }

    return (
      <div className="creation-host" data-testid="creation-host">
        <CreationWork
          card={card}
          work={loaded.work}
          meta={loaded.meta}
          metaError={loaded.metaError}
          tab={tab}
          chapter={chapter}
          assets={assets}
          caps={capabilities}
          origin={mediaOrigin}
          usage={usage}
          exportNote={exportNote}
          exportBusy={exportBusy}
          onTab={setTab}
          onBack={() => {
            setDetail(null);
            setScreen({ name: 'home' });
          }}
          onChapter={(index, file) => void openChapter(index, file)}
          onContinue={() => {
            const next = nextChapterOf(loaded.work.chapters, (chapter) =>
              chapterBytesOf(loaded, chapter),
            );
            if (next === null && loaded.work.chapters.length > 0) {
              setExportNote(t('creation.work.allDone'));
              return;
            }
            setTurn(null);
            setTurnPhase('idle');
            setTurnError(null);
            setScreen({ name: 'run', slug: screen.slug, title: card.title });
          }}
          onExport={() => void exportWork()}
          onCopyAll={() => void copyAll()}
        />
      </div>
    );
  }

  return (
    <div className="creation-host" data-testid="creation-host">
      <CreationHome
        cards={cards}
        segment={segment}
        notice={notice}
        onSegment={setSegment}
        onOpen={(slug) => void openWork(slug)}
        onContinue={(slug) => {
          const card = cards.find((row) => row.slug === slug);
          // 全部章节都写完了才是「只能看」；一章都没有的作品下一步正好是大纲。
          if (!card || (card.nextChapter === null && card.chaptersTotal > 0)) {
            void openWork(slug);
            return;
          }
          setTurn(null);
          setTurnPhase('idle');
          setTurnError(null);
          setUsage(null);
          setScreen({ name: 'run', slug, title: card.title });
        }}
        onNew={() => {
          setDraft({ ...DEFAULT_DRAFT, title: draft.title });
          setCreateError(null);
          setScreen({ name: 'new' });
        }}
      />
    </div>
  );
}
