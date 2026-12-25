/**
 * classic-web-shell — the 对局 SPA entry (interface layer).
 *
 * One bundle, one canvas: reads `?game=&seed=&mode=&difficulty=`, loads that
 * game's spec on demand, drives `classic-session` and draws `classic-render`
 * ops. It never reads or writes storage — every bit of progress travels over
 * `classic.hostbridge/1` to the host (web iframe / RN WebView), which is the
 * single writer of `nini.classic.*`. Built by
 * `apps/web/scripts/build-classic-games.mjs` into `apps/web/public/games/classic/`.
 */
import type { Action, Difficulty, GameSpec, Mode, View } from '../../kernel/types.ts';
import { HOSTBRIDGE_PROTOCOL, isDifficulty, isMode, parseHostMessage } from '../../ports/hostbridge.ts';
import type { GameMessage, LaunchMessage } from '../../ports/hostbridge.ts';
import type { SaveEnvelope } from '../../ports/types.ts';
import { fitViewport, hitTest, render, themeFor, toLogical } from '../../render/index.ts';
import type { DrawOp, HitTarget, HudState } from '../../render/index.ts';
import {
  actSession,
  finishSession,
  pauseSession,
  resumeSession,
  restoreSession,
  saveSession,
  sessionAiMove,
  sessionHint,
  sessionOutcome,
  sessionView,
  startSession,
  tickSession,
  undoSession,
} from '../../session.ts';
import type { Session } from '../../session.ts';
import './style.css';

// --------------------------------------------------------------- game loaders

/** A hit target as the shell hands it to a game (structural, no render import). */
export interface ShellHit {
  kind: string;
  x?: number;
  y?: number;
  index?: number;
  /** cards view: the pile index and the card id the tap landed on. */
  pile?: number;
  id?: string;
}

interface LoadedGame {
  spec: GameSpec<unknown, Action>;
  /** Pointer hit → the game's own `Action` (null when the hit is not a move). */
  hitToAction(hit: ShellHit, state: unknown): Action | null;
}

/**
 * `?game=<id>` → dynamic import. Each game spec lands in its own chunk so the
 * entry bundle stays small and a player downloads only the game they open.
 */
