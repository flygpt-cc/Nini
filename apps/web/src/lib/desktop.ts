/**
 * Desktop shell bridge (Tauri v2, `withGlobalTauri: true`).
 *
 * The Rust side already emits `nini://files` with `{paths: [...]}` whenever the
 * user drops files on a window. This module is the *only* place the web console
 * touches `window.__TAURI__`, so the browser build keeps working untouched:
 *
 *  - `listenFileDrop` → `@/abs/path` insertion (the service resolves absolute
 *    paths inside the workspace; anything outside is refused by the file API);
 *  - `pickFiles` → `⌘O` native picker through the Tauri dialog plugin, with a
 *    `<input type="file">` fallback so a plain browser still gets *a* picker.
 *
 * Nothing here writes to the workspace, opens a socket or changes the message
 * protocol: the result is plain `@path` text in the composer.
 */

interface TauriEventApi {
  listen(event: string, handler: (event: { payload?: unknown }) => void): Promise<() => void>;
}

interface TauriDialogApi {
  open(options: Record<string, unknown>): Promise<string | string[] | null>;
}

interface TauriCoreApi {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

/** Minimal slice of `@tauri-apps/api/window` exposed by `withGlobalTauri`. */
interface TauriWindowHandle {
  setTheme?(theme: 'light' | 'dark' | null): Promise<void>;
}

interface TauriWindowApi {
  getCurrentWindow?(): TauriWindowHandle;
}

interface TauriGlobal {
  event?: TauriEventApi;
  dialog?: TauriDialogApi;
  /** `withGlobalTauri` always exposes the core IPC entry point. */
  core?: TauriCoreApi;
  window?: TauriWindowApi;
}

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
    __NINI_DESKTOP__?: {
      shell?: string;
      /** `host` (owns a daemon) or `client` (remote console). */
      mode?: string;
      port?: number;
      workspace?: string;
      /** Host: project path shown as `本机 · <project>`. */
      project?: string;
      /** Host: `false` → no project yet, the console shows its inline picker. */
      projectSelected?: boolean;
      /** Client: remote machine label shown as `远程 · <machine>`. */
      machine?: string;
      /** Optional transport hint seeded by shell/e2e: `relay` | `direct`. */
      connectionMode?: string;
      /** Optional relay machine name (merged identity chip). */
      relayMachine?: string;
    };
    /** Set by `desktop.ts` when a picker is in flight (e2e can wait on it). */
    __niniPicker?: number;
  }
}

/** The desktop bootstrap record, or `undefined` in a plain browser. */
export function desktopBoot(): Window['__NINI_DESKTOP__'] {
  if (typeof window === 'undefined') return undefined;
  return window.__NINI_DESKTOP__;
}

/**
 * Call a Rust command from the console. Returns `null` outside the desktop
 * shell so callers can keep a browser fallback instead of throwing.
 */
export async function desktopInvoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  const bridge = tauri();
  if (!bridge?.core?.invoke || !isDesktop()) return null;
  return bridge.core.invoke<T>(command, args);
}

/** True inside the desktop shell (the Tauri bootstrap seeds `__NINI_DESKTOP__`). */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && window.__NINI_DESKTOP__?.shell === 'tauri';
}

/**
 * Repaint the native window chrome (macOS title bar / Windows caption) to match
 * the console's theme. `null` hands control back to the OS, which is exactly
 * what "跟随系统" means. A browser, a missing plugin or a denied capability is a
 * silent no-op: the in-page theme has already switched, only the title bar
 * would keep the old colour.
 */
export function setWindowTheme(theme: 'light' | 'dark' | null): void {
  if (!isDesktop()) return;
  try {
    const handle = tauri()?.window?.getCurrentWindow?.();
    const pending = handle?.setTheme?.(theme);
    if (pending && typeof pending.catch === 'function') void pending.catch(() => {});
  } catch {
    /* capability not granted / older shell — keep the page theme */
  }
}

