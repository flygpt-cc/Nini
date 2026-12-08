/**
 * Composer card frame (pure, unit-tested) — the cross-client spacing contract.
 *
 * `docs/brand/COMPOSER.md` pins the anatomy; this module pins the *outer*
 * geometry that the three clients share, so the input never touches a screen
 * edge:
 *
 *   |← 16 →|┌──────────── card ────────────┐|← 16 →|     (window ≥ 768)
 *          │ 输入            Enter 发送      │
 *          │ ›  问点什么…                  [↵]│
 *          │ ──────────────────────────────  │
 *          │ nini · src · nini · sonnet ▾   │
 *          └──────────────────────────────┘
 *                 ↑ max(10, safeBottom + 10)      (14pt gutters on a phone)
 *
 * Numbers (dock pass, 2026-12-07 — supersedes the 2026-12-04 box):
 *
 *   gutter        16pt, or 14pt when the window is narrower than 768pt
 *   bottom        max(10pt, safeAreaBottom + 10pt) on a phone;
 *                 max(16pt, safeAreaBottom + 10pt) on a tablet
 *   radius        22pt — one floating card for input + context
 *   card width    pane − 2 × gutter, capped at 720pt and centred (tablet)
 *   queue strip   same width as the card, 8pt above it
 *
 * The whole bottom band (approval/queue chrome + the card) now *floats over*
 * the transcript instead of taking flow space; `ChatScreen` raises it by the
 * measured keyboard overlap and the list reserves the band's measured height
 * (`transcriptBottomInset`), so the last bubble never hides behind the card.
 * A floating iPad keyboard reports a 0pt overlap on purpose — the card stays at
 * the bottom edge and the floating keyboard sits over the transcript.
 *
 * Pure module: no React, no `react-native` import, so a node test can compile
 * and import exactly what `ChatScreen` / `QueueBar` use.
 */

/** Widest the card may get: an iPad landscape keeps two 16pt+ margins around it. */
export const COMPOSER_MAX_CARD_WIDTH = 720;

/** At/above this window width the card uses the tablet gutter and width cap. */
export const COMPOSER_WIDE_MIN_WIDTH = 768;

/** Outer margin on a tablet / wide window. */
export const COMPOSER_GUTTER_WIDE = 16;

/** Outer margin on a phone (< 768pt). */
export const COMPOSER_GUTTER_NARROW = 14;

/** Minimum bottom margin on a tablet. */
export const COMPOSER_BOTTOM_MIN_WIDE = 16;

/** Minimum bottom margin on a phone. */
export const COMPOSER_BOTTOM_MIN_NARROW = 10;

/** Breathing room added to the home-indicator inset. */
export const COMPOSER_BOTTOM_SAFE_EXTRA = 10;

/** Card surface: 22pt radius and the 1px hairline; inner controls use 14pt. */
export const COMPOSER_CARD_RADIUS = 22;
export const COMPOSER_CARD_BORDER = 1;
export const COMPOSER_INNER_RADIUS = 14;

/** Card padding: 14pt top, 14pt inline, 10pt bottom (14/14/10). */
export const COMPOSER_CARD_PAD_TOP = 14;
export const COMPOSER_CARD_PAD_H = 14;
export const COMPOSER_CARD_PAD_BOTTOM = 10;

/** Gap between the transcript and the bottom band (the card or queue strip). */
export const COMPOSER_TRANSCRIPT_GAP = 12;

/** Gap between the queue strip and the card below it. */
export const COMPOSER_QUEUE_GAP = 8;

/** Gap between the editable line and the context row below it. */
export const COMPOSER_CONTEXT_GAP = 10;

/**
 * Context row inside the card (`项目 · 路径 · agent · 模型 ▾`).
 *
 * 30pt tall row, 24pt chips at 8pt radius, 12pt muted captions: chrome of the
 * input, not a second toolbar. A 1px `line` divider sits above it, inset 14pt on
 * both sides — the one hairline that separates the two rows without a second
 * card. Chips are transparent; only a press paints `colors.elevated`.
 */