const LOADERS: Record<string, () => Promise<LoadedGame>> = {
  'tic-tac-toe': async () => {
    const m = await import('../../games/board/tic-tac-toe.ts');
    return {
      spec: m.ticTacToe as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.tttHitToAction(hit) as Action | null,
    };
  },
  gomoku: async () => {
    const m = await import('../../games/board/gomoku.ts');
    return {
      spec: m.gomoku as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.gmHitToAction(hit) as Action | null,
    };
  },
  reversi: async () => {
    const m = await import('../../games/board/reversi.ts');
    return {
      spec: m.reversi as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.revHitToAction(hit) as Action | null,
    };
  },
  klondike: async () => {
    const m = await import('../../games/cards/klondike.ts');
    return {
      spec: m.klondike as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.klHitToAction(hit, state as Parameters<typeof m.klHitToAction>[1]) as Action | null,
    };
  },
  memory: async () => {
    const m = await import('../../games/cards/memory.ts');
    return {
      spec: m.memory as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.memHitToAction(hit) as Action | null,
    };
  },
  'twenty-four': async () => {
    const m = await import('../../games/cards/twenty-four.ts');
    return {
      spec: m.twentyFour as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.t24HitToAction(hit) as Action | null,
    };
  },
  minesweeper: async () => {
    const m = await import('../../games/puzzle/minesweeper.ts');
    return {
      spec: m.minesweeper as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.msHitToAction(hit) as Action | null,
    };
  },
  '2048': async () => {
    const m = await import('../../games/puzzle/2048.ts');
    return {
      spec: m.g2048 as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.g2HitToAction(hit) as Action | null,
    };
  },
  sudoku: async () => {
    const m = await import('../../games/puzzle/sudoku.ts');
    return {
      spec: m.sudoku as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.suHitToAction(hit) as Action | null,
    };
  },
  sokoban: async () => {
    const m = await import('../../games/puzzle/sokoban.ts');
    return {
      spec: m.sokoban as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.skHitToAction(hit, state as Parameters<typeof m.skHitToAction>[1]) as Action | null,
    };
  },
  snake: async () => {
    const m = await import('../../games/arcade/snake.ts');
    return {
      spec: m.snake as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.snHitToAction(hit, state as Parameters<typeof m.snHitToAction>[1]) as Action | null,
    };
  },
  'tile-fall': async () => {
    const m = await import('../../games/arcade/tile-fall.ts');
    return {
      spec: m.tileFall as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.tfHitToAction(hit, state as Parameters<typeof m.tfHitToAction>[1]) as Action | null,
    };
  },
  breakout: async () => {
    const m = await import('../../games/arcade/breakout.ts');
    return {
      spec: m.breakout as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.brHitToAction(hit, state as Parameters<typeof m.brHitToAction>[1]) as Action | null,
    };
  },
  pong: async () => {
    const m = await import('../../games/arcade/pong.ts');
    return {
      spec: m.pong as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.pgHitToAction(hit, state as Parameters<typeof m.pgHitToAction>[1]) as Action | null,
    };
  },
  invaders: async () => {
    const m = await import('../../games/arcade/invaders.ts');
    return {
      spec: m.invaders as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.ivHitToAction(hit, state as Parameters<typeof m.ivHitToAction>[1]) as Action | null,
    };
  },
  'word-guess': async () => {
    const m = await import('../../games/word/word-guess.ts');
    return {
      spec: m.wordGuess as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.wgHitToAction(hit) as Action | null,
    };
  },
  'rock-paper-scissors': async () => {
    const m = await import('../../games/casual/rock-paper-scissors.ts');
    return {
      spec: m.rockPaperScissors as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.rpsHitToAction(hit) as Action | null,
    };
  },
  'nine-mens-morris': async () => {
    const m = await import('../../games/board/nine-mens-morris.ts');
    return {
      spec: m.nineMensMorris as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.nmmHitToAction(hit, state as Parameters<typeof m.nmmHitToAction>[1]) as Action | null,
    };
  },
  checkers: async () => {
    const m = await import('../../games/board/checkers.ts');
    return {
      spec: m.checkers as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.ckHitToAction(hit, state as Parameters<typeof m.ckHitToAction>[1]) as Action | null,
    };
  },
  'dots-and-boxes': async () => {
    const m = await import('../../games/board/dots-and-boxes.ts');
    return {
      spec: m.dotsAndBoxes as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.dbHitToAction(hit, state as Parameters<typeof m.dbHitToAction>[1]) as Action | null,
    };
  },
  nim: async () => {
    const m = await import('../../games/board/nim.ts');
    return {
      spec: m.nim as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit, state) =>
        m.nimHitToAction(hit, state as Parameters<typeof m.nimHitToAction>[1]) as Action | null,
    };
  },
  hex: async () => {
    const m = await import('../../games/board/hex.ts');
    return {
      spec: m.hex as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.hexHitToAction(hit) as Action | null,
    };
  },
  'connect-four': async () => {
    const m = await import('../../games/board/connect-four.ts');
    return {
      spec: m.connectFour as unknown as GameSpec<unknown, Action>,
      hitToAction: (hit) => m.c4HitToAction(hit) as Action | null,
    };
  },
};

// ------------------------------------------------------------------ settings

/**
 * The logical (game) coordinate space is the CSS-pixel viewport (see `resize`),
 * so 1 logical unit = 1 CSS px on a phone. On a wide screen (the web shell on a
 * desktop) the logical width is capped here and the render scale takes over,
 * so the board never grows past a sane size.
 */
const MAX_LOGICAL_W = 520;
/** Fixed step for real-time games (ticks per second = 1000 / STEP_MS). */
const STEP_MS = 16;
const AI_DELAY_MS = 120;
const TOAST_MS = 2200;

interface Launch {
  game: string;
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
}

function readLaunch(): Launch {
  const q = new URLSearchParams(location.search);
  const game = (q.get('game') ?? '').trim() || 'tic-tac-toe';
  const raw = q.get('seed');
  const seedRaw = raw === null || raw === '' ? NaN : Number(raw);
  const seed = Number.isInteger(seedRaw) ? seedRaw >>> 0 : Date.now() >>> 0;
  const modeRaw = q.get('mode');
  const mode: Mode = isMode(modeRaw) ? modeRaw : 'vs-ai';
  const diffRaw = Number(q.get('difficulty'));
  const difficulty: Difficulty = isDifficulty(diffRaw) ? diffRaw : 2;
  return { game, seed, mode, difficulty };
}

