/**
 * C100-010 — 经典 100 游戏中心（窄屏容器）：首页 / 详情 / 对局三屏。
 *
 * 这里是 Web 侧**唯一**读写 `nini.classic.*` 的壳（存储由 `createClassicStore`
 * 注入，localStorage 不可用时回落内存），SPA（iframe）只通过
 * `classic.hostbridge/1` 报 `save` / `finish` / `exit`。首页的 x/100、今日挑战、
 * 继续上一局、卡片状态全部由宿主读自己的存储渲染，不依赖 iframe 现场。
 *
 * 外壳口径与旧娱乐 tab 相同：首页是列表页（顶栏 + 底栏在），详情 / 对局是
 * 详情页（`onDetailChange(true)` 收起外壳）；切到别的 tab 只是 `display: none`，
 * 不拆掉正在进行的对局。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { CATALOG, type CatalogEntry, type Progress, type SaveEnvelope } from '@nini/classic-games';

import { visualCards as ngeVisualCards, type VisualGameCard } from '../../../mobile/src/entertainment/visual';
import {
  classicBase,
  createClassicStore,
  dailyChallenge,
  familySections,
  filterCatalog,
  gameCardStatus,
  localDateKey,
  progressRing,
  readProgress,
  resumeTarget,
  saveFor,
  type GameCardStatus,
} from '../lib/classic/host';
import { ngeWebBase } from '../lib/entertainment/ngeWebPlayer';

import { ClassicPlayer } from './ClassicPlayer';
import { GameCenterDetail } from './GameCenterDetail';
import { GameCenterHome } from './GameCenterHome';
import { VisualGamePlayer } from './VisualGamePlayer';

type Screen =
  | { name: 'home' }
  | { name: 'detail'; gameId: string }
  | { name: 'play'; gameId: string };

export interface GameCenterPaneProps {
  /** False when the pane is kept mounted but another tab is in front. */
  active: boolean;
  /** `true` = detail or a running game is in front: the narrow chrome folds away. */
  onDetailChange(detail: boolean): void;
  /** Back to the entertainment home (shown on the centre's home screen only). */
  onClose?: () => void;
}

export function GameCenterPane({ active, onDetailChange, onClose }: GameCenterPaneProps) {
  const store = useMemo(() => createClassicStore(), []);
  const today = useMemo(() => localDateKey(new Date()), []);
  const [screen, setScreen] = useState<Screen>({ name: 'home' });
  const [progress, setProgress] = useState<Progress>(() => readProgress(store, today));
  const [saves, setSaves] = useState<Readonly<Record<string, SaveEnvelope | null>>>({});
  const [query, setQuery] = useState('');
  const [visualCard, setVisualCard] = useState<VisualGameCard | null>(null);

  const refresh = useCallback(() => {
    setProgress(readProgress(store, today));
    const next: Record<string, SaveEnvelope | null> = {};
    for (const entry of CATALOG) next[entry.id] = saveFor(store, entry);
    setSaves(next);
  }, [store, today]);

  // Refresh on mount and every time this tab comes back to the front, so a
  // finish written before a tab switch shows up without a reload.
  useEffect(() => {
    if (active) refresh();
  }, [active, refresh]);

  const detail = screen.name !== 'home' || visualCard !== null;
  useEffect(() => {
    onDetailChange(active && detail);
  }, [active, detail, onDetailChange]);

  const ring = useMemo(() => progressRing(progress, CATALOG), [progress]);
  // Deliberately not memoised on `progress`: `resumeTarget` reads the store, and
  // a finish removes the save without changing its key — the recompute has to
  // follow the render that follows `refresh()`.
  const resume = resumeTarget(store, CATALOG);
  const daily = useMemo(() => dailyChallenge(today, progress, CATALOG), [today, progress]);
  const sections = useMemo(() => familySections(CATALOG), []);
  const filtered = useMemo(() => filterCatalog(CATALOG, query), [query]);
  const statuses = useMemo(() => {
    const out: Record<string, GameCardStatus> = {};
    for (const entry of CATALOG) {
      out[entry.id] = gameCardStatus(progress, entry.id, saves[entry.id] ?? null);
    }
    return out;
  }, [progress, saves]);
  const visual = useMemo(() => ngeVisualCards(), []);
  const visualWebBase = useMemo(() => ngeWebBase(import.meta.env.VITE_NGE_WEB_BASE), []);
  const classicWebBase = useMemo(() => classicBase(import.meta.env.VITE_CLASSIC_GAMES_BASE), []);

  const current: CatalogEntry | null =
    screen.name === 'home' ? null : (CATALOG.find((entry) => entry.id === screen.gameId) ?? null);

  const openDetail = useCallback((entry: CatalogEntry) => {
    setScreen({ name: 'detail', gameId: entry.id });
  }, []);
  const startGame = useCallback((entry: CatalogEntry) => {
    setScreen({ name: 'play', gameId: entry.id });
  }, []);
  const backHome = useCallback(() => {
    refresh();
    setScreen({ name: 'home' });
  }, [refresh]);
  const resumeLast = useCallback(() => {
    if (resume) setScreen({ name: 'play', gameId: resume.entry.id });
  }, [resume]);

  let content: ReactNode;
  if (current && screen.name === 'play') {
    content = (
      <ClassicPlayer
        key={`${current.id}:${saves[current.id]?.savedAt ?? 'new'}`}
        entry={current}
        resume={saves[current.id] ?? null}
        today={today}
        store={store}
        base={classicWebBase}
        onExit={backHome}
        onProgress={(next) => setProgress(next)}
      />
    );
  } else if (current && screen.name === 'detail') {
    const status = statuses[current.id] ?? gameCardStatus(progress, current.id, null);
    content = (
      <GameCenterDetail entry={current} status={status} onBack={backHome} onStart={startGame} />
    );
  } else {
    content = (
      <GameCenterHome
        progress={progress}
        ring={ring}
        resume={resume}
        daily={daily}
        sections={sections}
        catalog={CATALOG}
        filtered={filtered}
        statuses={statuses}
        query={query}
        onQuery={setQuery}
        onPick={openDetail}
        onResume={resumeLast}
        visualCards={visual}
        onPickVisual={(card) => setVisualCard(visual.find((item) => item.id === card.id) ?? null)}
        onBack={onClose}
      />
    );
  }

  return (
    <div
      className="ent-host gc-host"
      data-testid="gamecenter-pane"
      data-screen={screen.name}
      style={active ? undefined : { display: 'none' }}
    >
      {content}
      {visualCard ? (
        <VisualGamePlayer
          card={visualCard}
          baseUrl={visualWebBase}
          onClose={() => setVisualCard(null)}
        />
      ) : null}
    </div>
  );
}