export const COMPOSER_CONTEXT_HEIGHT = 30;
export const COMPOSER_CONTEXT_FONT_SIZE = 12;
export const COMPOSER_CONTEXT_DIVIDER_INSET = 14;
export const COMPOSER_CONTEXT_CHIP_HEIGHT = 24;
export const COMPOSER_CONTEXT_CHIP_RADIUS = 8;
export const COMPOSER_CONTEXT_CHIP_GAP = 6;

/**
 * Focus ring: a 2pt indigo halo drawn *outside* the card (absolute, so the card
 * never shifts), faded over 150ms; `reduceMotion` swaps it instantly.
 */
export const COMPOSER_FOCUS_RING = 2;
export const COMPOSER_FOCUS_MS = 150;

/**
 * One border around the whole composer (2026-12-08 — replaces the left rail).
 *
 *   idle / offline → `colors.line` / `colors.faint` (a plain, dimmed edge)
 *   focus / draft  → `colors.indigo`
 *   running        → indigo **plus** a 2.4s breath: an indigo shadow on iOS
 *                    (`shadowOpacity` 0.10 ↔ 0.24) and a border-alpha breath on
 *                    Android (elevation cannot animate without a relayout).
 *
 * The border colour cross-fades over 160ms. A colour is neither a transform nor
 * opacity, so that transition runs with `useNativeDriver: false`; under
 * `reduceMotion` the border snaps and the breath is frozen — no frames at all.
 */
export const COMPOSER_BORDER_MS = 160;
export const COMPOSER_BORDER_BREATH_MS = 2400;
/** iOS glow: `shadowOpacity` trough / peak, and the static reduced-motion value. */
export const COMPOSER_BORDER_GLOW = { min: 0.1, max: 0.24, rest: 0.17 } as const;
/** How far the indigo glow spills beyond the 1px border (iOS shadow radius). */
export const COMPOSER_BORDER_GLOW_RADIUS = 16;
/** Android stand-in: the border itself breathes between these alphas. */
export const COMPOSER_BORDER_ALPHA = { min: 0.72, max: 1 } as const;

/**
 * `#rrggbb` → `rgba(r,g,b,a)`: the Android border breath needs alpha on an
 * indigo the palette owns, without adding a second colour literal.
 */
export function withAlpha(hex: string, alpha: number): string {
  const value = hex.trim().replace('#', '');
  const full =
    value.length === 3
      ? value
          .split('')
          .map((cell) => cell + cell)
          .join('')
      : value.padEnd(6, '0').slice(0, 6);
  const channel = (start: number): number => Math.round(parseInt(full.slice(start, start + 2), 16));
  const clamped = Math.min(1, Math.max(0, Number.isFinite(alpha) ? alpha : 1));
  return `rgba(${channel(0)}, ${channel(2)}, ${channel(4)}, ${clamped})`;
}

/**
 * Two-layer floating shadow (the web/desktop rule, ported).
 *
 *   near  key light:   `0 10px 18px rgba(0,0,0,.25)` in dark, `.08` in light
 *   far   ambient:     a wider, fainter halo so the card sits on the page
 *   elevation          Android's single cast (8dp)
 *
 * Pure black on purpose: a coloured shadow reads as a glow on both themes.
 */
export const COMPOSER_SHADOW = {
  near: { offsetY: 10, blur: 18, opacityLight: 0.08, opacityDark: 0.25 },
  far: { offsetY: 2, blur: 30, opacityLight: 0.04, opacityDark: 0.16 },
  elevation: 8,
} as const;

/** Send button: a 32pt circle (radius 16), filled indigo when sendable. */
export const COMPOSER_SEND_RADIUS = 16;

