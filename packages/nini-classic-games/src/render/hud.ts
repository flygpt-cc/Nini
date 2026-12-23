import type { HostCommands } from '../ports/types.ts';
import type { Palette } from './theme.ts';
import { HUD_HEIGHT } from './types.ts';
import type { DrawOp, HudState, Rect } from './types.ts';

export type HudCommand = keyof HostCommands;

export interface HudButton {
  command: HudCommand;
  label: string;
  rect: Rect;
}

/** Which HUD buttons are shown, right-to-left: pause/resume, undo?, hint?, restart, share, exit. */
export function hudButtons(width: number, hud: HudState): HudButton[] {
  const cmds: Array<{ command: HudCommand; label: string }> = [
    { command: hud.paused ? 'resume' : 'pause', label: hud.paused ? '继续' : '暂停' },
  ];
  if (hud.canUndo) cmds.push({ command: 'undo', label: '撤销' });
  if (hud.canHint) cmds.push({ command: 'hint', label: '提示' });
  cmds.push({ command: 'restart', label: '重开' }, { command: 'share', label: '分享' }, { command: 'exit', label: '退出' });
  const bw = 44;
  const gap = 4;
  const y = 6;
  const h = HUD_HEIGHT - 12;
  const buttons: HudButton[] = [];
  cmds.forEach((c, i) => {
    const x = width - 6 - bw - i * (bw + gap);
    buttons.push({ command: c.command, label: c.label, rect: { x, y, w: bw, h } });
  });
  return buttons;
}

/** The HUD strip: title on the left, score/time, buttons on the right. */
export function renderHud(width: number, hud: HudState, palette: Palette): DrawOp[] {
  const ops: DrawOp[] = [
    { kind: 'rect', x: 0, y: 0, w: width, h: HUD_HEIGHT, fill: palette.panel },
    { kind: 'text', x: 8, y: HUD_HEIGHT / 2, text: hud.title, size: 14, color: palette.text, align: 'left', weight: 'bold' },
  ];
  const right = hudButtons(width, hud);
  const rightEdge = right.length > 0 ? Math.min(...right.map((b) => b.rect.x)) : width;
  if (hud.timeText) {
    ops.push({ kind: 'text', x: rightEdge - 8, y: HUD_HEIGHT / 2, text: hud.timeText, size: 12, color: palette.textDim, align: 'right' });
  }
  if (hud.score !== undefined) {
    ops.push({
      kind: 'text',
      x: rightEdge - 8 - (hud.timeText ? 48 : 0),
      y: HUD_HEIGHT / 2,
      text: String(hud.score),
      size: 13,
      color: palette.accent,
      align: 'right',
      weight: 'bold',
    });
  }
  for (const b of right) {
    ops.push({ kind: 'rect', ...b.rect, fill: palette.panelAlt, radius: 6, hit: { kind: 'hud', command: b.command } });
    ops.push({
      kind: 'text',
      x: b.rect.x + b.rect.w / 2,
      y: b.rect.y + b.rect.h / 2,
      text: b.label,
      size: 11,
      color: palette.text,
      align: 'center',
    });
  }
  return ops;
}
