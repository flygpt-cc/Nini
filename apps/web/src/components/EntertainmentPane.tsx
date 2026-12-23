/**
 * 娱乐（T772，窄屏）—— 容器：本地存档 + 对局会话 + 三个页面的切换。
 *
 * 与手机端 `EntertainmentScreen` 是**同一套流程**（首页 → 成本确认 → 对局 →
 * 结算），只是渲染层换成 DOM。它自己不写规则、不复制包：包来自
 * `@nini/game-runtime/packs`，对局控制器来自两端共用的 `session.ts`。
 *
 * 网络口径：首页与成本确认**不发请求**；只有确认之后，`AgentPort` 才会在需要
 * 模型判定的回合里发一次 prompt。demo（`?mock=1`）、未连接、老 daemon 都走
 * `createLocalAgentPort()` —— 对局照常可玩，但会明确标注「本地固定台词」。
 *
 * 外壳口径：对局页是**详情页**，进对局通过 `onDetailChange(true)` 让 `AppLayout`
 * 收起窄屏顶栏与底栏；退出 / 结算回到首页时再放回来。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { BUILT_IN_PACKS, builtInPack } from '@nini/game-runtime/packs';
import type { GamePack, GameState } from '@nini/game-runtime';

import {
  buildReplayEntry,
  createGameSession,
  createLocalAgentPort,
  createNiniAgentPort,
  dailyAvailability,
  dailyEstimate,
  dailySeed,
  ensureDailyGame,
  gamePromptPrefix,
  isResumable,
  localDateKey,
  packCards,
  visualCards,
  type AgentPort,
  type DailyRecord,
  type GameSave,
  type GameSession,
  type PlayedEntry,
  type ReplayEntry,
  type ReplaySummary,
  type VisualGameCard,
} from '../lib/entertainment/shared';
import { createWebArchive, loadWebSave } from '../lib/entertainment/store';
import { ngeWebBase } from '../lib/entertainment/ngeWebPlayer';
import { t } from '../lib/i18n';
import { useStore } from '../store/useStore';

import { EntertainmentConfirm } from './EntertainmentConfirm';
import { GameCenterPane } from './GameCenterPane';
import {
  EntertainmentHome,
  type DailySectionState,
} from './EntertainmentHome';
import { EntertainmentReplay } from './EntertainmentReplay';
import { EntertainmentRun } from './EntertainmentRun';
import { VisualGamePlayer } from './VisualGamePlayer';

type Flow =
  | { name: 'home' }
  | { name: 'confirm'; pack: GamePack }
  | { name: 'run'; pack: GamePack; session: GameSession; resumed: boolean }
  | { name: 'replay'; entry: ReplayEntry }
  | { name: 'classic' };

export interface EntertainmentPaneProps {
  /** False when the pane is kept mounted but another tab is in front. */
  active: boolean;
  /** `true` = the run page is in front: the narrow chrome folds away. */
  onDetailChange(detail: boolean): void;
}