// --------------------------------------------------------------------- state

const canvas = document.getElementById('board') as HTMLCanvasElement;
const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
const params = readLaunch();

let loaded: LoadedGame | null = null;
let session: Session<unknown> | null = null;
let errorText = '';
let tickable = false;
let dirty = true;
let ops: DrawOp[] = [];
let logical = { w: 360, h: 640 };
let viewW = 1;
let viewH = 1;
let dpr = 1;
let paintedSecond = -1;
let toast: { text: string; until: number } | null = null;
let aiTimer = 0;

const clock = { now: (): number => Date.now() };

// ------------------------------------------------------------- host channel

function hostOrigins(): string[] {
  const out: string[] = [];
  if (location.origin && location.origin !== 'null') out.push(location.origin);
  if (document.referrer) {
    try {
      const origin = new URL(document.referrer).origin;
      if (!out.includes(origin)) out.push(origin);
    } catch {
      /* a malformed referrer simply adds nothing */
    }
  }
  // React Native's WebView delivers messages with an empty origin.
  const rn = (window as unknown as { ReactNativeWebView?: { postMessage?: (t: string) => void } })
    .ReactNativeWebView;
  if (rn && !out.includes('')) out.push('');
  return out;
}

function post(msg: GameMessage): void {
  const rn = (window as unknown as { ReactNativeWebView?: { postMessage?: (t: string) => void } })
    .ReactNativeWebView;
  try {
    if (rn && typeof rn.postMessage === 'function') {
      rn.postMessage(JSON.stringify(msg));
      return;
    }
    if (window.parent && window.parent !== window) {
      const origin = document.referrer ? new URL(document.referrer).origin : '*';
      window.parent.postMessage(msg, origin);
    }
  } catch {
    /* the host channel is best-effort: a standalone page still plays */
  }
}

// ------------------------------------------------------------------ session

function endGame(): void {
  if (!loaded || !session || !session.finished) return;
  const finished = finishSession(loaded.spec, session, { now: clock.now() });
  session = finished.session;
  if (!finished.result) return;
  post({ protocol: HOSTBRIDGE_PROTOCOL, type: 'finish', result: finished.result });
  const text =
    finished.result.outcome.result === 'win'
      ? '胜利！'
      : finished.result.outcome.result === 'lose'
        ? '惜败'
        : '和棋';
  showToast(text);
}

function sendSave(): void {
  if (!loaded || !session || session.finished) return;
  post({ protocol: HOSTBRIDGE_PROTOCOL, type: 'save', envelope: saveSession(session, clock.now()) });
}

function scheduleAi(): void {
  if (!loaded || !session || session.mode !== 'vs-ai' || session.finished) return;
  window.clearTimeout(aiTimer);
  aiTimer = window.setTimeout(() => {
    if (!loaded || !session || session.finished || session.paused) return;
    const before = session;
    const reply = sessionAiMove(loaded.spec, session, session.seed);
    if (reply === null || session !== before) return;
    apply(reply);
  }, AI_DELAY_MS);
}

function begin(p: Launch, resume: SaveEnvelope | null = null): void {
  if (!loaded) return;
  window.clearTimeout(aiTimer);
  let next: Session<unknown> | null = null;
  if (resume) next = restoreSession(loaded.spec, resume, clock.now());
  if (!next) {
    next = startSession(loaded.spec, {
      seed: p.seed,
      mode: p.mode,
      difficulty: p.difficulty,
      now: clock.now(),
    });
  }
  session = next;
  dirty = true;
  post({
    protocol: HOSTBRIDGE_PROTOCOL,
    type: 'hello',
    gameId: loaded.spec.meta.id,
    version: loaded.spec.meta.version,
  });
  if (session.finished) {
    endGame();
  } else {
    sendSave();
    scheduleAi();
  }
}

function apply(action: Action): void {
  if (!loaded || !session || session.finished || session.paused) return;
  const step = actSession(loaded.spec, session, action);
  if (step.invalid) return;
  session = step.session;
  dirty = true;
  if (session.finished) endGame();
  else {
    sendSave();
    scheduleAi();
  }
}

function showToast(text: string): void {
  toast = { text, until: clock.now() + TOAST_MS };
  dirty = true;
}

