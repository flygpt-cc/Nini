import { useRef, useState } from 'react';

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
    <div className="composer">
      <textarea
        ref={textareaRef}
        value={text}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        placeholder={
          session
            ? connected
              ? '描述你想让 agent 做的事…（mock 模式下提到「删除」会触发权限请求）'
              : '连接已断开，恢复后再发送'
            : '先选择或新建一个会话'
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
        <span className="muted small">Enter 发送 · Shift+Enter 换行</span>
        {running ? (
          <button type="button" className="btn danger" onClick={() => void abort()}>
            停止
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={!canSend}
            onClick={() => void submit()}
          >
            发送
          </button>
        )}
      </div>
    </div>
  );
}
