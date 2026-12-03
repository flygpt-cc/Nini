/**
 * Projects and remembered remotes, as the desktop shell reports them
 * (`nini_desktop_recent` / `nini_desktop_select_project`).
 *
 * A fresh install lands in a host window with no project (no daemon). The
 * inline picker lists the same recents the tray uses and can open the native
 * directory dialog; choosing a project is what starts the daemon, never the
 * launch itself. Kept dependency-free so node can test the parser and the
 * invoke path with a stubbed `window.__TAURI__`.
 */

import { desktopInvoke } from './desktop';

export const RECENT_COMMAND = 'nini_desktop_recent';
export const SELECT_PROJECT_COMMAND = 'nini_desktop_select_project';

export interface RecentProject {
  path: string;
  name: string;
  opened_at: number;
}

export interface RecentMachine {
  machine: string;
  url: string;
  relay: string;
  /** Relay pairing code, when remembered (lets the sheet reconnect). */
  code: string;
  /** Direct token, when remembered. */
  token: string;
  /** Unix seconds; the shell used to call this `opened_at`. */
  last_used: number;
}

export interface DesktopRecent {
  projects: RecentProject[];
  machines: RecentMachine[];
}

const EMPTY: DesktopRecent = { projects: [], machines: [] };

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Normalise the shell payload. Anything malformed is dropped per row, never
 * thrown: a broken `desktop-recent.json` must not break the picker.
 */
export function parseDesktopRecent(payload: unknown): DesktopRecent {
  if (!payload || typeof payload !== 'object') return EMPTY;
  const record = payload as { projects?: unknown; machines?: unknown };
  const projects: RecentProject[] = Array.isArray(record.projects)
    ? record.projects
        .map((row) => {
          const entry = (row ?? {}) as Record<string, unknown>;
          const path = text(entry.path);
          if (!path) return null;
          const name = text(entry.name) || path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
          return { path, name, opened_at: num(entry.opened_at) };
        })
        .filter((row): row is RecentProject => row !== null)
    : [];
  const machines: RecentMachine[] = Array.isArray(record.machines)
    ? record.machines
        .map((row) => {
          const entry = (row ?? {}) as Record<string, unknown>;
          const machine = text(entry.machine);
          if (!machine) return null;
          return {
            machine,
            url: text(entry.url),
            relay: text(entry.relay),
            code: text(entry.code),
            token: text(entry.token),
            last_used: num(entry.last_used) || num(entry.opened_at),
          };
        })
        .filter((row): row is RecentMachine => row !== null)
    : [];
  return { projects, machines };
}

export async function loadDesktopRecent(): Promise<DesktopRecent> {
  try {
    const payload = await desktopInvoke<unknown>(RECENT_COMMAND);
    return parseDesktopRecent(payload);
  } catch {
    return EMPTY;
  }
}

export type SelectProjectResult =
  | { status: 'opened'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string };

/**
 * `path` = adopt a recent project directly; no path = the native folder picker.
 * Opening a project re-creates the host window (the shell boots the daemon),
 * so a success here means "this window is about to be replaced".
 */
export async function selectProject(path?: string): Promise<SelectProjectResult> {
  try {
    const result = await desktopInvoke<{ cancelled?: boolean; path?: string }>(
      SELECT_PROJECT_COMMAND,
      path ? { path } : {},
    );
    if (!result) return { status: 'failed', message: '' };
    if (result.cancelled) return { status: 'cancelled' };
    return { status: 'opened', path: result.path ?? path ?? '' };
  } catch (error) {
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}
