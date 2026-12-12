/**
 * Device-side media cache plumbing: the ETag book and the Range probe.
 *
 * Kept out of the pure `url.ts` because this file touches AsyncStorage and
 * `fetch`; the decisions it feeds (`ifNoneMatch`, `rangeSupportedFrom`,
 * `parseEtagStore`, `withEtag`) are all in `url.ts` / `player.ts` and tested
 * there.
 *
 * Nothing here reads bytes into JS: the probe is a `HEAD`, and the ETag is the
 * only thing stored. The actual image / audio / video stays in the native HTTP
 * cache, which is what a `304 Not Modified` lets it reuse.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { rangeSupportedFrom } from './player';
import { etagFor, parseEtagStore, serializeEtagStore, withEtag, type EtagStore } from './url';

const ETAG_KEY = 'nini.media.etag.v1';

/** Async mutex so two panels probing at once cannot clobber each other's write. */
let writeChain: Promise<void> = Promise.resolve();

async function readStore(): Promise<EtagStore> {
  try {
    return parseEtagStore(await AsyncStorage.getItem(ETAG_KEY));
  } catch {
    return {};
  }
}

/** The ETag we already hold for a path, or `null`. */
export async function etagForPath(artifactPath: string): Promise<string | null> {
  const store = await readStore();
  return etagFor(store, artifactPath);
}

/** Remember the ETag the service answered with (best-effort). */
export function rememberEtag(artifactPath: string, etag: string | null): Promise<void> {
  const value = (etag ?? '').trim();
  if (!value) return Promise.resolve();
  writeChain = writeChain.then(async () => {
    try {
      const store = await readStore();
      await AsyncStorage.setItem(
        ETAG_KEY,
        serializeEtagStore(withEtag(store, artifactPath, value)),
      );
    } catch {
      // A cache write failure must never break playback.
    }
  });
  return writeChain;
}

/** Result of one `HEAD` against the raw route. */
export interface MediaProbe {
  /** `Accept-Ranges: bytes` → the thumb may seek. */
  rangeSupported: boolean;
  /** HTTP status (0 when the request itself failed). */
  status: number;
  /** ETag from the response, if the service sent one. */
  etag: string | null;
}

type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

/**
 * `HEAD` the raw URL with the conditional header. Network failure is not an
 * error here: it answers `{ status: 0, rangeSupported: false }`, which the UI
 * renders as "cannot seek" rather than a crash.
 */
export async function probeMedia(
  fetchImpl: FetchLike,
  uri: string,
  headers: Record<string, string>,
): Promise<MediaProbe> {
  try {
    const response = await fetchImpl(uri, { method: 'HEAD', headers });
    return {
      status: response.status,
      rangeSupported: rangeSupportedFrom(response.headers.get('accept-ranges')),
      etag: response.headers.get('etag'),
    };
  } catch {
    return { status: 0, rangeSupported: false, etag: null };
  }
}
