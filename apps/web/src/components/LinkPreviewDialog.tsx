/**
 * Local file preview dialog for chat links (T1378).
 *
 * Clicking a local file link in a reply opens this centered, read-only dialog:
 *   - markdown → rendered with the same `<Markdown>` (file links disabled so a
 *     link inside the preview can never open another dialog recursively);
 *   - html → sandboxed `<iframe srcDoc>` with `sandbox=""` (no scripts, no
 *     same-origin access) plus a source toggle;
 *   - code / scripts / JSON / YAML / plain text → monospace `<pre>` with copy;
 *   - raster images (png/jpg/gif/webp/bmp/avif/ico) → `<img>` from the base64
 *     body of `?media=true` (T1401); a daemon without the flag, or a file over
 *     the raw-byte limit, degrades to a readable message;
 *   - other binary extensions → an explicit "unsupported" message before any
 *     request; server failures map to readable copy (413 too large, 404
 *     missing, 403 forbidden, 422 not text, other failed).
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import type { FileContent } from '@nini/sdk-ts';

import { t } from '../lib/i18n';
import { previewErrorKind, previewKindForPath } from '../lib/localFileLink';
import { LocalFileLinkContext } from '../lib/localFileLinkContext';
import { fetchLinkMedia, fetchLinkPreview } from '../lib/sessionPath';
import type { LinkMedia } from '../lib/sessionPath';
import { formatBytes } from '../lib/upload';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { CopyButton } from './CopyButton';
import { FileShareButton } from './FileShareButton';
import { Markdown } from './Markdown';

type ErrorKind = 'tooLarge' | 'notFound' | 'forbidden' | 'invalid' | 'failed';

function errorCopy(kind: ErrorKind | null, detail: string | null, image: boolean): string {
  switch (kind) {
    case 'tooLarge':
      // The text cap is 4 MiB, an image's is 10 MiB — say the one that applied.
      return t(image ? 'file.linkPreview.tooLargeImage' : 'file.linkPreview.tooLarge');
    case 'notFound':
      return t('file.linkPreview.notFound');
    case 'forbidden':
      return t('file.linkPreview.forbidden');
    case 'invalid':
      return t('file.linkPreview.invalid');
    default:
      return t('file.linkPreview.failed', { message: detail ?? '' });
  }
}

export function LinkPreviewDialog({
  path,
  onClose,
}: {
  path: string;
  onClose: () => void;
}) {
  useLang();
  const transport = useStore((state) => state.transport);
  const activeSessionId = useStore((state) => state.activeSessionId);
  const kind = previewKindForPath(path);

  const [file, setFile] = useState<FileContent | null>(null);
  const [media, setMedia] = useState<LinkMedia | null>(null);
  // A daemon that predates `?media=true` (or refuses the type) answers no
  // image → show the same "unsupported" copy instead of a broken <img>.
  const [notMedia, setNotMedia] = useState(false);
  const [loading, setLoading] = useState(kind !== 'unsupported');
  const [errorKind, setErrorKind] = useState<ErrorKind | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [htmlView, setHtmlView] = useState<'rendered' | 'source'>('rendered');

  useEffect(() => {
    setFile(null);
    setMedia(null);
    setNotMedia(false);
    setErrorKind(null);
    setErrorDetail(null);
    setHtmlView('rendered');
    if (kind === 'unsupported') {
      setLoading(false);
      return;
    }
    if (!transport) {
      setLoading(false);
      setErrorKind('failed');
      setErrorDetail(t('file.linkPreview.noConnection'));
      return;
    }
    const controller = new AbortController();
    const target = {
      path,
      session: activeSessionId ?? null,
      signal: controller.signal,
    };
    setLoading(true);
    const request: Promise<void> =
      kind === 'image'
        ? fetchLinkMedia(transport, target).then((result) => {
            if (controller.signal.aborted) return;
            if (result) setMedia(result);
            else setNotMedia(true);
            setLoading(false);
          })
        : fetchLinkPreview(transport, target).then((result) => {
            if (controller.signal.aborted) return;
            setFile(result);
            setLoading(false);
          });
    request.catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setErrorKind(previewErrorKind(cause));
      setErrorDetail(cause instanceof Error ? cause.message : String(cause));
      setLoading(false);
    });
    return () => controller.abort();
  }, [path, kind, transport, activeSessionId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const text = file?.content ?? '';
  const lines = text ? text.split('\n').length : 0;
  const bytes = text ? new TextEncoder().encode(text).length : 0;
  const unsupported = kind === 'unsupported' || notMedia;
  const ready = !loading && errorKind === null && !unsupported;
  const imageSrc = media ? `data:${media.mime};base64,${media.content}` : null;
  const kindKey = kind === 'image' && notMedia ? 'unsupported' : kind;
  const meta = loading
    ? t('file.linkPreview.loading')
    : ready
      ? kind === 'image' && media
        ? t('file.linkPreview.imageMeta', {
            mime: media.mime,
            size: formatBytes(media.size),
          })
        : t('file.preview.meta', { lines, bytes })
      : t(`file.linkPreview.kind.${kindKey}`);

  return (
    <div
      className="modal-backdrop file-preview-backdrop"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className="modal file-preview-modal link-preview-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('file.linkPreview.title')}
        data-testid="link-preview"
      >
        <header className="file-preview-head">
          <span className="file-preview-path" title={path} data-testid="link-preview-path">
            {path}
          </span>
          <span className="file-preview-meta" data-testid="link-preview-kind">
            {meta}
          </span>
          {ready && text && <CopyButton text={text} code />}
          {/* T1402 — publish the linked file as a public read-only page. */}
          {ready && <FileShareButton path={path} />}
          {ready && kind === 'html' && (
            <button
              type="button"
              className="btn small ghost"
              data-testid="link-preview-source-toggle"
              onClick={() =>
                setHtmlView((value) => (value === 'rendered' ? 'source' : 'rendered'))
              }
            >
              {htmlView === 'rendered'
                ? t('file.linkPreview.viewSource')
                : t('file.linkPreview.viewRendered')}
            </button>
          )}
          <button
            type="button"
            className="icon-btn file-preview-close"
            onClick={onClose}
            aria-label={t('action.close')}
            data-testid="link-preview-close"
          >
            ×
          </button>
        </header>
        <div className="file-preview-body link-preview-body">
          {loading ? (
            <p className="muted link-preview-status" role="status" data-testid="link-preview-loading">
              {t('file.linkPreview.loading')}
            </p>
          ) : errorKind ? (
            <p className="folder-error link-preview-error" role="alert" data-testid="link-preview-error">
              {errorCopy(errorKind, errorDetail, kind === 'image')}
            </p>
          ) : unsupported ? (
            <p className="muted link-preview-status" data-testid="link-preview-unsupported">
              {t('file.linkPreview.unsupported')}
            </p>
          ) : kind === 'markdown' ? (
            <div className="link-preview-markdown" data-testid="link-preview-markdown">
              <Markdown text={text} disableFileLinks />
            </div>
          ) : kind === 'html' ? (
            <div className="link-preview-html-wrap" data-testid="link-preview-html">
              <p className="muted small link-preview-note">{t('file.linkPreview.htmlNote')}</p>
              {htmlView === 'source' ? (
                <pre className="link-preview-code" data-testid="link-preview-html-source">
                  <code>{text}</code>
                </pre>
              ) : (
                <iframe
                  className="link-preview-html"
                  title={path}
                  // No permissions at all: no scripts, no same-origin access, no
                  // forms/popups. The preview can render markup but cannot run.
                  sandbox=""
                  referrerPolicy="no-referrer"
                  srcDoc={text}
                  data-testid="link-preview-html-frame"
                />
              )}
            </div>
          ) : kind === 'image' ? (
            <div className="link-preview-image-wrap" data-testid="link-preview-image">
              {imageSrc && (
                <img className="link-preview-image" src={imageSrc} alt={path} />
              )}
            </div>
          ) : (
            <pre className="link-preview-code" data-testid="link-preview-code">
              <code>{text}</code>
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Console-level provider: wraps the app layout and owns the one open preview.
 * Markdown reads `LocalFileLinkContext`; a click replaces the target (never
 * stacks dialogs).
 */
export function LocalFileLinkProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<string | null>(null);
  const open = useCallback((path: string) => setTarget(path), []);
  const close = useCallback(() => setTarget(null), []);
  return (
    <LocalFileLinkContext.Provider value={open}>
      {children}
      {target !== null && <LinkPreviewDialog path={target} onClose={close} />}
    </LocalFileLinkContext.Provider>
  );
}
