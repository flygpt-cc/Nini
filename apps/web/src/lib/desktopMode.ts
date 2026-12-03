/**
 * Desktop window role, as the console sees it (`docs/DESKTOP-MODES.md`).
 *
 * A window is fixed at creation: `host` owns a daemon for a project, `client`
 * is a console for an agent running elsewhere. The top bar therefore offers
 * `本机 | 远程` as a *switch between windows*, never an in-place mode change:
 *
 *  - host + 远程 → the remote sheet; 「在远程窗口打开」 creates/focuses `client-1`
 *    and the host keeps its project, token and daemon;
 *  - client + 本机 → focus/open the host window.
 *
 * Depends only on `desktop.ts` (no React, no aliases) so a plain node test can
 * drive the real invoke path with a stubbed `window.__TAURI__`.
 */

import { desktopInvoke, isDesktop } from './desktop';
import type { WindowMode } from './mode';

/** Rust commands (`apps/desktop/src-tauri/src/commands.rs`). */
export const CONNECT_REMOTE_COMMAND = 'nini_desktop_connect_remote';
export const SHOW_HOST_COMMAND = 'nini_desktop_show_host';

export interface ModeSwitchView {
  /** The role this window plays. */
  active: WindowMode;
  /** The other segment: what clicking it does. */
  other: WindowMode;
}

/**
 * Whether the top bar shows `本机 | 远程`, and which side is active.
 * `null` in a plain browser (no window role to switch between).
 */
export function modeSwitchView(
  mode: WindowMode | null,
  desktop: boolean = isDesktop(),
): ModeSwitchView | null {
  if (!desktop) return null;
  if (mode !== 'host' && mode !== 'client') return null;
  return { active: mode, other: mode === 'host' ? 'client' : 'host' };
}

/** What a client window needs to reach a remote daemon. */
export interface RemoteTarget {
  url?: string;
  token?: string;
  relay?: string;
  code?: string;
  machine?: string;
}

export interface RemoteDraft {
  tab: 'direct' | 'relay';
  baseUrl: string;
  token: string;
  relayUrl: string;
  code: string;
}

export type RemoteCheck =
  | { ok: true; remote: RemoteTarget }
  /** `direct-url` / `relay-url` / `code`: which field needs attention. */
  | { ok: false; error: 'direct-url' | 'relay-url' | 'code' };

/** `http(s)://host[:port]` — enough to reject "mac-mini" or an empty field. */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.host);
  } catch {
    return false;
  }
}

/** `XXXXX-XXXXX` (the `nini pair` shape), upper-case, dash optional. */
export function isRelayCode(value: string): boolean {
  const compact = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z0-9]{10}$/.test(compact);
}

/** `abcdefghjk` → `ABCDE-FGHJK`, for display and for the submit payload. */
export function formatRelayCode(value: string): string {
  const compact = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  if (compact.length <= 5) return compact;
  return `${compact.slice(0, 5)}-${compact.slice(5)}`;
}

/**
 * Validate the sheet and produce the command payload. Pure: the same function
 * decides the error copy and what gets sent.
 */
export function checkRemoteDraft(draft: RemoteDraft): RemoteCheck {
  if (draft.tab === 'relay') {
    const relay = draft.relayUrl.trim();
    if (!relay) return { ok: false, error: 'relay-url' };
    const code = formatRelayCode(draft.code);
    if (!isRelayCode(code)) return { ok: false, error: 'code' };
    return { ok: true, remote: { relay, code } };
  }
  const url = draft.baseUrl.trim();
  if (!isHttpUrl(url)) return { ok: false, error: 'direct-url' };
  return { ok: true, remote: { url, token: draft.token.trim() } };
}

/** A remembered remote → the fields that filled it (tab included). */
export function draftFromRecent(entry: {
  url?: string;
  relay?: string;
  code?: string;
  token?: string;
}): RemoteDraft {
  const relay = (entry.relay ?? '').trim();
  return {
    tab: relay ? 'relay' : 'direct',
    baseUrl: (entry.url ?? '').trim(),
    token: (entry.token ?? '').trim(),
    relayUrl: relay,
    code: formatRelayCode(entry.code ?? ''),
  };
}

/**
 * A remembered remote → the exact payload `submitRemote` sends, so one click on
 * 「最近」 opens/refocuses the client window instead of only filling the form.
 */
export function remoteFromRecent(entry: {
  machine?: string;
  url?: string;
  relay?: string;
  code?: string;
  token?: string;
}): RemoteTarget {
  const relay = (entry.relay ?? '').trim();
  const machine = (entry.machine ?? '').trim() || undefined;
  if (relay) {
    return { relay, code: formatRelayCode(entry.code ?? ''), machine };
  }
  return {
    url: (entry.url ?? '').trim(),
    token: (entry.token ?? '').trim(),
    machine,
  };
}

export async function submitRemote(
  remote: RemoteTarget,
): Promise<{ ok: true; label: string } | { ok: false; message: string }> {
  try {
    const label = await desktopInvoke<string>(CONNECT_REMOTE_COMMAND, { remote });
    if (!label) return { ok: false, message: '' };
    return { ok: true, label };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

export async function focusHostWindow(): Promise<
  { ok: true; label: string } | { ok: false; message: string }
> {
  try {
    const label = await desktopInvoke<string>(SHOW_HOST_COMMAND);
    if (!label) return { ok: false, message: '' };
    return { ok: true, label };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? '');
}
