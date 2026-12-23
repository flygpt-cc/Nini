/**
 * NGE visual games in the unified entertainment catalogue (design §6.3,
 * manifest `app.entertainment`).
 *
 * The eight existing `nini.game/1` text packs stay untouched (`kind: 'text'`);
 * this module adds `kind: 'visual'` cards backed by NGE `.ngepack` entries and
 * the `nini.hostbridge/1` launch message. The launch helper is a host bridge
 * call when a host is available (Web iframe/parent) and an honest placeholder
 * otherwise — both are pure and testable without a device.
 *
 * T1349: on device the games run in the hosted NGE web player inside a
 * WebView. `visualGameUrl` builds the standalone player URL (`?pack=…&mode=…`)
 * for cards that have a web-capable platform; PICO/desktop-only cards return
 * `null` so the caller can say so instead of silently doing nothing.
 */

import type { CardKind } from './catalog';

export type VisualPlatform = 'pico' | 'ios' | 'android' | 'web' | 'desktop';
export type VisualLaunchMode = 'play' | 'room' | 'spectate';
/** Player aspect: every NGE card is landscape (T1377); the value is kept for
 * backward compatibility with callers that still read `visualOrientation`. */
export type VisualOrientation = 'landscape' | 'portrait';

export interface VisualGameCard {
  /** Catalogue key (`nge:<packId>`), never collides with a text pack id. */
  id: string;
  packId: string;
  kind: Extract<CardKind, 'visual'>;
  title: string;
  oneLiner: string;
  gameFormat: 'nge.pack/1';
  version: string;
  platforms: VisualPlatform[];
  packHash: string;
  entry: VisualLaunchMode;
  /** Optional; omitted cards are `'landscape'` (the original T1342 player). */
  orientation?: VisualOrientation;
}

export interface VisualLaunchMessage {
  t: 'host.launch';
  packId: string;
  mode: VisualLaunchMode;
  platform?: VisualPlatform;
  roomCode?: string;
}

export interface VisualHostLike {
  postMessage?: (message: VisualLaunchMessage, targetOrigin: string) => void;
}

export interface VisualLaunchResult {
  kind: 'bridge' | 'placeholder';
  message: VisualLaunchMessage;
  reason?: 'invalid' | 'no-host' | 'host-error';
}

export const VISUAL_CARDS: readonly VisualGameCard[] = [
  {
    id: 'nge:com.nini.demo.blocks',
    packId: 'com.nini.demo.blocks',
    kind: 'visual',
    title: '方块演示（2D）',
    oneLiner: 'NGE 2D 数据驱动演示包',
    gameFormat: 'nge.pack/1',
    version: '1.0.0',
    platforms: ['pico', 'ios', 'android', 'web', 'desktop'],
    packHash: '0be84f431cc582d83df7d09ba0cddadfc4f3614fd4066730da46f8d05bc50cec',
    entry: 'play',
  },
  {
    id: 'nge:com.nini.demo.vr-screen',
    packId: 'com.nini.demo.vr-screen',
    kind: 'visual',
    title: 'VR 虚拟大屏',
    oneLiner: '世界空间 2D 面板演示（PICO / 桌面）',
    gameFormat: 'nge.pack/1',
    version: '1.0.0',
    platforms: ['pico', 'desktop'],
    packHash: '08639cb8619e6ed8c7715072f0adfc7df54fb57727c9caa9264359a25616df8b',
    entry: 'play',
  },
  {
    id: 'nge:com.nini.game.zhaoyun-rescue',
    packId: 'com.nini.game.zhaoyun-rescue',
    kind: 'visual',
    title: '常山赵子龙·单骑救主',
    oneLiner: '长坂坡横版动作闯关 · Hard Techno 音效',
    gameFormat: 'nge.pack/1',
    version: '1.0.0',
    platforms: ['pico', 'desktop', 'web', 'ios', 'android'],
    packHash: '8102b5b3b9d98ff0bd4b529c84d1a197abce662b455a65a5649fdc28894ed13d',
    entry: 'play',
    orientation: 'landscape',
  },
  {
    id: 'nge:com.nini.game.copper-bay',
    packId: 'com.nini.game.copper-bay',
    kind: 'visual',
    title: 'Copper Bay · 铜湾坦克战',
    oneLiner: '5v5 团队死斗 · 3D 坦克大战',
    gameFormat: 'nge.pack/1',
    version: '1.0.0',
    platforms: ['pico', 'desktop', 'web', 'ios', 'android'],
    packHash: 'e61ff7bfe5da6bbf67030462ef3a0c575c36d66e61f6d0047317d9f4450d18b2',
    entry: 'play',
    orientation: 'landscape',
  },
];

const PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PLATFORMS: readonly VisualPlatform[] = ['pico', 'ios', 'android', 'web', 'desktop'];

/** Hosted standalone NGE web player (T1349). */
export const NGE_WEB_BASE = 'https://nini.flygpt.cc/games/nge/web/index.html';

/**
 * Static share pages that carry the Open Graph card (title / description /
 * image) and open the game full-screen in an iframe (T1353). Only the two
 * web-runnable NGE packs have one; `com.nini.demo.vr-screen` is PICO / desktop
 * only and has no H5 share page.
 */
