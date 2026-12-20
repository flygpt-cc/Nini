/**
 * NGE visual games in the unified entertainment catalogue (design §6.3,
 * manifest `app.entertainment`).
 *
 * The eight existing `nini.game/1` text packs stay untouched (`kind: 'text'`);
 * this module adds `kind: 'visual'` cards backed by NGE `.ngepack` entries and
 * the `nini.hostbridge/1` launch message. The launch helper is a host bridge
 * call when a host is available (Web iframe/parent) and an honest placeholder
 * otherwise (no runtime embedded yet on device) — both are pure and testable
 * without a device.
 */

import type { CardKind } from './catalog';

export type VisualPlatform = 'pico' | 'ios' | 'android' | 'web' | 'desktop';
export type VisualLaunchMode = 'play' | 'room' | 'spectate';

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
];

const PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PLATFORMS: readonly VisualPlatform[] = ['pico', 'ios', 'android', 'web', 'desktop'];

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