/** The resolved theme + layer decide how strongly the floating card casts. */
export function composerShadow(
  resolved: 'light' | 'dark',
  layer: 'near' | 'far' = 'near',
): {
  shadowColor: string;
  shadowOffset: { width: number; height: number };
  shadowOpacity: number;
  shadowRadius: number;
  elevation: number;
} {
  const spec = COMPOSER_SHADOW[layer];
  return {
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: spec.offsetY },
    shadowOpacity: resolved === 'dark' ? spec.opacityDark : spec.opacityLight,
    shadowRadius: spec.blur,
    // One Android cast only: the near layer owns it.
    elevation: layer === 'near' ? COMPOSER_SHADOW.elevation : 0,
  };
}

/**
 * Visual bottom inset the transcript must reserve now that the band floats.
 *
 * `bandHeight` is the *measured* height of the whole docked band (approval /
 * queue chrome + card + the card's own bottom margin), so nothing is hard-coded:
 * a taller approval card or a queued prompt grows this inset in the same frame.
 * Keyboard-up adds the keyboard overlap, so the newest row never hides behind
 * the keyboard either.
 */
export function transcriptBottomInset(input: {
  bandHeight: number;
  keyboardInset: number;
}): number {
  return (
    Math.max(0, finite(input.bandHeight)) +
    Math.max(0, finite(input.keyboardInset)) +
    COMPOSER_TRANSCRIPT_GAP
  );
}

/** Where floating chrome (jump button, toasts) docks: just above the band. */
export function overlayBottomInset(input: { bandHeight: number; keyboardInset: number }): number {
  return (
    Math.max(0, finite(input.bandHeight)) +
    Math.max(0, finite(input.keyboardInset)) +
    COMPOSER_QUEUE_GAP
  );
}

/** Send square: 32×32 drawn, 44pt touch target via hitSlop 6. */
export const COMPOSER_SEND_SIZE = 32;
export const COMPOSER_SEND_HIT = 44;
export const COMPOSER_SEND_HIT_SLOP = (COMPOSER_SEND_HIT - COMPOSER_SEND_SIZE) / 2;

/** Image button: 28pt tall ghost, 44pt touch target via hitSlop 8. */
export const COMPOSER_ATTACH_HEIGHT = 28;
export const COMPOSER_ATTACH_HIT = 44;
export const COMPOSER_ATTACH_HIT_SLOP = (COMPOSER_ATTACH_HIT - COMPOSER_ATTACH_HEIGHT) / 2;

/** Attachment chip: 56pt tall, 8pt radius, 8pt apart. */
export const COMPOSER_CHIP_SIZE = 56;
export const COMPOSER_CHIP_RADIUS = 8;
export const COMPOSER_CHIP_GAP = 8;

/** The editable line: 15.5pt / 1.45 line height, 1–8 lines before it scrolls. */
export const COMPOSER_INPUT_FONT_SIZE = 15.5;
export const COMPOSER_INPUT_LINE_RATIO = 1.45;
export const COMPOSER_INPUT_LINE_HEIGHT = COMPOSER_INPUT_FONT_SIZE * COMPOSER_INPUT_LINE_RATIO;
export const COMPOSER_INPUT_MAX_LINES = 8;
export const COMPOSER_INPUT_PAD_V = 11;

/** `maxHeight` of the multiline input: 8 lines + its own vertical padding. */
export const COMPOSER_INPUT_MAX_HEIGHT =
  COMPOSER_INPUT_LINE_HEIGHT * COMPOSER_INPUT_MAX_LINES + COMPOSER_INPUT_PAD_V * 2;

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** True when the layout uses the tablet/desktop gutter (≥ 768pt). */
export function composerWide(windowWidth: number): boolean {
  return finite(windowWidth) >= COMPOSER_WIDE_MIN_WIDTH;
}

/** Outer horizontal margin: 16pt wide, 14pt narrow. NaN → phone. */
export function composerGutter(windowWidth: number): number {
  return composerWide(windowWidth) ? COMPOSER_GUTTER_WIDE : COMPOSER_GUTTER_NARROW;
}

