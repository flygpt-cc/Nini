/**
 * classic-render — pure view → draw-op pipeline.
 *
 * `render()` turns a `View` plus HUD state into plain `DrawOp[]` data (Node
 * testable, no canvas), `hitTest()` turns a pointer back into a HUD command or
 * a game hit target. render never imports `session` or `storage`.
 */
import type { HostCommands } from '../ports/types.ts';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a pointer hit means: a HUD command, or a position in the game view. */
export type HitTarget =
  | { kind: 'hud'; command: keyof HostCommands }
  | { kind: 'cell'; index: number }
  | { kind: 'board'; x: number; y: number }
  | { kind: 'card'; pile: number; id: string }
  | { kind: 'sprite'; index: number }
  | { kind: 'text'; index: number };

export type DrawOp =
  | {
      kind: 'rect';
      x: number;
      y: number;
      w: number;
      h: number;
      fill?: string;
      stroke?: string;
      radius?: number;
      alpha?: number;
      hit?: HitTarget;
    }
  | {
      kind: 'text';
      x: number;
      y: number;
      text: string;
      size: number;
      color?: string;
      align?: 'left' | 'center' | 'right';
      weight?: 'normal' | 'bold';
      hit?: HitTarget;
    }
  | { kind: 'circle'; cx: number; cy: number; r: number; fill?: string; stroke?: string }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number; color: string; width?: number }
  | { kind: 'polyline'; points: Array<{ x: number; y: number }>; color: string; width?: number };

export interface HudState {
  title: string;
  paused: boolean;
  canUndo: boolean;
  canHint: boolean;
  score?: number;
  timeText?: string;
}

export interface RenderOptions {
  /**
   * Logical viewport width. The web shell passes the CSS-pixel viewport (capped
   * at 520 on a wide screen), so 1 unit = 1 CSS px on a phone.
   */
  width: number;
  /** Logical viewport height — same space as `width`. */
  height: number;
  /** Palette family key — picks the accent colour. */
  family: string;
  hud: HudState;
}

/** 固定 HUD 高度（逻辑像素）。 */
export const HUD_HEIGHT = 44;