export function EntertainmentPane({ active, onDetailChange }: EntertainmentPaneProps) {
  const transport = useStore((state) => state.transport);
  const appMode = useStore((state) => state.mode);
  const status = useStore((state) => state.status);

  // One archive per mount; localStorage is the web's storage seam.
  const archive = useMemo(() => createWebArchive(), []);
  const cards = useMemo(() => packCards(BUILT_IN_PACKS), []);
  const visual = useMemo(() => visualCards(), []);

  const [flow, setFlow] = useState<Flow>({ name: 'home' });
  const [visualCard, setVisualCard] = useState<VisualGameCard | null>(null);
  const [played, setPlayed] = useState<PlayedEntry[]>([]);
  const [saves, setSaves] = useState<Record<string, GameSave | null>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [replays, setReplays] = useState<ReplaySummary[]>([]);
  const today = useMemo(() => localDateKey(new Date()), []);
  const [daily, setDaily] = useState<DailySectionState>(() => ({
    ...dailyAvailability('local'),
    record: null,
    estimate: (() => {
      const est = dailyEstimate(today);
      return { calls: est.calls, tokens: est.tokens };
    })(),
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
          // a game that is already over.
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

  // Refresh on mount and every time this tab comes back to the front, so a save
  // written by another tab (or the app) shows up without a reload.
  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  // The chrome flag must follow the pane's own flow (not just the click that
  // entered a run): a tab switch away and back re-asserts "we are in a detail
  // page", so the bars never sit on top of a running game.
  useEffect(() => {
    // C100-010: the classic game centre reports its own detail state
    // (`GameCenterPane`'s `onDetailChange`), so this pane stays out of it.
    if (flow.name === 'classic') return;
    onDetailChange(active && (flow.name === 'run' || flow.name === 'replay' || visualCard !== null));
  }, [active, flow.name, onDetailChange, visualCard]);

  /** Newest save that is not finished — 「继续上一局」. */
  const resumable = useMemo(() => {
    const candidates = Object.values(saves).filter(
      (save): save is GameSave => save !== null && isResumable(save),
    );
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1))[0];
  }, [saves]);

  /**
   * Which port a run gets. Only a connected, non-mock daemon may call a model;
   * everything else plays the pack's own lines (and says so).
   */
  const mode = useMemo<'nini' | 'local'>(() => {
    if (appMode === 'mock') return 'local';
    if (status !== 'connected' || !transport) return 'local';
    return 'nini';
  }, [appMode, status, transport]);

  const serverCaps = useStore((state) => state.server?.capabilities);
  const oldDaemon = useMemo(() => {
    const caps: unknown = serverCaps;
    return Array.isArray(caps) && caps.length > 0 && !caps.includes('snapshot');
  }, [serverCaps]);

  useEffect(() => {
    const availability = dailyAvailability(mode, { oldDaemon });
    setDaily((prev) => ({
      ...prev,
      available: availability.available && prev.record !== null ? true : availability.available,
      reasonKey: prev.record !== null ? null : availability.reasonKey,
    }));
  }, [mode, oldDaemon]);

  const generateDaily = useCallback(async () => {
    if (mode === 'local') return;
    setDaily((prev) => ({ ...prev, busy: true }));
    const http = transport;
    const port: AgentPort =
      mode === 'nini' && http
        ? createNiniAgentPort({
            request: (method, path, body) => http.transport.request(method, path, body),
            prefix: '你在为文字游戏应用设计今天的每日一局。',
            title: '每日一局',
            timeoutMs: 45_000,
          })
        : createLocalAgentPort();
    try {
      const available = dailyAvailability(mode, { oldDaemon });
      const result = await ensureDailyGame({
        date: today,
        now: () => Date.now(),
        cache: { read: (date) => archive.readDaily(date), write: (record) => archive.writeDaily(record) },
        port,
        available: available.available,
        unavailableReasonKey: available.reasonKey,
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
  }, [archive, mode, oldDaemon, today, transport]);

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

  const buildPort = useCallback(
    (pack: GamePack): AgentPort => {
      const http = transport;
      if (mode === 'local' || !http) return createLocalAgentPort();
      return createNiniAgentPort({
        request: (method, path, body) => http.transport.request(method, path, body),
        prefix: gamePromptPrefix(pack),
        title: pack.title,
        timeoutMs: (pack.model_policy?.timeout_s ?? 45) * 1000,
      });
    },
    [mode, transport],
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
        seed:
          resumeState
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
      onDetailChange(true);
    },
    [archive, buildPort, onDetailChange],
  );

  const exitRun = useCallback(
    (options: { replay: boolean; ended: boolean; outcome: string | null }) => {
      const current = flow.name === 'run' ? flow : null;
      const snap = current?.session.snapshot ?? null;
      if (current) void current.session.dispose();
      const pack = current?.pack;
      onDetailChange(false);
      void (async () => {
        if (pack && options.ended) {
          try {
            if (snap) {
              const endedAt = new Date().toISOString();
              const entry = buildReplayEntry({
                pack,
                log: snap.replay,
                labels: snap.labels,
                outcome: options.outcome,
                calls: snap.calls,
                usage: snap.usage,
                endedAt,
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
    [archive, flow, onDetailChange, refresh],
  );

  const startDaily = useCallback(() => {
    const record: DailyRecord | null = daily.record;
    if (!record) return;
    setNotice(null);
    startRun(record.pack, undefined, {
      seed: record.seed ?? dailySeed(today),
    });
  }, [daily.record, startRun, today]);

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
      void archive.recordPlay({ packId: pack.id, title: pack.title, outcome: snap.outcome }).catch(() => undefined);
      onDetailChange(true);
      setFlow({ name: 'replay', entry });
    },
    [archive, flow, onDetailChange],
  );

  const resume = useCallback(
    async (save: GameSave) => {
      const pack = builtInPack(save.packId) ?? (await archive.readCachedPack(save.packId));
      if (!pack) {
        setNotice(t('entertainment.save.different'));
        return;
      }
      const loaded = loadWebSave(save, pack);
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

  // T1342: the Web console plays visual cards in-place. The runtime base is
  // injected at build time (`VITE_NGE_WEB_BASE`), defaulting to the same-origin
  // deployed export under /games/nge/web/.
  const visualWebBase = useMemo(
    () => ngeWebBase(import.meta.env.VITE_NGE_WEB_BASE),
    [],
  );

  const pick = useCallback((packId: string) => {
    const pack = builtInPack(packId);
    if (!pack) return;
    setNotice(null);
    setFlow({ name: 'confirm', pack });
  }, []);

  let content;
  if (flow.name === 'run') {
    content = (
      <EntertainmentRun
        pack={flow.pack}
        session={flow.session}
        resumed={flow.resumed}
        active={active}
        onExit={exitRun}
        onReplay={() => replayFromRun(flow.pack)}
      />
    );
  } else if (flow.name === 'replay') {
    content = (
      <EntertainmentReplay
        entry={flow.entry}
        onBack={() => {
          setFlow({ name: 'home' });
          onDetailChange(false);
          void refresh();
        }}
      />
    );
  } else if (flow.name === 'classic') {
    content = (
      <GameCenterPane
        active={active}
        onDetailChange={onDetailChange}
        onClose={() => {
          setFlow({ name: 'home' });
          onDetailChange(false);
          void refresh();
        }}
      />
    );
  } else if (flow.name === 'confirm') {
    content = (
      <EntertainmentConfirm
        pack={flow.pack}
        mode={mode}
        onCancel={() => setFlow({ name: 'home' })}
        onStart={() => startRun(flow.pack)}
      />
    );
  } else {
    content = (
      <EntertainmentHome
        cards={cards}
        resumable={resumable}
        played={played}
        notice={notice}
        onPick={pick}
        onResume={(save) => void resume(save)}
        daily={daily}
        replays={replays}
        onGenerateDaily={() => void generateDaily()}
        onStartDaily={startDaily}
        onOpenReplay={(id) => void openReplay(id)}
        visualCards={visual}
        onPickVisual={(card) => {
          setNotice(null);
          setVisualCard(card);
        }}
        onOpenClassic={() => {
          setNotice(null);
          setFlow({ name: 'classic' });
        }}
      />
    );
  }

  // Kept mounted while another tab is in front so a run is not torn down by a
  // tab switch (the phone keeps its panes mounted too). Hidden with an inline
  // style so the narrow CSS owns layout; the run page pauses its timer via
  // `active`.
  return (
    <div className="ent-host" style={active ? undefined : { display: 'none' }}>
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