export interface ComposerBottomMarginInput {
  windowWidth: number;
  /** `useSafeAreaInsets().bottom` (34 on a notched phone, 20 on an iPad). */
  safeAreaBottom: number;
  /** True while a docked keyboard lifts the pane (floating iPad → false). */
  keyboardVisible: boolean;
}

/**
 * Outer bottom margin.
 *
 * Hidden keyboard: `max(gutterMin, safeAreaBottom + 8)` — the card clears the
 * home indicator instead of sitting on it.
 * Keyboard visible: the plain 12/16pt floor only; the keyboard already covers
 * the home-indicator band, so adding it again would be a dead gap.
 */
export function composerBottomMargin({
  windowWidth,
  safeAreaBottom,
  keyboardVisible,
}: ComposerBottomMarginInput): number {
  const wide = composerWide(windowWidth);
  const floor = wide ? COMPOSER_BOTTOM_MIN_WIDE : COMPOSER_BOTTOM_MIN_NARROW;
  if (keyboardVisible) return floor;
  return Math.max(floor, Math.max(0, finite(safeAreaBottom)) + COMPOSER_BOTTOM_SAFE_EXTRA);
}

/**
 * Card width for a pane: pane − 2 × gutter, capped at 720pt on a wide window.
 * 0 until the pane has been measured (the caller falls back to the window).
 *
 * The cap is a *tablet* rule: on a phone the two gutters are the whole story,
 * so a 767pt pane is still exactly 14pt from each edge.
 */
export function composerCardWidth(paneWidth: number, windowWidth: number): number {
  const pane = Math.max(0, finite(paneWidth));
  if (pane <= 0) return 0;
  const gutter = composerGutter(windowWidth);
  const usable = Math.max(0, pane - gutter * 2);
  return composerWide(windowWidth) ? Math.min(COMPOSER_MAX_CARD_WIDTH, usable) : usable;
}

export interface ComposerFrameInput {
  /** Width of the column the composer lives in (chat pane after the sidebar). */
  paneWidth: number;
  /** Window width — decides phone vs tablet gutter, never the device model. */
  windowWidth: number;
  safeAreaBottom: number;
  keyboardVisible: boolean;
}

export interface ComposerFrame {
  /** True for the tablet/desktop gutter class. */
  wide: boolean;
  /** Left/right margin the centred card leaves on each side (≥ 16 on wide). */
  gutter: number;
  /** `marginBottom` for the card (and the bottom of the queue strip stack). */
  bottom: number;
  /** Width of the card / queue strip. */
  cardWidth: number;
  /** Space on each side of the card once the 720pt cap is applied. */
  sideSpace: number;
  /** True when the 720pt cap is what limits the width. */
  capped: boolean;
}

/**
 * One frame of the composer card: gutter, bottom margin and card width.
 *
 * Rotation / Split View / a sidebar collapse all change `paneWidth` (or
 * `windowWidth`), so the caller recomputes instead of caching a stale value.
 */
export function composerFrame({
  paneWidth,
  windowWidth,
  safeAreaBottom,
  keyboardVisible,
}: ComposerFrameInput): ComposerFrame {
  const pane = Math.max(0, finite(paneWidth) > 0 ? finite(paneWidth) : finite(windowWidth));
  const wide = composerWide(windowWidth);
  const gutter = composerGutter(windowWidth);
  const bottom = composerBottomMargin({ windowWidth, safeAreaBottom, keyboardVisible });
  const usable = Math.max(0, pane - gutter * 2);
  const cardWidth = composerWide(windowWidth) ? Math.min(COMPOSER_MAX_CARD_WIDTH, usable) : usable;
  const sideSpace = Math.max(0, (pane - cardWidth) / 2);
  return {
    wide,
    gutter,
    bottom,
    cardWidth,
    sideSpace,
    capped: wide && cardWidth >= COMPOSER_MAX_CARD_WIDTH - 0.5,
  };
}