function shareText(): string {
  if (!loaded || !session) return '';
  const outcome = sessionOutcome(loaded.spec, session);
  const verdict = outcome === null ? '进行中' : outcome.result === 'win' ? '胜利' : outcome.result === 'lose' ? '惜败' : '和棋';
  return `${loaded.spec.meta.titleZh} · ${verdict} · ${session.moveCount} 步 · 经典 100`;
}

function command(name: string): void {
  if (!loaded || !session) return;
  switch (name) {
    case 'pause':
      session = pauseSession(session);
      break;
    case 'resume':
      session = resumeSession(session);
      break;
    case 'undo':
      session = undoSession(session);
      sendSave();
      break;
    case 'restart':
      begin(params);
      return;
    case 'hint': {
      const hint = sessionHint(loaded.spec, session);
      if (hint) apply(hint);
      return;
    }
    case 'share': {
      const text = shareText();
      const nav = navigator as Navigator & { clipboard?: { writeText(t: string): Promise<void> } };
      if (nav.clipboard && typeof nav.clipboard.writeText === 'function') {
        void nav.clipboard.writeText(text).then(
          () => showToast('成绩已复制'),
          () => showToast(text),
        );
      } else {
        showToast(text);
      }
      break;
    }
    case 'exit':
      post({ protocol: HOSTBRIDGE_PROTOCOL, type: 'exit' });
      break;
    default:
      return;
  }
  dirty = true;
}

// ------------------------------------------------------------------ drawing

function resize(): void {
  viewW = Math.max(1, document.documentElement.clientWidth || window.innerWidth);
  viewH = Math.max(1, document.documentElement.clientHeight || window.innerHeight);
  // dpr is capped at 2: at 3 a 393×852 iPhone gets a 1179×2556 backing store
  // that is repainted in full for every frame (the "很卡" report).
  dpr = Math.min(2, window.devicePixelRatio || 1);
  // The logical space is the viewport itself (no fixed 360×640 box that got
  // letterboxed inside the WebView); a wide screen caps the logical width and
  // lets fitViewport's scale carry the rest.
  const unit = Math.max(1, viewW / MAX_LOGICAL_W);
  logical = { w: viewW / unit, h: viewH / unit };
  canvas.width = Math.round(viewW * dpr);
  canvas.height = Math.round(viewH * dpr);
  dirty = true;
}

