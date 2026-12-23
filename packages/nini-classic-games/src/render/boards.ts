import type { CardDef, CardsView, FreeView, GridView, TextView, BoardView } from '../kernel/types.ts';
import { resolveColor } from './theme.ts';
import type { Palette } from './theme.ts';
import type { DrawOp, Rect } from './types.ts';

function cellColor(cell: { state?: string; selected?: boolean; flagged?: boolean }, p: Palette): string {
  if (cell.selected) return p.accentSoft;
  if (cell.flagged) return p.warn;
  if (cell.state === 'mine' || cell.state === 'wrong') return p.danger;
  if (cell.state === 'cursor') return p.accentSoft;
  return p.cell;
}

/** grid: rows × cols of square cells, each cell a rect carrying a `cell` hit. */
export function renderGrid(view: GridView, area: Rect, p: Palette): DrawOp[] {
  const ops: DrawOp[] = [{ kind: 'rect', ...area, fill: p.bg }];
  const gap = 2;
  const pad = 8;
  const cell = Math.max(
    8,
    Math.floor(Math.min((area.w - pad * 2 - gap * (view.cols - 1)) / view.cols, (area.h - pad * 2 - gap * (view.rows - 1)) / view.rows)),
  );
  const boardW = cell * view.cols + gap * (view.cols - 1);
  const boardH = cell * view.rows + gap * (view.rows - 1);
  const ox = area.x + Math.floor((area.w - boardW) / 2);
  const oy = area.y + Math.floor((area.h - boardH) / 2);
  for (let i = 0; i < view.cols * view.rows; i += 1) {
    const cx = i % view.cols;
    const cy = Math.floor(i / view.cols);
    const c = view.cells[i] ?? {};
    const x = ox + cx * (cell + gap);
    const y = oy + cy * (cell + gap);
    ops.push({ kind: 'rect', x, y, w: cell, h: cell, fill: cellColor(c, p), radius: 4, hit: { kind: 'cell', index: i } });
    if (c.text !== undefined && !c.hidden) {
      ops.push({ kind: 'text', x: x + cell / 2, y: y + cell / 2, text: String(c.text), size: Math.max(9, Math.floor(cell * 0.5)), color: resolveColor(c.color, p.text, p), align: 'center' });
    }
  }
  return ops;
}

/** board: a cols × rows lattice of intersections with pieces and highlights. */
export function renderBoard(view: BoardView, area: Rect, p: Palette): DrawOp[] {
  const ops: DrawOp[] = [{ kind: 'rect', ...area, fill: p.bg }];
  const pad = 18;
  const stepX = view.cols > 1 ? (area.w - pad * 2) / (view.cols - 1) : 0;
  const stepY = view.rows > 1 ? (area.h - pad * 2) / (view.rows - 1) : 0;
  const at = (x: number, y: number) => ({ x: area.x + pad + x * stepX, y: area.y + pad + y * stepY });
  for (let y = 0; y < view.rows; y += 1) {
    const a = at(0, y);
    const b = at(view.cols - 1, y);
    ops.push({ kind: 'line', x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: p.gridLine, width: 1 });
  }
  for (let x = 0; x < view.cols; x += 1) {
    const a = at(x, 0);
    const b = at(x, view.rows - 1);
    ops.push({ kind: 'line', x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: p.gridLine, width: 1 });
  }
  const r = Math.max(4, Math.floor(Math.min(stepX || 24, stepY || 24) * 0.42));
  for (const h of view.highlights ?? []) {
    const pt = at(h.x, h.y);
    ops.push({ kind: 'circle', cx: pt.x, cy: pt.y, r: Math.round(r * 0.45), fill: p.accentSoft, stroke: p.accent });
  }
  for (const piece of view.pieces) {
    const pt = at(piece.x, piece.y);
    ops.push({ kind: 'circle', cx: pt.x, cy: pt.y, r, fill: resolveColor(piece.color, p.pieceA, p), stroke: p.text });
    if (piece.text) {
      ops.push({ kind: 'text', x: pt.x, y: pt.y, text: piece.text, size: Math.max(9, r), color: p.bg, align: 'center' });
    }
  }
  // One hit per intersection, emitted last so a pointer maps back to (x, y).
  for (let y = 0; y < view.rows; y += 1) {
    for (let x = 0; x < view.cols; x += 1) {
      const pt = at(x, y);
      ops.push({ kind: 'rect', x: Math.round(pt.x - stepX / 2), y: Math.round(pt.y - stepY / 2), w: Math.round(stepX), h: Math.round(stepY), alpha: 0, hit: { kind: 'board', x, y } });
    }
  }
  return ops;
}