export const NGE_SHARE_BASE = 'https://nini.flygpt.cc/game';
export const VISUAL_SHARE_PAGES: Readonly<Record<string, string>> = {
  'com.nini.demo.blocks': 'blocks.html',
  'com.nini.game.zhaoyun-rescue': 'zhaoyun.html',
  'com.nini.game.copper-bay': 'tank.html',
};

/**
 * Platforms whose player is the web runtime. Native iOS/Android run the same
 * player inside the app's WebView, so they count as web-runnable too.
 */
const WEB_RUNNABLE: readonly VisualPlatform[] = ['web', 'ios', 'android'];

/**
 * Standalone player URL for a card, or `null` when the card cannot run on the
 * mobile web runtime (e.g. `com.nini.demo.vr-screen`, PICO / desktop only).
 *
 * The player (`main.gd`) reads `pack` and `mode` from the URL query and starts
 * the pack itself — no iframe host and no postMessage. `packId` is encoded so
 * a caller-supplied base can never be turned into a second query parameter.
 */
export function visualGameUrl(
  card: VisualGameCard,
  options: { baseUrl?: string; mode?: VisualLaunchMode } = {},
): string | null {
  if (!card.platforms.some((platform) => WEB_RUNNABLE.includes(platform))) return null;
  if (!PACK_ID_RE.test(card.packId)) return null;
  const base = options.baseUrl ?? NGE_WEB_BASE;
  const mode = options.mode ?? card.entry;
  const query = `pack=${encodeURIComponent(card.packId)}&mode=${encodeURIComponent(mode)}`;
  return `${base}${base.includes('?') ? '&' : '?'}${query}`;
}

/**
 * Shareable H5 page URL for a card (T1353). Known web-runnable games map to
 * their static share page (`/game/<slug>.html`, which carries the Open Graph
 * card and embeds the runtime iframe); any other card falls back to the
 * standalone runtime URL (`visualGameUrl`), or `null` when it cannot run on
 * the web runtime. An unsafe pack id never produces a URL.
 */
export function visualShareUrl(
  card: VisualGameCard,
  options: { baseUrl?: string; fallbackBaseUrl?: string; mode?: VisualLaunchMode } = {},
): string | null {
  if (!PACK_ID_RE.test(card.packId)) return null;
  const slug = VISUAL_SHARE_PAGES[card.packId];
  if (slug) {
    const rawBase = (options.baseUrl ?? NGE_SHARE_BASE).trim();
    const base = rawBase.replace(/\/+$/, '') || NGE_SHARE_BASE;
    return `${base}/${slug}`;
  }
  return visualGameUrl(card, { baseUrl: options.fallbackBaseUrl, mode: options.mode });
}

/** Cards without an explicit orientation are landscape (T1342 behaviour). */
export function visualOrientation(card: VisualGameCard): VisualOrientation {
  return card.orientation ?? 'landscape';
}

export function visualCards(): VisualGameCard[] {
  return VISUAL_CARDS.map((card) => ({ ...card, platforms: [...card.platforms] }));
}

export function visualCard(id: string): VisualGameCard | undefined {
  return VISUAL_CARDS.find((card) => card.id === id || card.packId === id);
}

export function isVisualCardId(id: string): boolean {
  return id.startsWith('nge:');
}

export function visualLaunchMessage(
  card: VisualGameCard,
  options: { mode?: VisualLaunchMode; platform?: VisualPlatform; roomCode?: string } = {},
): VisualLaunchMessage {
  const message: VisualLaunchMessage = {
    t: 'host.launch',
    packId: card.packId,
    mode: options.mode ?? card.entry,
  };
  if (options.platform) message.platform = options.platform;
  if (options.roomCode) message.roomCode = options.roomCode;
  return message;
}

/** Structural parity with `nini.hostbridge/1` `host.launch` validation. */
export function validateVisualLaunchMessage(message: VisualLaunchMessage): {
  ok: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  if (message.t !== 'host.launch') issues.push('t must be host.launch');
  if (typeof message.packId !== 'string' || !PACK_ID_RE.test(message.packId)) {
    issues.push('packId must be a valid pack id');
  }
  if (!['play', 'room', 'spectate'].includes(message.mode)) {
    issues.push('mode must be play|room|spectate');
  }
  if (message.platform !== undefined && !PLATFORMS.includes(message.platform)) {
    issues.push('platform must be pico|ios|android|web|desktop');
  }
  if (message.roomCode !== undefined && !/^\d{6}$/.test(message.roomCode)) {
    issues.push('roomCode must be 6 digits');
  }
  if (message.mode === 'room' && message.roomCode === undefined) {
    issues.push('room mode needs a roomCode');
  }
  return { ok: issues.length === 0, issues };
}

export function launchVisualCard(
  card: VisualGameCard,
  host?: VisualHostLike,
  options: { mode?: VisualLaunchMode; platform?: VisualPlatform; roomCode?: string } = {},
): VisualLaunchResult {
  const message = visualLaunchMessage(card, options);
  if (!validateVisualLaunchMessage(message).ok) {
    return { kind: 'placeholder', message, reason: 'invalid' };
  }
  if (host && typeof host.postMessage === 'function') {
    try {
      host.postMessage(message, '*');
      return { kind: 'bridge', message };
    } catch {
      return { kind: 'placeholder', message, reason: 'host-error' };
    }
  }
  return { kind: 'placeholder', message, reason: 'no-host' };
}
