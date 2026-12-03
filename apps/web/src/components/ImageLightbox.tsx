/**
 * Full-screen image viewer for the transcript.
 *
 * Kept deliberately small: a fixed overlay, the original bitmap at natural
 * aspect, click-outside or Esc to close. It renders inline (no portal) because
 * the message row that owns it is already inside the scroll port and a fixed
 * layer escapes that clip regardless; one lightbox at a time is the natural
 * result of per-thumbnail open state.
 */

import { useEffect } from 'react';

import { t } from '../lib/i18n';

export function ImageLightbox({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  return (
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      data-lightbox="1"
      onClick={onClose}
    >
      <button
        type="button"
        className="lightbox-close"
        aria-label={t('chat.image.close')}
        onClick={onClose}
      >
        ×
      </button>
      <img
        className="lightbox-img"
        src={src}
        alt={alt}
        onClick={(event) => event.stopPropagation()}
      />
    </div>
  );
}
