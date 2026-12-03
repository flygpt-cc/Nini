/**
 * Top bar geometry (pure, unit-tested).
 *
 * One row on every width. What changes at `SPLIT_MIN_WIDTH` is only *what may
 * be shown*, never the row count:
 *
 *   phone  (< 700)  dot + Online · 中继 · <machine> · model chip · ⋯     (50pt)
 *   iPad  (>= 700)  dot + Online · 中继 · machine · server · model · theme · ⋯
 *
 *   (52pt)
 *
 * Everything is single-line: every text slot is `numberOfLines={1}` and the
 * machine chip truncates in the middle, so "中继 · macdemac…643w" never wraps
 * into a second row. When the phone is too narrow for the machine chip (320pt)
 * the chip is dropped — the status dot still opens the address book, and the
 * `⋯` sheet always has the full list.
 *
 * The widths are budgeted in this function (not measured at runtime) so the
 * tests can prove the row never overflows at 320 / 375 / 390 / 430 / 700 / 834:
 *
 *   - phone: the machine chip starts after the reserved chip minimum (`96`),
 *            so a wider window grows the machine first and then the model chip;
 *   - iPad:  machine + model are protected (machine capped, model at its floor)
 *            and the server subtitle takes whatever is left, truncating first.
 */

import { SPLIT_MIN_WIDTH } from './breakpoints';

/** Phone row height; inside the 48–52pt band the brief asks for. */
export const TOPBAR_COMPACT_HEIGHT = 50;

/** iPad row height — one notch taller to seat the transport badge + server. */
export const TOPBAR_REGULAR_HEIGHT = 52;

/** Left/right inset of the bar. */
export const TOPBAR_PADDING_X = 16;

/** Exactly 44×44 touch target for the icon buttons (hit-slop keeps them tappable). */
export const TOPBAR_MENU_SIZE = 44;

/**
 * Visible height of every chip / control (28–30pt band). The icon buttons keep
 * a 44pt touch target via hit-slop, but their painted box is this tall so the
 * row reads as one line of equal-weight chips instead of a 44pt block.
 */
export const TOPBAR_CONTROL_SIZE = 30;
export const TOPBAR_CONTROL_MIN = 28;
export const TOPBAR_CONTROL_MAX = 30;

/** Connection dot diameter. */
export const TOPBAR_DOT_SIZE = 7;

/** Gap between the dot and the status word. */
export const TOPBAR_DOT_GAP = 6;

/**
 * Widest the status word may get. The status is the first thing allowed to
 * ellipsize on a phone so the machine + model keep their room ("Reconnecting"
 * truncates; it never forces a second row).
 */
export const TOPBAR_STATUS_MAX = 60;

/** Gap between the left cluster and the model chip. */
export const TOPBAR_CLUSTER_GAP = 12;

/** Gap between the model chip and the `⋯` button. */
export const TOPBAR_CHIP_GAP = 8;

/** Gap between the status word and the machine chip. */
export const TOPBAR_MACHINE_GAP = 8;

/** The chip never shrinks below this — shorter than this it stops naming a model. */
export const TOPBAR_CHIP_MIN = 96;

/** The chip never grows past this on a phone; on iPad it stays tidy too. */
export const TOPBAR_CHIP_MAX = 180;

/** Widest the machine chip gets on a phone. */
export const TOPBAR_MACHINE_CAP_PHONE = 120;

/** Widest the machine chip gets on iPad. */
export const TOPBAR_MACHINE_CAP_WIDE = 200;

/** Below this the phone drops the machine chip (it lives in the `⋯` sheet). */
export const TOPBAR_MACHINE_MIN = 64;

/** Widest the server subtitle gets on iPad (it truncates before anything else). */
export const TOPBAR_SERVER_MAX = 200;

/** Gap after the machine chip / server subtitle. */
export const TOPBAR_SERVER_GAP = 8;

/** Width reserved for the iPad appearance button (44pt target + 8pt margin). */
export const TOPBAR_THEME_SIZE = 52;

/** Margin reserved for the `⋯` button (44pt target + 8pt margin). */
export const TOPBAR_MENU_SIZE_WITH_MARGIN = 52;

export interface TopBarLayout {
  /** True below 700pt: transport badge + server subtitle + theme button are gone. */
  compact: boolean;
  /** Row height in points (50 phone / 52 iPad). */
  height: number;
  /** Transport badge (`Direct · HTTP` / `Relay · WS RPC`). iPad only. */
  showTransport: boolean;
  /** Machine chip (`中继 · <machine>` / `直连`). Hidden on a 320pt phone. */
  showMachine: boolean;
  /** Machine chip width cap for this window width (0 when hidden). */
  machineMaxWidth: number;
  /** Characters the machine chip can paint (middle-ellipsis budget). */
  machineChars: number;
  /** `serverName · baseUrl` subtitle. iPad only. */
  showServer: boolean;
  /** Server subtitle width cap for this window width (0 when hidden). */
  serverMaxWidth: number;
  /**
   * The appearance glyph. Phones drop it (the `⋯` sheet owns appearance);
   * iPad keeps it next to the chip, where there is room for chip + theme + ⋯.
   */
  showTheme: boolean;
  /** Model chip width cap for this window width. */
  chipMaxWidth: number;
  /** Width the fixed chrome claims (padding, dot, status, gaps, buttons). */
  fixedWidth: number;
  /** `fixedWidth + machine + server + chip` — stays <= window width. */
  usedWidth: number;
}

