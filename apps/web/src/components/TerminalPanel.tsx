import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';

import type { PtyHandle } from '../lib/api';
import { errorText } from '../lib/format';
import { t } from '../lib/i18n';
import { useStore } from '../store/useStore';

type PtyStatus = 'connecting' | 'ready' | 'disconnected' | 'error';

const STATUS_KEY: Record<PtyStatus, string> = {
  connecting: 'terminal.connecting',
  ready: 'terminal.ready',
  disconnected: 'terminal.disconnected',
  error: 'terminal.error',
};

export function TerminalPanel() {
  const transport = useStore((state) => state.transport);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const ptyRef = useRef<PtyHandle | null>(null);
  const [status, setStatus] = useState<PtyStatus>('connecting');
  const [message, setMessage] = useState('');
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !transport) return;
    let disposed = false;

    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 12,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      // xterm 自己解析颜色，拿不到 CSS 变量；这里与 index.css 的 token 一一对应
      // （2026-12-02 冷白/纯黑：--bg #000000 / --bg-sunken #0A0A0A / --text #E0E0E0）。
      theme: {
        background: '#0a0a0a',
        foreground: '#e0e0e0',
        cursor: '#e0e0e0',
        selectionBackground: '#2a2a2a',
      },
      scrollback: 3000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;

    const fitSafe = () => {
      try {
        fit.fit();
      } catch {
        /* host may be display:none — sized again once visible */
      }
    };
    fitSafe();
    setStatus('connecting');
    setMessage('');

    const start = async () => {
      try {
        const cols = Math.max(2, term.cols);
        const rows = Math.max(2, term.rows);
        const handle = await transport.openPty({ cols, rows });
        if (disposed) {
          handle.close();
          return;
        }
        handle.onData((data) => {
          if (!disposed) term.write(data);
        });
        handle.onExit((code) => {
          if (disposed) return;
          term.write(`\r\n${t('terminal.closed', { code })}\r\n`);
          setStatus('disconnected');
          setMessage(t('terminal.closed', { code }));
        });
        handle.onStatus((value, detail) => {
          if (disposed) return;
          if (value === 'connected') {
            setStatus('ready');
            setMessage('');
          } else {
            setStatus('disconnected');
            setMessage(detail ?? t('terminal.unavailable'));
          }
        });
        ptyRef.current = handle;
        fitSafe();
        handle.resize(Math.max(2, term.cols), Math.max(2, term.rows));
      } catch (error) {
        if (!disposed) {
          setStatus('error');
          setMessage(errorText(error));
        }
      }
    };
    void start();

    const onData = term.onData((data) => ptyRef.current?.write(data));
    const observer = new ResizeObserver(() => {
      fitSafe();
      ptyRef.current?.resize(Math.max(2, term.cols), Math.max(2, term.rows));
    });
    observer.observe(host);

    return () => {
      disposed = true;
      observer.disconnect();
      onData.dispose();
      ptyRef.current?.close();
      ptyRef.current = null;
      term.dispose();
      termRef.current = null;
    };
  }, [transport, epoch]);

  return (
    <div className="terminal-panel">
      <div className="panel-head">
        <span>{t('terminal.title')}</span>
        <span className={clsx('term-status', `is-${status}`)}>{t(STATUS_KEY[status])}</span>
        <span className="spacer" />
        <button
          type="button"
          className="icon-btn"
          title={t('terminal.clear')}
          onClick={() => termRef.current?.clear()}
          disabled={status !== 'ready'}
        >
          ⌫
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t('terminal.reconnect')}
          onClick={() => setEpoch((value) => value + 1)}
        >
          ⟳
        </button>
      </div>
      <div className="term-host-wrap">
        <div className="term-host" ref={hostRef} />
        {status !== 'ready' && (
          <div className="term-overlay">
            <p>{t(STATUS_KEY[status])}</p>
            {message && <p className="muted small">{message}</p>}
            {status !== 'connecting' && (
              <button
                type="button"
                className="btn small"
                onClick={() => setEpoch((value) => value + 1)}
              >
                {t('action.reconnect')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
