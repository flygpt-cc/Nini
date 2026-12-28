/**
 * File preview as a **centered modal** (desktop).
 *
 * 用户要求（2026-12-09）：「文件点击预览走居中弹窗」——点文件树里的文件，内容在
 * 屏幕中央的弹窗里看，而不是挤在右侧面板里。弹窗只读（复制 / 在文件面板中编辑 /
 * 关闭），Esc 或点背景关闭；拿不到内容时显示失败原因而不是空白。
 *
 * 用户要求（2026-12-24）：「支持图片和视频预览」——`media` 在时弹窗主体交给
 * `MediaArtifact`（`<img>` / `<video controls>`，字节走 `files.raw` + 短命 `mt=`）；
 * 能力位不够 / 没有字节通道时由它自己说人话（`previewBlockReason` 四类降级）。
 * 这里不读 store：`caps` 与 `origin` 由 `FilePanel` 给（与 `MediaArtifactPart` 同源）。
 */

import { useEffect } from 'react';

import { t } from '../lib/i18n';
import { formatFileSize, type MediaArtifact, type MediaCapabilities } from '../lib/media';
import type { MediaOrigin } from '../lib/mediaRuntime';
import { useLang } from '../lib/useLang';
import { CopyButton } from './CopyButton';
import { FileShareButton } from './FileShareButton';
import { MediaArtifact as MediaArtifactView } from './MediaArtifact';

/** 图片 / 视频预览要的全部东西：产物描述 + 能力位 + 字节来源。 */
export interface FilePreviewMedia {
  artifact: MediaArtifact;
  caps: MediaCapabilities;
  origin: MediaOrigin | null;
}

export function FilePreviewDialog({
  path,
  text,
  loading,
  error,
  media,
  onClose,
  onEdit,
}: {
  path: string;
  text: string;
  loading: boolean;
  error: string | null;
  /** 图片 / 视频：给了就不读文本、不显示行数 / 复制 / 编辑。 */
  media?: FilePreviewMedia | null;
  onClose: () => void;
  /** Open the same file in the side panel's editor (diff + save). */
  onEdit?: () => void;
}) {
  useLang();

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

  const lines = text ? text.split('\n').length : 0;
  const bytes = text ? new TextEncoder().encode(text).length : 0;

  const meta = media
    ? t('file.preview.mediaMeta', {
        kind: t(media.artifact.kind === 'video' ? 'file.preview.kindVideo' : 'file.preview.kindImage'),
        size: formatFileSize(media.artifact.size),
      })
    : loading
      ? t('file.preview.loading')
      : t('file.preview.meta', { lines, bytes });

  return (
    <div
      className="modal-backdrop file-preview-backdrop"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className="modal file-preview-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('file.preview.title', { path })}
        data-testid="file-preview"
        data-preview-kind={media ? media.artifact.kind : 'text'}
      >
        <header className="file-preview-head">
          <span className="file-preview-path" title={path} data-testid="file-preview-path">
            {path}
          </span>
          <span className="file-preview-meta" data-testid="file-preview-meta">
            {meta}
          </span>
          {!loading && !error && !media && text && <CopyButton text={text} code />}
          {onEdit && !media && (
            <button type="button" className="btn small ghost" onClick={onEdit} data-testid="file-preview-edit">
              {t('file.preview.edit')}
            </button>
          )}
          {/* T1402 — publish this file as a public read-only page. */}
          {!loading && !error && <FileShareButton path={path} />}
          <button
            type="button"
            className="icon-btn file-preview-close"
            onClick={onClose}
            aria-label={t('action.close')}
            data-testid="file-preview-close"
          >
            ×
          </button>
        </header>
        <div className="file-preview-body">
          {media ? (
            <div className="file-preview-media" data-testid="file-preview-media">
              <MediaArtifactView
                artifact={media.artifact}
                caps={media.caps}
                origin={media.origin}
              />
            </div>
          ) : error ? (
            <p className="folder-error">{t('file.preview.failed', { message: error })}</p>
          ) : (
            <pre>{loading ? '…' : text}</pre>
          )}
        </div>
      </div>
    </div>
  );
}
