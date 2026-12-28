/**
 * T1402 — 「分享链接」 for a local file shown in a preview dialog.
 *
 * `POST /api/share { file_path }` publishes the file as its own public
 * read-only page (`/s/<id>`); `DELETE /api/share/{id}` revokes it. The request
 * rides the host transport (`client.transport.request`) — never TOS directly —
 * and the dialog only hands over the path it already shows.
 *
 * The session id is read here (not passed as a prop) because both preview
 * dialogs are store-free and only know the path: the daemon uses `session_id`
 * to resolve a relative path against that session's cwd, and ignores it for an
 * absolute one.
 */

import { useCallback, useState } from 'react';

import { copyText } from '../lib/clipboard';
import { t } from '../lib/i18n';
import {
  openSharePage,
  parseShareLink,
  shareErrorMessage,
  shareFileRequest,
  shareRevokeRequest,
} from '../lib/shareLink';
import type { ShareLink } from '../lib/shareLink';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

export function FileShareButton({ path }: { path: string }) {
  useLang();
  const client = useStore((state) => state.transport);
  const sessionId = useStore((state) => state.activeSessionId);
  const notify = useStore((state) => state.notify);
  const [link, setLink] = useState<ShareLink | null>(null);
  const [busy, setBusy] = useState<'create' | 'revoke' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reportError = useCallback(
    (text: string) => {
      setError(text);
      notify(text, 'error');
    },
    [notify],
  );

  const create = useCallback(async () => {
    if (busy !== null || link !== null) return;
    if (!client) {
      reportError(t('share.error.offline'));
      return;
    }
    setBusy('create');
    setError(null);
    try {
      const req = shareFileRequest(path, sessionId);
      const raw = await client.transport.request<unknown>(req.method, req.path, req.body);
      const parsed = parseShareLink(raw);
      if (!parsed) {
        reportError(t('share.error.invalidResponse'));
        return;
      }
      setLink(parsed);
      if (!openSharePage(parsed.url)) notify(t('share.openBlocked'), 'error');
    } catch (err) {
      reportError(shareErrorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [busy, client, link, notify, path, reportError, sessionId]);

  const copy = useCallback(async () => {
    if (!link) return;
    const ok = await copyText(link.url);
    notify(ok ? t('share.copied') : t('share.copyFailed'), ok ? 'success' : 'error');
  }, [link, notify]);

  const revoke = useCallback(async () => {
    if (!link || busy !== null) return;
    if (!client) {
      reportError(t('share.error.offline'));
      return;
    }
    setBusy('revoke');
    setError(null);
    try {
      const req = shareRevokeRequest(link.id);
      await client.transport.request<unknown>(req.method, req.path, req.body);
      setLink(null);
      notify(t('share.revoked'), 'success');
    } catch (err) {
      reportError(t('share.revokeFailed', { message: shareErrorMessage(err) }));
    } finally {
      setBusy(null);
    }
  }, [busy, client, link, notify, reportError]);

  const close = useCallback(() => {
    setLink(null);
    setError(null);
  }, []);

  return (
    <>
      <button
        type="button"
        className="btn small ghost file-share-btn"
        data-testid="file-share-button"
        onClick={() => void create()}
        disabled={busy !== null || link !== null}
      >
        {busy === 'create' ? t('share.creating') : t('share.action')}
      </button>
      {link && (
        <div className="share-link-row file-share-row">
          <div className="share-link-bar" data-testid="file-share-bar" role="status">
            <span className="share-link-url" data-testid="file-share-url">
              {link.url}
            </span>
            <button
              type="button"
              className="share-link-btn"
              data-testid="file-share-copy"
              onClick={() => void copy()}
            >
              {t('share.copy')}
            </button>
            <button
              type="button"
              className="share-link-btn"
              data-testid="file-share-revoke"
              onClick={() => void revoke()}
              disabled={busy !== null}
            >
              {busy === 'revoke' ? t('share.revoking') : t('share.revoke')}
            </button>
            <button
              type="button"
              className="share-link-btn"
              data-testid="file-share-close"
              onClick={close}
            >
              {t('action.close')}
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="share-link-row file-share-row">
          <p className="folder-error share-link-error" role="alert" data-testid="file-share-error">
            {error}
          </p>
        </div>
      )}
    </>
  );
}