function tauri(): TauriGlobal | null {
  if (typeof window === 'undefined') return null;
  return window.__TAURI__ ?? null;
}

// ------------------------------------------------ "last client" storage keys

/** Set by the shell when it opens a blank client window (autoConnect=false). */
export const AUTO_CONNECT_KEY = 'nini.desktop.autoConnect';
/**
 * The prefill copy of `nini.web.connection.client`. A blank client window moves
 * the record here (and leaves `null` where the auto-connect path looks) so the
 * connect page can prefill the last address **without** reconnecting by itself.
 */
export const LAST_CLIENT_KEY = 'nini.desktop.lastClient';

/** What the connect page needs to prefill itself from the last connection. */
export interface ClientPrefill {
  mode: 'direct' | 'relay';
  baseUrl: string;
  token: string;
  relayUrl: string;
  code: string;
  clientToken?: string;
}

function readRecord(key: string): Record<string, unknown> | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * The last connection remembered for prefill (`nini.desktop.lastClient`).
 * Deliberately separate from `loadConnectionForm()`: the latter is the
 * auto-connect record, which a blank client window neutralises.
 */
export function loadLastClientForm(): ClientPrefill | null {
  const parsed = readRecord(LAST_CLIENT_KEY);
  if (!parsed) return null;
  if (parsed.mode === 'relay') {
    if (typeof parsed.relayUrl !== 'string' || !parsed.relayUrl) return null;
    return {
      mode: 'relay',
      baseUrl: '',
      token: '',
      relayUrl: parsed.relayUrl,
      code: typeof parsed.code === 'string' ? parsed.code : '',
      clientToken: typeof parsed.clientToken === 'string' ? parsed.clientToken : undefined,
    };
  }
  if (typeof parsed.mode === 'string' && parsed.mode !== 'direct') return null;
  if (typeof parsed.baseUrl !== 'string' || !parsed.baseUrl) return null;
  return {
    mode: 'direct',
    baseUrl: parsed.baseUrl,
    token: typeof parsed.token === 'string' ? parsed.token : '',
    relayUrl: '',
    code: '',
  };
}

/** A real connection was made: a reload may reconnect from now on. */
export function markClientConnected(): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(AUTO_CONNECT_KEY, 'true');
  } catch {
    /* storage disabled — nothing to remember */
  }
}

/**
 * `true` only when the shell/user explicitly picked this remote. A blank client
 * window sets it to `false`: the connect page prefills the last address but must
 * not reconnect on its own.
 */
export function autoConnectEnabled(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem(AUTO_CONNECT_KEY) === 'true';
  } catch {
    return false;
  }
}

// ------------------------------------------------------- pairings (address book)

/**
 * One row of the relay pairing address book (`nini_desktop_pairings`).
 * `machineId` is the immutable dedupe key; `machine` is only a display name.
 * `clientToken` is a credential: render `tokenHint` (or `maskToken`) instead.
 */
export interface Pairing {
  id: string;
  machineId: string;
  machine: string;
  relayUrl: string;
  /** Needed for the §17 E2E handshake on a token reconnect. Never displayed. */
  code: string;
  clientToken: string;
  tokenHint: string;
  pairedAt: string;
  expiresAt: string;
  lastUsedAt: string;
  expired: boolean;
}

/** `••••1234` — the only form the token may take in the UI. */
export function maskToken(token: unknown): string {
  const value = typeof token === 'string' ? token.trim() : '';
  if (value.length < 8) return '••••';
  return `••••${value.slice(-4)}`;
}

function pairingRow(row: unknown): Pairing | null {
  if (!row || typeof row !== 'object') return null;
  const entry = row as Record<string, unknown>;
  const id = typeof entry.id === 'string' ? entry.id : '';
  const machineId = typeof entry.machineId === 'string' ? entry.machineId : '';
  // No identity → the row cannot be used (and was not written by this build).
  if (!id || !machineId) return null;
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return {
    id,
    machineId,
    machine: text(entry.machine) || machineId,
    relayUrl: text(entry.relayUrl),
    code: text(entry.code),
    clientToken: text(entry.clientToken),
    tokenHint: text(entry.tokenHint) || maskToken(entry.clientToken),
    pairedAt: text(entry.pairedAt),
    expiresAt: text(entry.expiresAt),
    lastUsedAt: text(entry.lastUsedAt),
    expired: entry.expired === true,
  };
}

