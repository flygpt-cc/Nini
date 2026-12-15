/**
 * The phone's binding from a media artifact to a byte URL (contract §41.8).
 *
 * Order of events for every card:
 *
 *   1. `POST /api/files/raw/token` (Bearer in the header) → a short-lived,
 *      directory-scoped token;
 *   2. the player gets `{uri, headers}` with `?mt=<that token>` + `If-None-Match`;
 *   3. a timer renews it before it dies — the URL already mounted is **not**
 *      replaced, so a long audio clip is never reloaded mid-play;
 *   4. if minting fails, `phase` becomes `reauthorize` and the card says
 *      「此文件需要重新授权」 instead of showing a dead player.
 */

import { useCallback, useEffect, useState } from 'react';
import { AppState } from 'react-native';

import {
  authPhaseFor,
  dueRenewalScopes,
  mediaTokenSession,
  mintMediaToken,
  tokenScopeFor,
} from '../../media/tokens';
import type { MediaAuthPhase } from '../../media/tokens';
import { mediaSourceFor, type MediaConnection, type MediaSource } from '../../media/url';

const MAX_TIMER_MS = 240_000;
const MIN_TIMER_MS = 1_000;

export interface MediaSourceState {
  source: MediaSource | null;
  phase: MediaAuthPhase;
  retry(): void;
}

export function useMediaSource(
  connection: MediaConnection,
  path: string,
  etag: string | null,
): MediaSourceState {
  const [version, setVersion] = useState(0);
  const scope = tokenScopeFor(path);
  const direct = connection && connection.mode === 'direct' ? connection : null;

  const retry = useCallback(() => {
    if (scope) mediaTokenSession.clearRefusal(scope);
    setVersion((value) => value + 1);
  }, [scope]);

  useEffect(() => {
    if (!direct || !scope) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const session = mediaTokenSession;
    const bump = () => setVersion((value) => value + 1);

    const schedule = () => {
      const at = session.nextRenewalAt(Date.now());
      if (at === null) return;
      const delay = Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, at - Date.now()));
      timer = setTimeout(() => {
        if (live) bump();
      }, delay);
    };

    // T1024: iOS freezes timers while backgrounded, so the renewal deadline
    // can pass with no wake-up. On returning to `active`, re-check with the
    // same ruler and renew immediately instead of waiting for a player error.
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active' || !live) return;
      if (dueRenewalScopes(session, [scope], Date.now()).length > 0) bump();
    });

    const now = Date.now();
    session.prune(now);
    if (!session.isRefused(scope) && session.needsMint(scope, now)) {
      void mintMediaToken(fetch, direct.baseUrl, direct.token, path, now).then((result) => {
        if (!live) return;
        if ('grant' in result) session.absorb(result.grant, Date.now());
        else if (result.failure === 'reauthorize') session.refuse(scope);
        bump();
        schedule();
      });
      return () => {
        live = false;
        subscription?.remove?.();
        if (timer) clearTimeout(timer);
      };
    }
    schedule();
    return () => {
      live = false;
      subscription?.remove?.();
      if (timer) clearTimeout(timer);
    };
  }, [direct, scope, path, version]);

  const now = Date.now();
  const token = scope ? mediaTokenSession.tokenFor(scope, now) : null;
  const source = mediaSourceFor(connection, { path }, etag, token);
  const phase: MediaAuthPhase = !connection
    ? 'pending'
    : connection.mode !== 'direct'
      ? 'pending'
      : authPhaseFor(mediaTokenSession, path, now);
  return { source, phase, retry };
}