function roundRect(x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawOps(list: readonly DrawOp[]): void {
  for (const op of list) {
    if (op.kind === 'rect') {
      ctx.globalAlpha = op.alpha ?? 1;
      roundRect(op.x, op.y, op.w, op.h, op.radius ?? 0);
      if (op.fill) {
        ctx.fillStyle = op.fill;
        ctx.fill();
      }
      if (op.stroke) {
        ctx.strokeStyle = op.stroke;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    } else if (op.kind === 'text') {
      ctx.fillStyle = op.color ?? '#ffffff';
      ctx.font = `${op.weight ?? 'normal'} ${op.size}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = op.align ?? 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(op.text, op.x, op.y);
      ctx.textAlign = 'left';
    } else if (op.kind === 'circle') {
      ctx.beginPath();
      ctx.arc(op.cx, op.cy, op.r, 0, Math.PI * 2);
      if (op.fill) {
        ctx.fillStyle = op.fill;
        ctx.fill();
      }
      if (op.stroke) {
        ctx.strokeStyle = op.stroke;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    } else if (op.kind === 'line') {
      ctx.beginPath();
      ctx.moveTo(op.x1, op.y1);
      ctx.lineTo(op.x2, op.y2);
      ctx.strokeStyle = op.color;
      ctx.lineWidth = op.width ?? 1;
      ctx.stroke();
    } else if (op.kind === 'polyline') {
      if (op.points.length === 0) continue;
      ctx.beginPath();
      ctx.moveTo(op.points[0].x, op.points[0].y);
      for (let i = 1; i < op.points.length; i += 1) ctx.lineTo(op.points[i].x, op.points[i].y);
      ctx.strokeStyle = op.color;
      ctx.lineWidth = op.width ?? 1;
      ctx.stroke();
    }
  }
}

function elapsedText(): string {
  if (!session) return '';
  const s = Math.max(0, Math.floor((clock.now() - session.startedAt) / 1000));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function paint(): void {
  dirty = false;
  let view: View;
  let hud: HudState;
  const family = loaded?.spec.meta.family ?? 'board';
  if (loaded && session) {
    view = sessionView(loaded.spec, session);
    hud = {
      title: loaded.spec.meta.titleZh,
      paused: session.paused,
      canUndo: session.undo.length > 0 && !session.finished,
      canHint: typeof loaded.spec.hint === 'function',
      score: sessionOutcome(loaded.spec, session)?.score,
      timeText: elapsedText(),
    };
    paintedSecond = Math.floor(clock.now() / 1000);
  } else {
    view = { kind: 'text', lines: [{ text: errorText || '加载中…' }], keyboard: 'none' };
    hud = { title: '经典 100', paused: false, canUndo: false, canHint: false };
  }
  ops = render(view, { width: logical.w, height: logical.h, family, hud });
  const palette = themeFor(family);
  if (toast && toast.until > clock.now()) {
    const w = logical.w - 32;
    ops.push({ kind: 'rect', x: 16, y: logical.h - 62, w, h: 40, fill: palette.panel, stroke: palette.gridLine, radius: 10 });
    ops.push({ kind: 'text', x: logical.w / 2, y: logical.h - 42, text: toast.text, size: 16, color: palette.text, align: 'center', weight: 'bold' });
  } else if (toast) {
    toast = null;
  }

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const fit = fitViewport(logical.w, logical.h, viewW, viewH);
  ctx.setTransform(dpr * fit.scale, 0, 0, dpr * fit.scale, dpr * fit.offsetX, dpr * fit.offsetY);
  drawOps(ops);
}

// -------------------------------------------------------------------- input

function onPointer(ev: PointerEvent): void {
  const rect = canvas.getBoundingClientRect();
  const p = toLogical(logical.w, logical.h, viewW, viewH, ev.clientX - rect.left, ev.clientY - rect.top);
  const hit = hitTest(ops, p.x, p.y);
  if (!hit) return;
  if (hit.target.kind === 'hud') {
    ev.preventDefault();
    command(hit.target.command);
    return;
  }
  if (!loaded || !session) return;
  ev.preventDefault();
  const action = loaded.hitToAction(hit.target as HitTarget & ShellHit, session.state);
  if (action) apply(action);
}

function onMessage(ev: MessageEvent): void {
  const msg = parseHostMessage(ev.data, ev.origin, hostOrigins());
  if (!msg) return;
  if (msg.type === 'command') {
    command(msg.command);
    return;
  }
  void launch(msg);
}

async function launch(msg: LaunchMessage): Promise<void> {
  await loadGame(msg.gameId);
  if (!loaded) return;
  params.game = msg.gameId;
  params.seed = msg.seed;
  params.mode = msg.mode;
  params.difficulty = msg.difficulty;
  begin(params, msg.resume ?? null);
}

// --------------------------------------------------------------------- boot

async function loadGame(id: string): Promise<void> {
  const loader = LOADERS[id];
  if (!loader) {
    loaded = null;
    errorText = `未知游戏：${id}`;
    dirty = true;
    return;
  }
  loaded = await loader();
  const probe = loaded.spec.reduce(
    loaded.spec.create(params.seed, { mode: params.mode, difficulty: params.difficulty }),
    { kind: 'tick', tick: 1 },
    { tick: 1 },
  );
  tickable = probe.invalid !== true;
  dirty = true;
}

let lastFrame = 0;
function frame(t: number): void {
  const dt = lastFrame === 0 ? 0 : Math.min(100, Math.max(0, t - lastFrame));
  lastFrame = t;
  if (loaded && session && tickable && dt > 0 && !session.paused && !session.finished) {
    const before = session;
    const ticked = tickSession(loaded.spec, session, dt, STEP_MS);
    session = ticked.session;
    if (ticked.ticks.length > 0 || session !== before) dirty = true;
    if (session.finished) endGame();
  }
  // The HUD clock changes once a second: repaint on the second boundary only
  // (the paused screen used to force a full repaint every frame for this).
  if (session && !session.finished && Math.floor(clock.now() / 1000) !== paintedSecond) dirty = true;
  if (toast) dirty = true;
  if (dirty) paint();
  window.requestAnimationFrame(frame);
}

async function boot(): Promise<void> {
  resize();
  window.addEventListener('resize', resize);
  canvas.addEventListener('pointerdown', onPointer);
  window.addEventListener('message', onMessage);
  window.requestAnimationFrame(frame);
  await loadGame(params.game);
  if (loaded) begin(params);
  else paint();
}

void boot();
