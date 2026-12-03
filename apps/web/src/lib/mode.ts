/**
 * Window role for the desktop shell (`docs/DESKTOP-MODES.md`).
 *
 * A window is fixed at creation: `host` owns a local daemon for a project,
 * `client` is a console for an agent running elsewhere. The shell loads the
 * console with `?mode=host|client` and also seeds `window.__NINI_DESKTOP__`;
 * the browser build passes only the query string.
 *
 * Hidden state is per-window: `window.name` survives in-app navigation but is
 * **not** shared between Tauri windows (unlike `localStorage`), which matters
 * because the host and client records must never leak into each other.
 */

export type WindowMode = 'host' | 'client';

export const HOST_STORAGE_KEY = 'nini.web.connection';
export const CLIENT_STORAGE_KEY = 'nini.web.connection.client';

const NAME_PREFIX = 'nini-window-mode:';
const MODES: WindowMode[] = ['host', 'client'];

function isMode(value: unknown): value is WindowMode {
  return value === 'host' || value === 'client';
}

/** URL `?mode=` wins, then the Tauri bootstrap, then the per-window name. */
export function parseWindowMode(
  search: string,
  bootMode?: string,
  storedMode?: string,
): WindowMode | null {
  const query = new URLSearchParams(search);
  const fromUrl = query.get('mode');
  if (isMode(fromUrl)) return fromUrl;
  if (isMode(bootMode)) return bootMode;
  if (isMode(storedMode)) return storedMode;
  return null;
}

/** Read the current window's mode without trusting shared storage. */
export function currentWindowMode(): WindowMode | null {
  if (typeof window === 'undefined') return null;
  // Self-contained cast: this module must also compile in the isolated store
  // tests, which do not include `lib/desktop.ts` (where the global lives).
  const bootGlobal = window as Window & { __NINI_DESKTOP__?: { mode?: string } };
  const boot = bootGlobal.__NINI_DESKTOP__?.mode;
  let stored = '';
  try {
    if (typeof window.name === 'string' && window.name.startsWith(NAME_PREFIX)) {
      stored = window.name.slice(NAME_PREFIX.length);
    }
  } catch {
    stored = '';
  }
  const mode = parseWindowMode(window.location.search, boot, stored);
  // Remember it for the next in-app navigation (window.name is per window).
  if (mode) {
    try {
      window.name = `${NAME_PREFIX}${mode}`;
    } catch {
      /* ignored: the URL/bootstrap still carry it */
    }
  }
  return mode;
}

export function isClientWindow(): boolean {
  return currentWindowMode() === 'client';
}

export function isHostWindow(): boolean {
  return currentWindowMode() === 'host';
}

/** The two roles use separate `localStorage` records in the shared origin. */
export function storageKeyFor(mode: WindowMode | null): string {
  return mode === 'client' ? CLIENT_STORAGE_KEY : HOST_STORAGE_KEY;
}

/** Small top-bar label: `本机 · nini` / `远程 · mac-mini`. */
export function modeBadgeLabel(mode: WindowMode, name?: string | null): string {
  const fallback = mode === 'host' ? '本机' : '远程';
  const target = name && name.trim() ? name.trim() : fallback;
  // A host window whose project label is the generic fallback should not read
  // "本机 · 本机"; the role alone is the honest label.
  if (target === fallback) return fallback;
  return mode === 'host' ? `本机 · ${target}` : `远程 · ${target}`;
}

/** Last path component, for `本机 · <project>`. */
export function projectBasename(path?: string | null): string {
  if (!path) return '';
  const trimmed = path.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

// ---------------------------------------------------------------- top bar

/**
 * Which controls the desktop top bar spends width on. Pure and exported so the
 * three breakpoints are asserted by a unit test, while the actual layout is
 * driven by the matching `@media` blocks in `index.css` (no JS measuring).
 *
 *   ≥1280    identity · status(+seq) · model · theme · lang · files · terminal · disconnect
 *   1024–1279 identity · status(dot) · model · files · terminal · disconnect · ⋯
 *   <1024    identity · status(dot) · ⋯   (model/theme/lang/files/terminal/
 *            disconnect/machine switching live in the ⋯ menu)
 */
export type TopbarItem =
  | 'identity'
  | 'status'
  | 'seq'
  | 'model'
  | 'theme'
  | 'lang'
  | 'files'
  | 'terminal'
  | 'disconnect'
  | 'more';

export function topbarItems(width: number): TopbarItem[] {
  if (!Number.isFinite(width)) return ['identity', 'status', 'more'];
  if (width >= 1280) {
    return [
      'identity',
      'status',
      'seq',
      'model',
      'theme',
      'lang',
      'files',
      'terminal',
      'disconnect',
    ];
  }
  if (width >= 1024) {
    return ['identity', 'status', 'model', 'files', 'terminal', 'disconnect', 'more'];
  }
  return ['identity', 'status', 'more'];
}

/**
 * The one identity chip that replaces the old `远程 · <hash>` badge + the
 * separate `中继 · <machine>` badge. It returns a *kind* plus the name; the
 * component owns the localized prefix (`mode.switch.host` / `mode.relay` / …).
 */
export interface IdentityInput {
  mode: WindowMode;
  project?: string | null;
  machine?: string | null;
  relayMachine?: string | null;
  connectionMode?: 'direct' | 'relay' | null;
  directHost?: string | null;
}

export interface Identity {
  kind: 'host' | 'relay' | 'direct' | 'remote';
  name: string;
}

export function identityOf(input: IdentityInput): Identity {
  const clean = (value?: string | null) => (value ?? '').trim();
  if (input.mode === 'host') {
    return { kind: 'host', name: projectBasename(clean(input.project)) };
  }
  if (input.connectionMode === 'relay') {
    return {
      kind: 'relay',
      name: clean(input.relayMachine) || clean(input.machine),
    };
  }
  if (input.connectionMode === 'direct') {
    return {
      kind: 'direct',
      name: clean(input.directHost) || clean(input.machine),
    };
  }
  return { kind: 'remote', name: clean(input.machine) };
}

// ------------------------------------------------------- remote machines panel

/** The subset of a pairing the panel row needs (see `desktop.ts → Pairing`). */
export interface RemotePanelPairing {
  id: string;
  machine: string;
  expired: boolean;
  lastUsedAt: string;
}

/**
 * Rows of the 「远程机器」 panel, in display order:
 *
 *   1. `↗ <machine>（已打开）` when a client window is open;
 *   2. up to eight paired machines (newest first — the shell already sorts);
 *   3. the fixed 「用配对码连接…」 action.
 *
 * Pure so the 0/1/2 × open/closed combinations are unit-testable.
 */
export type RemotePanelRow =
  | { kind: 'open'; machine: string }
  | {
      kind: 'paired';
      id: string;
      machine: string;
      state: 'paired' | 'expired';
      lastUsedAt: string;
    }
  | { kind: 'connect' };

export function remotePanelRows({
  openMachine,
  pairings,
  limit = 8,
}: {
  openMachine?: string | null;
  pairings: RemotePanelPairing[];
  limit?: number;
}): RemotePanelRow[] {
  const rows: RemotePanelRow[] = [];
  const machine = (openMachine ?? '').trim();
  if (machine) rows.push({ kind: 'open', machine });
  for (const pairing of pairings.slice(0, limit)) {
    rows.push({
      kind: 'paired',
      id: pairing.id,
      machine: pairing.machine,
      state: pairing.expired ? 'expired' : 'paired',
      lastUsedAt: pairing.lastUsedAt,
    });
  }
  rows.push({ kind: 'connect' });
  return rows;
}

export { MODES as WINDOW_MODES };