const CARD_W = 46;
const CARD_H = 64;

function cardFace(card: CardDef): string {
  return `${card.rank ?? ''}${card.suit ?? ''}`;
}

/** cards: one row of piles; cards stack downwards, face-up cards show rank+suit. */
export function renderCards(view: CardsView, area: Rect, p: Palette): DrawOp[] {
  const ops: DrawOp[] = [{ kind: 'rect', ...area, fill: p.bg }];
  const gap = 8;
  const colW = Math.floor((area.w - 16 - gap * (view.piles.length - 1)) / Math.max(1, view.piles.length));
  const w = Math.min(CARD_W, Math.max(24, colW));
  view.piles.forEach((pile, pi) => {
    const x = area.x + 8 + pi * (w + gap);
    const baseY = area.y + 12;
    ops.push({ kind: 'text', x: x + w / 2, y: baseY - 4, text: String(pile.cards.length), size: 10, color: p.textDim, align: 'center' });
    pile.cards.forEach((card, ci) => {
      const y = baseY + ci * 14;
      const h = ci === pile.cards.length - 1 ? CARD_H : 18;
      const faceUp = card.faceUp !== false;
      ops.push({ kind: 'rect', x, y, w, h, fill: faceUp ? p.card : p.cardBack, stroke: card.selected ? p.accent : p.gridLine, radius: 4, hit: { kind: 'card', pile: pi, id: card.id } });
      if (faceUp) {
        ops.push({ kind: 'text', x: x + w / 2, y: y + h / 2, text: cardFace(card), size: 11, color: p.bg, align: 'center' });
      }
    });
  });
  return ops;
}

/** free: sprites in the game's own coordinate space, scaled into the playfield. */
export function renderFree(view: FreeView, area: Rect, p: Palette): DrawOp[] {
  const ops: DrawOp[] = [{ kind: 'rect', ...area, fill: p.bg }];
  const scale = Math.min(area.w / Math.max(1, view.width), area.h / Math.max(1, view.height));
  const ox = area.x + (area.w - view.width * scale) / 2;
  const oy = area.y + (area.h - view.height * scale) / 2;
  view.sprites.forEach((s, i) => {
    const x = ox + s.x * scale;
    const y = oy + s.y * scale;
    const w = Math.max(2, s.w * scale);
    const h = Math.max(2, s.h * scale);
    const fill = s.color || p.accent;
    if (s.shape === 'circle') {
      ops.push({ kind: 'circle', cx: x + w / 2, cy: y + h / 2, r: Math.max(1, Math.min(w, h) / 2), fill });
    } else {
      ops.push({ kind: 'rect', x, y, w, h, fill, radius: s.shape === 'paddle' ? 4 : 0 });
    }
    if (s.text) {
      ops.push({ kind: 'text', x: x + w / 2, y: y + h / 2, text: s.text, size: Math.max(9, Math.round(h * 0.4)), color: p.bg, align: 'center' });
    }
    ops.push({ kind: 'rect', x, y, w, h, alpha: 0, hit: { kind: 'sprite', index: i } });
  });
  return ops;
}

/** text: one row per line, the cursor line highlighted, each line a `text` hit. */
export function renderText(view: TextView, area: Rect, p: Palette): DrawOp[] {
  const ops: DrawOp[] = [{ kind: 'rect', ...area, fill: p.bg }];
  const lineH = 30;
  const x = area.x + 12;
  view.lines.forEach((line, i) => {
    const y = area.y + 12 + i * lineH;
    const selected = view.cursor === i;
    ops.push({ kind: 'rect', x: x - 6, y, w: area.w - 12, h: lineH - 4, fill: selected ? p.accentSoft : p.panel, radius: 6, hit: { kind: 'text', index: i } });
    ops.push({ kind: 'text', x: x, y: y + (lineH - 4) / 2, text: line.text, size: 16, color: line.state === 'bad' ? p.danger : line.state === 'good' ? p.ok : line.state === 'hint' ? p.accent : p.text, align: 'left' });
  });
  return ops;
}
