/**
 * The desktop **git ball**: a small draggable circle that opens the git window.
 *
 * 用户要求（2026-12-09）：「桌面浮球点开浮窗显示」——除了上下文行里那个
 * `⑂ main` 胶囊，桌面上还要有一个常驻的浮球，点它就把浮窗打开（再点收起）。
 *
 * 规则：
 * * 只有当前目录是 git 仓库根目录时才渲染（和 `GitChip` 用同一个 probe，
 *   不是仓库根就没有球，符合「不是 git 项目根目录可以不展示浮窗」）；
 * * 位置可拖动并记在 localStorage；拖动超过阈值后松手不算点击，避免想挪位置
 *   却把窗口切来切去；
 * * 不读任何数据：状态仍然只在浮窗打开时读（懒加载不变）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import { gitErrorKey, gitProbeOpenable } from '../lib/gitPanel';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

// v2: the first build could persist an unclamped (left-edge) position; a new
// key gives every install the intended bottom-right default once.
const FAB_KEY = 'nini.web.gitFab.v2';
const FAB_SIZE = 44;
const DRAG_THRESHOLD = 4;

interface FabPos {
  x: number;
  y: number;
}

function viewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

function defaultPos(): FabPos {
  const { width, height } = viewport();
  return { x: width - FAB_SIZE - 24, y: height - FAB_SIZE - 140 };
}

function clampPos(pos: FabPos): FabPos {
  const { width, height } = viewport();
  return {
    x: Math.min(Math.max(pos.x, 8), Math.max(8, width - FAB_SIZE - 8)),
    y: Math.min(Math.max(pos.y, 8), Math.max(8, height - FAB_SIZE - 8)),
  };
}

/** The remembered position, or `null` when the user never dragged the ball. */
function loadPos(): FabPos | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(FAB_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<FabPos>;
    if (typeof data.x !== 'number' || typeof data.y !== 'number') return null;
    return { x: data.x, y: data.y };
  } catch {
    return null;
  }
}

export function GitFab() {
  useLang();
  const probe = useStore((state) => state.gitProbe);
  const open = useStore((state) => state.gitPanelOpen);
  const status = useStore((state) => state.gitStatus);
  const openGitPanel = useStore((state) => state.openGitPanel);
  const closeGitPanel = useStore((state) => state.closeGitPanel);

  // The first render can happen before the webview reports its real width, so
  // the *default* corner is computed after layout (below); a remembered position
  // is used as-is (clamped) because the user chose it.
  const stored = useRef<FabPos | null>(null);
  const [pos, setPos] = useState<FabPos>(() => {
    stored.current = loadPos();
    return stored.current ? clampPos(stored.current) : defaultPos();
  });
  const [placed, setPlaced] = useState(() => stored.current !== null);
  const movedRef = useRef(0);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    // Until the user drags it, the ball belongs to the bottom-right corner; this
    // runs after layout, when `innerWidth/innerHeight` are real (a first paint
    // inside a webview can report 0 and would otherwise clamp it to the left).
    if (!placed) setPos(clampPos(defaultPos()));
    const onResize = () => setPos((current) => clampPos(current));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [placed]);

  const remember = useCallback((next: FabPos) => {
    setPos(next);
    try {
      window.localStorage.setItem(FAB_KEY, JSON.stringify(next));
    } catch {
      /* a full quota must not break dragging */
    }
  }, []);

  /**
   * Window listeners, not `setPointerCapture`: the desktop shell's WKWebView
   * stops delivering pointermove once the capture leaves the ball, so the ball
   * would stop following the finger/mouse. A move above the threshold marks the
   * gesture as a drag, so releasing does not toggle the window.
   */
  const beginDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const pointer = event.pointerId;
    let last = { x: event.clientX, y: event.clientY };
    let moved = 0;
    const move = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointer) return;
      const dx = moveEvent.clientX - last.x;
      const dy = moveEvent.clientY - last.y;
      moved += Math.abs(dx) + Math.abs(dy);
      last = { x: moveEvent.clientX, y: moveEvent.clientY };
      setPos((current) => clampPos({ x: current.x + dx, y: current.y + dy }));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      // Remember the position (a click persists too — harmless), and record
      // whether this gesture was a drag: the `click` handler below decides
      // whether to toggle, so keyboard activation works as well.
      movedRef.current = moved;
      setPlaced(true);
      setPos((current) => {
        remember(current);
        return current;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // A repository git found but cannot read as a work tree (`~/nini` with
  // core.bare=true) still gets its ball: the panel then says why there is
  // nothing to show instead of the ball silently vanishing.
  if (!gitProbeOpenable(probe)) return null;
  const broken = Boolean(probe && !probe.isRoot && probe.error);
  const branch = probe?.branch || probe?.sha || '';
  const title = broken
    ? t('git.fab.title.broken', { message: t(gitErrorKey(probe?.error ?? '')) })
    : probe?.isWorktree
      ? t('git.fab.title.worktree', { branch })
      : t('git.fab.title', { branch });
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  return (
    <button
      type="button"
      className={open ? 'git-fab is-open' : 'git-fab'}
      style={{ left: pos.x, top: pos.y }}
      data-testid="git-fab"
      data-branch={probe?.branch || undefined}
      data-worktree={probe?.isWorktree ? 'true' : undefined}
      data-broken={broken ? 'true' : undefined}
      title={title}
      aria-label={title}
      aria-expanded={open}
      onPointerDown={beginDrag}
      onClick={() => {
        if (movedRef.current > DRAG_THRESHOLD) {
          movedRef.current = 0;
          return;
        }
        if (open) closeGitPanel();
        else void openGitPanel();
      }}
    >
      <span className="git-fab-glyph" aria-hidden="true">
        {broken ? '⚠' : '⑂'}
      </span>
      {(ahead > 0 || behind > 0) && (
        <span className="git-fab-sync" aria-hidden="true">
          {ahead > 0 ? `↑${ahead}` : ''}
          {behind > 0 ? `↓${behind}` : ''}
        </span>
      )}
    </button>
  );
}