function finiteWidth(width: number): number {
  return Number.isFinite(width) && width > 0 ? width : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Average glyph width of the 11pt machine chip; used only for the char budget. */
export const TOPBAR_MACHINE_CHAR_WIDTH = 7.6;

/** Middle truncation: keep both ends so the machine stays recognisable. */
export function middleEllipsis(text: string, maxChars: number): string {
  const budget = Math.floor(maxChars);
  if (budget <= 1) return text.length > budget ? '\u2026' : text;
  if (text.length <= budget) return text;
  const head = Math.ceil((budget - 1) / 2);
  const tail = budget - 1 - head;
  return `${text.slice(0, head)}\u2026${tail > 0 ? text.slice(text.length - tail) : ''}`;
}

/** How many characters fit in `maxWidth` points of the machine chip. */
export function machineCharsFor(maxWidth: number): number {
  return Math.max(1, Math.floor(maxWidth / TOPBAR_MACHINE_CHAR_WIDTH));
}

/**
 * Machine chip copy: keep the `中继 · ` prefix intact and middle-truncate only
 * the machine name, so "Relay · MacBook Air" → "Relay · MacB…Air" (identity
 * survives) instead of losing the start of the name to the prefix.
 */
export function composeMachineChip(prefix: string, machine: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const budget = Math.max(1, Math.floor(maxChars) - prefix.length);
  return `${prefix}${middleEllipsis(machine, budget)}`;
}

/**
 * Everything the top bar needs from one window width.
 *
 * `usedWidth <= width` holds for every width >= 320 (the narrowest phone in
 * service). The machine chip is dropped below `TOPBAR_MACHINE_MIN` of room.
 */
export function topBarLayout(width: number): TopBarLayout {
  const w = finiteWidth(width);
  const compact = w < SPLIT_MIN_WIDTH;

  if (compact) {
    // padding + dot + gap + status + cluster gap + chip gap + ⋯
    const fixedWidth =
      TOPBAR_PADDING_X * 2 +
      TOPBAR_DOT_SIZE +
      TOPBAR_DOT_GAP +
      TOPBAR_STATUS_MAX +
      TOPBAR_CLUSTER_GAP +
      TOPBAR_CHIP_GAP +
      TOPBAR_MENU_SIZE;
    const residual = Math.max(0, w - fixedWidth);
    const machineRoom = residual - TOPBAR_CHIP_MIN - TOPBAR_MACHINE_GAP;
    const showMachine = machineRoom >= TOPBAR_MACHINE_MIN;
    const machineMaxWidth = showMachine
      ? clamp(machineRoom, 0, TOPBAR_MACHINE_CAP_PHONE)
      : 0;
    const machineGap = showMachine ? TOPBAR_MACHINE_GAP : 0;
    const chipMaxWidth = clamp(
      residual - machineMaxWidth - machineGap,
      TOPBAR_CHIP_MIN,
      TOPBAR_CHIP_MAX,
    );
    return {
      compact,
      height: TOPBAR_COMPACT_HEIGHT,
      showTransport: false,
      showMachine,
      machineMaxWidth,
      machineChars: showMachine ? machineCharsFor(machineMaxWidth) : 0,
      showServer: false,
      serverMaxWidth: 0,
      showTheme: false,
      chipMaxWidth,
      fixedWidth,
      usedWidth: fixedWidth + machineMaxWidth + machineGap + chipMaxWidth,
    };
  }

  // iPad: padding + dot + gap + status + cluster gap + machine gap + server gap
  // + chip gap + appearance button + ⋯.
  const fixedWidth =
    TOPBAR_PADDING_X * 2 +
    TOPBAR_DOT_SIZE +
    TOPBAR_DOT_GAP +
    TOPBAR_STATUS_MAX +
    TOPBAR_CLUSTER_GAP +
    TOPBAR_MACHINE_GAP +
    TOPBAR_SERVER_GAP +
    TOPBAR_CHIP_GAP +
    TOPBAR_THEME_SIZE +
    TOPBAR_MENU_SIZE_WITH_MARGIN;
  const available = Math.max(0, w - fixedWidth);
  const machineMaxWidth = clamp(available - TOPBAR_CHIP_MIN, 0, TOPBAR_MACHINE_CAP_WIDE);
  const serverMaxWidth = clamp(
    available - machineMaxWidth - TOPBAR_CHIP_MIN,
    0,
    TOPBAR_SERVER_MAX,
  );
  const chipMaxWidth = clamp(
    available - machineMaxWidth - serverMaxWidth,
    TOPBAR_CHIP_MIN,
    TOPBAR_CHIP_MAX,
  );
  return {
    compact,
    height: TOPBAR_REGULAR_HEIGHT,
    showTransport: true,
    showMachine: true,
    machineMaxWidth,
    machineChars: machineCharsFor(machineMaxWidth),
    showServer: true,
    serverMaxWidth,
    showTheme: true,
    chipMaxWidth,
    fixedWidth,
    usedWidth: fixedWidth + machineMaxWidth + serverMaxWidth + chipMaxWidth,
  };
}