/** Parse the command payload defensively; a broken row is dropped, not thrown. */
export function pairingsFromPayload(payload: unknown): Pairing[] {
  if (!payload || typeof payload !== 'object') return [];
  const rows = (payload as { pairings?: unknown }).pairings;
  if (!Array.isArray(rows)) return [];
  return rows.map(pairingRow).filter((row): row is Pairing => row !== null);
}

export async function loadPairings(): Promise<Pairing[]> {
  try {
    return pairingsFromPayload(await desktopInvoke<unknown>('nini_desktop_pairings'));
  } catch {
    return [];
  }
}

export interface PairingInput {
  machineId: string;
  machine: string;
  relayUrl: string;
  code: string;
  clientToken: string;
}

/** Upsert one pairing after a relay connection issued a token. */
export async function recordPairing(input: PairingInput): Promise<Pairing[] | null> {
  try {
    const payload = await desktopInvoke<unknown>('nini_desktop_pairing_record', {
      machineId: input.machineId,
      machine: input.machine,
      relayUrl: input.relayUrl,
      code: input.code,
      clientToken: input.clientToken,
    });
    return payload === null ? null : pairingsFromPayload(payload);
  } catch {
    return null;
  }
}

export async function renamePairing(id: string, machine: string): Promise<Pairing[] | null> {
  try {
    const payload = await desktopInvoke<unknown>('nini_desktop_pairing_rename', { id, machine });
    return payload === null ? null : pairingsFromPayload(payload);
  } catch {
    return null;
  }
}

/** Deletes after the shell's native confirmation; `null` = cancelled/failed. */
export async function removePairing(id: string): Promise<Pairing[] | null> {
  try {
    const payload = await desktopInvoke<unknown>('nini_desktop_pairing_remove', { id });
    return payload === null ? null : pairingsFromPayload(payload);
  } catch {
    return null;
  }
}

/** `远程 · mac-mini-home` / `Client · mac-mini-home` → `mac-mini-home`. */
export function machineFromBadge(text: string | null | undefined): string {
  const value = (text ?? '').trim();
  const index = value.indexOf('·');
  return index >= 0 ? value.slice(index + 1).trim() : '';
}

// ------------------------------------------------ client window (host switcher)

/** `nini_desktop_client_window` → is a remote console open right now? */
export interface ClientWindowState {
  open: boolean;
  label: string;
  machine: string;
}

export function clientWindowFromPayload(payload: unknown): ClientWindowState {
  if (!payload || typeof payload !== 'object') {
    return { open: false, label: '', machine: '' };
  }
  const row = payload as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return {
    open: row.open === true,
    label: text(row.label),
    machine: text(row.machine),
  };
}

export async function loadClientWindow(): Promise<ClientWindowState> {
  try {
    return clientWindowFromPayload(await desktopInvoke<unknown>('nini_desktop_client_window'));
  } catch {
    return { open: false, label: '', machine: '' };
  }
}

/** Focus the open client window without re-seeding it (no reload). */
export async function focusClientWindow(): Promise<
  { ok: true; label: string } | { ok: false; message: string }
