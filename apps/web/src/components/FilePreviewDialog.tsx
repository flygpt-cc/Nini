/**
 * File preview as a **centered modal** (desktop).
 *
 * 用户要求（2026-12-09）：「文件点击预览走居中弹窗」——点文件树里的文件，内容在
 * 屏幕中央的弹窗里看，而不是挤在右侧面板里。弹窗只读（复制 / 在文件面板中编辑 /
 * 关闭），Esc 或点背景关闭；拿不到内容时显示失败原因而不是空白。
 */

import { useEffect } from 'react';

import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { CopyButton } from './CopyButton';

export function FilePreviewDialog({
  path,
  text,
  loading,
  error,
  onClose,
  onEdit,
}: {
  path: string;
  text: string;
  loading: boolean;
  error: string | null;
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
      >
        <header className="file-preview-head">
          <span className="file-preview-path" title={path} data-testid="file-preview-path">
            {path}
          </span>
          <span className="file-preview-meta">
            {loading ? t('file.preview.loading') : t('file.preview.meta', { lines, bytes })}
          </span>
          {!loading && !error && text && <CopyButton text={text} code />}
          {onEdit && (
            <button type="button" className="btn small ghost" onClick={onEdit} data-testid="file-preview-edit">
              {t('file.preview.edit')}
            </button>
          )}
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
          {error ? (
            <p className="folder-error">{t('file.preview.failed', { message: error })}</p>
          ) : (
            <pre>{loading ? '…' : text}</pre>
          )}
        </div>
      </div>
    </div>
  );
}
