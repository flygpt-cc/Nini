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
