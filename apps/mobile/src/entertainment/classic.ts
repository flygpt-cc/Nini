/**
 * C100-011 — classic-100 mobile shell glue (RN side).
 *
 * Pure TypeScript: no `react-native` / `expo` import, so the Node test
 * (`apps/mobile/scripts/classic.test.mjs`) compiles and runs it directly.
 *
 * What lives here:
 *   - the WebView URL: the SAME SPA the web shell embeds
 *     (`/games/classic/index.html?game=&seed=&mode=&difficulty=`), on the
 *     deployed origin;
 *   - the AsyncStorage-backed store: `StoragePort` is synchronous, so the
 *     `nini.classic.*` namespace is hydrated once at startup and writes are
 *     pushed through in the background (`hydrateAsyncStorageStore`);
 *   - the RN side of `classic.hostbridge/1`: the SPA posts JSON strings through
 *     `window.ReactNativeWebView.postMessage`, the WebView delivers them as
 *     `onMessage` strings, and every one is checked against the page origin and
 *     the schema (`handleClassicGameMessage`, shared with the web shell) before
 *     the store is written. The shell is the only writer of `nini.classic.*`.
 *
 * The read models (x/100 ring, card state, resume target, daily challenge,
 * family sections, search) are the web shell's — re-exported from
 * `@nini/classic-games` so both shells render the same data from the same code.
 */
import {
  buildClassicUrl,
  handleClassicGameMessage,
  hydrateAsyncStorageStore,
  type AsyncHydratedStore,
  type AsyncStorageBackend,
  type ClassicHostContext,
  type ClassicHostEvent,
  type ClassicPlayUrlParams,
  type StoragePort,
} from '@nini/classic-games';

export {
  CATALOG,
  classicBase,
  dailyChallenge,
  familySections,
  filterCatalog,
  gameCardStatus,
  progressRing,
  readProgress,
  resumeTarget,
  saveFor,
  buildClassicUrl,
  buildHostCommand,
  buildLaunchMessage,
  handleClassicGameMessage,
  localDateKey,
} from '@nini/classic-games';
export type {
  ClassicHostContext,
  ClassicHostEvent,
  ClassicPlayUrlParams,
  ProgressRing,
  DailyChallenge,
  FamilySection,
  GameCardStatus,
  ResumeTarget,
} from '@nini/classic-games';

/** The deployed classic SPA (the same page the web shell loads in its iframe). */
export const CLASSIC_WEB_BASE = 'https://nini.flygpt.cc/games/classic/index.html';

/** The SPA URL for a WebView: absolute base, `?game=&seed=&mode=&difficulty=`. */
export function classicGameUrl(
  params: ClassicPlayUrlParams,
  base: string = CLASSIC_WEB_BASE,
): string {
  return buildClassicUrl(base, params);
}

/**
 * `scheme://host[:port]` of a URL, or `''` when it does not parse. RN has no
 * `URL` polyfill on every engine, so this is a regex (same shape as
 * `VisualGameScreen`'s `hostOf`).
 */
export function originOfUrl(url: string): string {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)/i.exec(url);
  return match ? `${match[1].toLowerCase()}://${match[2].toLowerCase()}` : '';
}

/** The origins a classic WebView may talk from (the deployed SPA's origin). */
export function classicAllowedOrigins(base: string = CLASSIC_WEB_BASE): string[] {
  const origin = originOfUrl(base);
  return origin.length > 0 ? [origin] : [];
}

/**
 * One `onMessage` payload of the classic WebView, validated and applied.
 *
 * `event.nativeEvent.data` is a JSON string and `event.nativeEvent.url` is the
 * page that sent it: the payload is parsed fail-closed, then handed to the same
 * `handleClassicGameMessage` the web iframe host uses (origin whitelist, schema,
 * `gameId`, then `commitSave` / `commitFinish`).
 */
export function handleClassicNativeMessage(
  data: string,
  pageUrl: string,
  allowedOrigins: readonly string[],
  ctx: ClassicHostContext,
): ClassicHostEvent {
  let raw: unknown;
  try {
    raw = JSON.parse(data) as unknown;
  } catch {
    return { kind: 'rejected', reason: 'schema' };
  }
  return handleClassicGameMessage(raw, originOfUrl(pageUrl), allowedOrigins, ctx);
}

/**
 * Hydrate the classic namespace from AsyncStorage into a synchronous
 * `StoragePort` (writes are pushed through in the background; `flush()`
 * resolves once they have been issued).
 */
export function hydrateClassicStore(backend: AsyncStorageBackend): Promise<AsyncHydratedStore> {
  return hydrateAsyncStorageStore(backend);
}

/** Re-export the port type so screens only import from this module. */
export type { StoragePort };
