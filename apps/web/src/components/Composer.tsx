import { useEffect, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { useStore } from '../store/useStore';

export function Composer() {
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const sending = useStore((state) =>
    state.activeSessionId ? state.sending[state.activeSessionId] === true : false,
  );
  const connected = useStore((state) => state.status === 'connected');
  const sendPrompt = useStore((state) => state.sendPrompt);
  const abort = useStore((state) => state.abort);
  const [text, setText] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Publish the composer's height as `--composer-h` so the phone bottom sheet
  // (permission card) and the floating panel dock can sit exactly above it
  // instead of guessing a magic number.
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const publish = () => {
      document.documentElement.style.setProperty(
        '--composer-h',
        `${Math.ceil(element.getBoundingClientRect().height)}px`,
      );
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const running = sending || session?.status === 'running';
  const canSend = Boolean(session) && connected && !running && text.trim().length > 0;

  const submit = async () => {
    if (!canSend) return;
    const value = text;
    setText('');
    await sendPrompt(value);
    textareaRef.current?.focus();
  };

  return (
    <div className="composer" ref={rootRef}>
      <textarea
        ref={textareaRef}
        value={text}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        placeholder={
          session
            ? connected
              ? t('composer.placeholder')
              : t('status.offlineComposer')
            : t('composer.placeholder.noSession')
        }
        disabled={!session || !connected}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="composer-actions">
        <span className="muted small">{t('composer.hint')}</span>
        {running ? (
          <button type="button" className="btn danger" onClick={() => void abort()}>
            {t('action.stop')}
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={!canSend}
            onClick={() => void submit()}
          >
            {t('action.send')}
          </button>
        )}
      </div>
    </div>
  );
}
