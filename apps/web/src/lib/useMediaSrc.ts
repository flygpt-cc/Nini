/**
 * React 绑定：把 `mediaToken` 的纯逻辑接到组件上（签 → 续 → 失败降级）。
 *
 * 三件事必须一起做对，否则「看起来安全」：
 *
 *  1. **打开前先签**：没有令牌时组件收到 `null`（画「准备中」，不是坏图），
 *     签完才出现 `<img>`/`<audio>`/`<video>`；
 *  2. **过期前续**：定时器在 `renewAt()` 醒来再签一次，旧令牌仍然有效到它自己的
 *     过期时间 —— 正在播放的元素手里那个 URL 不会被换掉；
 *  3. **失败有话说**：签不出来时 phase 变 `reauthorize`，UI 写「此文件需要重新授权」。
 *
 * `MediaOrigin` 的三种来源各归各：`demo` 是本地 `data:` URL（不需要令牌），
 * `direct` 才签，`null`（中继）根本没有字节通道。
 *
 * phase 不做成 state：它完全由「共享授权表 + 现在几点」决定，多一份 state 就会
 * 多一种和真相不一致的时机。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import type { MediaOrigin } from './mediaRuntime';
import {
  MediaTokenSession,
  authPhaseFor,
  demoUrlFor,
  dueRenewalScopes,
  mintMediaToken,
  tokenScopeFor,
  type MediaAuthPhase,
} from './mediaToken';

/** 全页共享的授权表：两张卡片打开同一个目录时共用一个令牌。 */
export const mediaTokenSession = new MediaTokenSession();

const MAX_TIMER_MS = 240_000;
const MIN_TIMER_MS = 1_000;

export interface MediaSrcState {
  /** 每个 `path` 当前的字节 URL；`null` = 还没有可用令牌（或没有字节通道）。 */
  srcs: Record<string, string | null>;
  /** `pending` 只在第一次签时出现；`reauthorize` 是唯一需要用户看见的失败。 */
  phase: MediaAuthPhase;
  /** 立即重试：清掉「签不出来」的标记并再签一次（播放器 error / stalled 用）。 */
  refresh(): void;
}

function uniqueSorted(paths: readonly string[]): string[] {
  return [...new Set(paths)].sort();
}

/**
 * 一批路径的字节 URL。
 *
 * `version` 是「表变了」的信号：签完 / 续完 / 重试都推进它，渲染时再从共享的
 * session 里把 URL 重新算一遍 —— 组件永远拿到同一个来源的答案。
 */
export function useMediaSrcs(origin: MediaOrigin | null, paths: readonly string[]): MediaSrcState {
  const [version, setVersion] = useState(0);
  const list = useMemo(() => uniqueSorted(paths), [paths]);
  const key = useMemo(() => list.join('\n'), [list]);
  const scopes = useMemo(() => list.map((path) => tokenScopeFor(path)), [list]);

  const retry = useCallback(() => {
    for (const scope of scopes) {
      if (scope) mediaTokenSession.clearRefusal(scope);
    }
    setVersion((value) => value + 1);
  }, [scopes]);

  useEffect(() => {
    if (!origin || origin.mode !== 'direct') return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const session = mediaTokenSession;
    const bump = () => setVersion((value) => value + 1);

    const schedule = () => {
      const at = session.nextRenewalAt(Date.now());
      if (at === null) return;
      const delay = Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, at - Date.now()));
      timer = setTimeout(() => {
        if (live) bump();
      }, delay);
    };

    const now = Date.now();
    session.prune(now);
    const wanted = [...new Set(scopes.filter((scope): scope is string => Boolean(scope)))];
    // A refused scope is not retried on every render — only `retry()` clears it.
    const due = wanted.filter(
      (scope) => !session.isRefused(scope) && session.needsMint(scope, now),
    );

    // T1024：后台标签页被冻结时定时器不会跑，`renewAt` 到点也醒不过来；恢复可见
    // 时立刻按同一把尺子量一次，到期就续签（不换正在播的 URL —— `usePinnedSrc`
    // 钉住旧 URL，续签成功只让 `srcs` 有新的可用 URL）。没有这一步的话，播放器
    // 要等到下一次 `error` 才去换 URL，用户会看到一帧级重载。
    const onVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
      if (dueRenewalScopes(session, wanted, Date.now()).length > 0) bump();
    };
    document.addEventListener('visibilitychange', onVisibility);

    if (due.length === 0) {
      schedule();
      return () => {
        live = false;
        document.removeEventListener('visibilitychange', onVisibility);
        if (timer) clearTimeout(timer);
      };
    }

    const baseUrl = origin.baseUrl;
    const bearer = origin.token;
    void Promise.all(
      due.map(async (scope) => {
        // One request per scope; the server signs a prefix, so every path in
        // that directory is covered by it.
        const sample = list.find((path) => tokenScopeFor(path) === scope) ?? scope;
        const result = await mintMediaToken(fetch, baseUrl, bearer, sample, Date.now());
        if (!live) return;
        if ('grant' in result) session.absorb(result.grant);
        else if (result.failure === 'reauthorize') session.refuse(scope);
      }),
    ).then(() => {
      if (!live) return;
      bump();
      schedule();
    });

    return () => {
      live = false;
      document.removeEventListener('visibilitychange', onVisibility);
      if (timer) clearTimeout(timer);
    };
  }, [origin, key, scopes, version, list]);

  const now = Date.now();
  const direct = origin !== null && origin.mode === 'direct' ? origin : null;
  const srcs: Record<string, string | null> = {};
  for (const path of list) {
    if (direct) srcs[path] = mediaTokenSession.srcFor(direct.baseUrl, path, now);
    else if (origin) srcs[path] = demoUrlFor(path);
    else srcs[path] = null;
  }
  const first = list[0] ?? '';
  const phase: MediaAuthPhase = !origin
    ? 'pending'
    : !direct
      ? 'ready'
      : authPhaseFor(mediaTokenSession, first, now);
  return { srcs, phase, refresh: retry };
}

/** 单条路径的便捷版（分镜也可以一次传一批）。 */
export function useMediaSrc(origin: MediaOrigin | null, path: string): MediaSrcState {
  const paths = useMemo(() => [path], [path]);
  return useMediaSrcs(origin, paths);
}

/**
 * 元素级 URL：第一次拿到就**钉住**。
 *
 * 续签拿到的是一条新 URL，但正在播的元素不能被换掉 —— 换 `src` 会让浏览器从头
 * 加载（用户听见的是「断了重来」）。所以元素一直用钉住的那条；只有它真的需要
 * 新字节（`error` / `stalled` / 用户拖动到未缓冲区间）时，播放器调 `release()`
 * 换成最新的那条，并把 `currentTime` 带过去（§41.8「续期」）。
 */
export function usePinnedSrc(live: string | null): {
  src: string | null;
  release(): void;
} {
  const [pinned, setPinned] = useState<string | null>(null);
  useEffect(() => {
    if (!pinned && live) setPinned(live);
  }, [live, pinned]);
  const release = useCallback(() => setPinned(null), []);
  return { src: pinned ?? live, release };
}
