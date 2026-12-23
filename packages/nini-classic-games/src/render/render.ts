import type { View } from '../kernel/types.ts';
import { renderBoard, renderCards, renderFree, renderGrid, renderText } from './boards.ts';
import { renderHud } from './hud.ts';
import { contains, playfield } from './layout.ts';
import { themeFor } from './theme.ts';
import type { Palette } from './theme.ts';
import type { DrawOp, HitTarget, RenderOptions } from './types.ts';
import { HUD_HEIGHT } from './types.ts';

/** Render a view + HUD into plain draw ops. Deterministic: same input → same ops. */
export function render(view: View, opts: RenderOptions): DrawOp[] {
  const palette = themeFor(opts.family);
  const ops: DrawOp[] = [{ kind: 'rect', x: 0, y: 0, w: opts.width, h: opts.height, fill: palette.bg }];
  ops.push(...renderHud(opts.width, opts.hud, palette));
  const area = playfield(opts.width, opts.height);
  ops.push(...renderView(view, area, palette));
  if (opts.hud.paused) {
    ops.push({ kind: 'rect', x: 0, y: HUD_HEIGHT, w: opts.width, h: opts.height - HUD_HEIGHT, fill: palette.bg, alpha: 0.72 });
    ops.push({ kind: 'text', x: opts.width / 2, y: HUD_HEIGHT + (opts.height - HUD_HEIGHT) / 2, text: '已暂停', size: 22, color: palette.text, align: 'center', weight: 'bold' });
  }
  return ops;
}

/** Dispatch on `view.kind`; exported so a shell can render a sub-area. */
export function renderView(view: View, area: { x: number; y: number; w: number; h: number }, palette: Palette): DrawOp[] {
  switch (view.kind) {
    case 'grid':
      return renderGrid(view, area, palette);
    case 'board':
      return renderBoard(view, area, palette);
    case 'cards':
      return renderCards(view, area, palette);
    case 'free':
      return renderFree(view, area, palette);
    case 'text':
      return renderText(view, area, palette);
    default:
      return [];
  }
}

export interface Hit {
  /** The hit target of the topmost op that contains the point. */
  target: HitTarget;
  /** Index of that op in the `ops` array. */
  op: number;
}

/**
 * Pointer → hit target. Scans the ops top-down (later ops are drawn on top)
 * so a HUD button wins over the board underneath; ops without a `hit` are
 * skipped, and opaque rects with `hit` define their own clickable region.
 */
export function hitTest(ops: readonly DrawOp[], x: number, y: number): Hit | null {
  for (let i = ops.length - 1; i >= 0; i -= 1) {
    const op = ops[i];
    if (!('hit' in op) || !op.hit) continue;
    if (op.kind === 'rect' && contains(op, x, y)) return { target: op.hit, op: i };
    if (op.kind === 'text' && x >= op.x && y >= op.y - op.size && y <= op.y + op.size) {
      return { target: op.hit, op: i };
    }
  }
  return null;
}