> {
  try {
    const label = await desktopInvoke<string>('nini_desktop_focus_client');
    if (!label) return { ok: false, message: '' };
    return { ok: true, label };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** What the shell needs to open (or refocus) one remote client window. */
export interface RemoteWindowTarget {
  url?: string;
  token?: string;
  relay?: string;
  code?: string;
  clientToken?: string;
  machine?: string;
}

export async function openRemoteWindow(
  target: RemoteWindowTarget,
): Promise<{ ok: true; label: string } | { ok: false; message: string }> {
  try {
    const label = await desktopInvoke<string>('nini_desktop_open_client', {
      url: target.url,
      token: target.token,
      relay: target.relay,
      code: target.code,
      clientToken: target.clientToken,
      machine: target.machine,
    });
    if (!label) return { ok: false, message: '' };
    return { ok: true, label };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * One pairing → the payload that opens its client window.
 *
 * A live pairing carries everything the shell needs (relay + code + 7-day
 * `clientToken`), so clicking it does **not** show the pairing form again. An
 * expired pairing (or one saved before tokens existed) cannot authenticate:
 * return `null` and let the caller prefill the form and ask for a new code.
 */
export function pairingTarget(pairing: Pairing): RemoteWindowTarget | null {
  const relay = pairing.relayUrl.trim();
  const code = pairing.code.trim();
  const token = pairing.clientToken.trim();
  if (!relay || !code || !token || pairing.expired) return null;
  return { relay, code, clientToken: token, machine: pairing.machine };
}

/**
 * One pairing → open/refocus its client window **with the saved credential**.
 * Returns `{ok:false, message:''}` for an unusable (expired/legacy) row; callers
 * then prefill the pairing-code form instead.
 */
export async function openPairing(
  pairing: Pairing,
): Promise<{ ok: true; label: string } | { ok: false; message: string }> {
  const target = pairingTarget(pairing);
  if (!target) return { ok: false, message: '' };
  return openRemoteWindow(target);
}

/** Normalise `{paths}` payloads from Rust (`string[]`) and arrays of one. */
export function fileDropPaths(payload: unknown): string[] {
  const source =
    payload && typeof payload === 'object' && 'paths' in (payload as Record<string, unknown>)
      ? (payload as { paths?: unknown }).paths
      : payload;
  if (!Array.isArray(source)) return [];
  return source.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/**
 * One image read by the Rust shell (`nini_desktop_read_image` /
 * `nini_desktop_clipboard_image`): bare base64, never a data-URI prefix.
 * `base64` is empty when the file exceeded the shell's read cap — `size` is
 * still honest so the composer reports 「超过 10 MiB」 instead of a bad type.
 */
export interface DesktopImagePayload {
  name: string;
  mime: string;
  size: number;
  base64?: string;
}

/** Defensive parse: one broken row is dropped, never thrown. */
export function desktopImagesFromPayload(payload: unknown): DesktopImagePayload[] {
  const rows = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? [payload]
      : [];
  const out: DesktopImagePayload[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const entry = row as Record<string, unknown>;
    if (typeof entry.name !== 'string' || !entry.name) continue;
    const size = typeof entry.size === 'number' ? entry.size : 0;
    out.push({
      name: entry.name,
      mime: typeof entry.mime === 'string' ? entry.mime : '',
      size,
      base64: typeof entry.base64 === 'string' ? entry.base64 : '',
    });
  }
  return out;
}

/**
 * Finder drop / picker paths → image payloads. Outside the desktop shell this
 * is `[]`; a Rust error (all paths unreadable) also degrades to `[]` so the
 * composer keeps the plain `@path` insertion.
 */
export async function readImageFiles(paths: readonly string[]): Promise<DesktopImagePayload[]> {
  if (paths.length === 0) return [];
  try {
    const payload = await desktopInvoke<unknown>('nini_desktop_read_image', {
      paths: [...paths],
    });
    return desktopImagesFromPayload(payload);
  } catch {
    return [];
  }
}

/** The macOS pasteboard image (screenshot ⌘V), or `null` when there is none. */
export async function readClipboardImage(): Promise<DesktopImagePayload | null> {
  try {
    const payload = await desktopInvoke<unknown>('nini_desktop_clipboard_image');
    return desktopImagesFromPayload(payload)[0] ?? null;
  } catch {
    return null;
  }
}

/** Extensions the native picker offers (mirrors `IMAGE_MIME_TYPES`). */
export const IMAGE_PICKER_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'] as const;

/**
 * Native image picker (absolute paths). Unlike `pickFiles` there is no
 * `<input type="file">` fallback: a browser has the composer's own input, and a
 * bare file name would be useless for reading bytes.
 */
export async function pickImageFiles(): Promise<string[]> {
  const bridge = tauri();
  const options = {
    multiple: true,
    directory: false,
    title: 'Nini',
    filters: [{ name: 'Images', extensions: [...IMAGE_PICKER_EXTENSIONS] }],
  };
  // Cancelling resolves `null` (not an error). A missing bridge or a rejected
  // command is thrown so the composer can say 「无法读取图片」 instead of a click
  // that appears to do nothing.
  if (bridge?.dialog?.open) {
    const picked = await bridge.dialog.open(options);
    if (Array.isArray(picked)) return picked.filter((item) => typeof item === 'string');
    return typeof picked === 'string' ? [picked] : [];
  }
  if (bridge?.core?.invoke && isDesktop()) {
    const picked = await bridge.core.invoke<string | string[] | null>('plugin:dialog|open', {
      options,
    });
    if (Array.isArray(picked)) return picked.filter((item) => typeof item === 'string');
    return typeof picked === 'string' ? [picked] : [];
  }
  throw new Error('image picker unavailable');
}

/**
 * Subscribe to desktop file drops. Returns a teardown; a browser (or a failed
 * registration) gets a no-op teardown and the composer behaves as before.
 */
export async function listenFileDrop(handler: (paths: string[]) => void): Promise<() => void> {
  const bridge = tauri();
  if (!bridge?.event?.listen) return () => {};
  try {
    return await bridge.event.listen('nini://files', (event) => {
      const paths = fileDropPaths(event?.payload);
      if (paths.length > 0) handler(paths);
    });
  } catch {
    return () => {};
  }
}

/**
 * Subscribe to a shell → page event (`nini://remote-entry` from the tray, …).
 * A browser (or a failed registration) gets a no-op teardown.
 */
export async function listenDesktop(
  event: string,
  handler: (payload: unknown) => void,
): Promise<() => void> {
  const bridge = tauri();
  if (!bridge?.event?.listen) return () => {};
  try {
    return await bridge.event.listen(event, (message) => handler(message?.payload));
  } catch {
    return () => {};
  }
}

/**
 * Ask the OS for files.
 *
 * Desktop: the Tauri dialog plugin (absolute paths). Browser: a hidden
 * `<input type="file">`; the DOM only exposes `File.name`, so that fallback
 * returns bare names — still useful for a quick `@README.md`, and never a
 * made-up absolute path.
 */
export async function pickFiles(): Promise<string[]> {
  const bridge = tauri();
  try {
    if (bridge?.dialog?.open) {
      const picked = await bridge.dialog.open({
        multiple: true,
        directory: false,
        title: 'Nini',
      });
      if (Array.isArray(picked)) return picked.filter((item) => typeof item === 'string');
      return typeof picked === 'string' ? [picked] : [];
    }
    // `withGlobalTauri` injects the core IPC but not each plugin's JS wrapper;
    // the dialog plugin is registered in Rust, so call its command directly.
    if (bridge?.core?.invoke && isDesktop()) {
      const picked = await bridge.core.invoke<string | string[] | null>('plugin:dialog|open', {
        options: { multiple: true, directory: false, title: 'Nini' },
      });
      if (Array.isArray(picked)) return picked.filter((item) => typeof item === 'string');
      return typeof picked === 'string' ? [picked] : [];
    }
  } catch {
    return [];
  }
  if (typeof document === 'undefined') return [];
  return await new Promise<string[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    const finish = (names: string[]) => {
      input.remove();
      window.__niniPicker = 0;
      resolve(names);
    };
    input.addEventListener('change', () => {
      finish(Array.from(input.files ?? []).map((file) => file.name));
    });
    // `cancel` is not fired by every engine; a blur is the only other signal we
    // get, and resolving an empty list is harmless.
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    window.__niniPicker = 1;
    input.click();
  });
}
