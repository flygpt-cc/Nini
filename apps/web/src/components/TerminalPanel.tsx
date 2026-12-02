import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';

import type { PtyHandle } from '../lib/api';
import { errorText } from '../lib/format';
import { useStore } from '../store/useStore';

type PtyStatus = 'connecting' | 'ready' | 'disconnected' | 'error';

const STATUS_LABEL: Record<PtyStatus, string> = {
  connecting: '连接终端…',
  ready: '终端已连接',
  disconnected: '终端已断开',
  error: '终端不可用',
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
          term.write(`\r\n[进程退出 code=${code}]\r\n`);
          setStatus('disconnected');
          setMessage(`pty 进程已退出（code=${code}）`);
        });
        handle.onStatus((value, detail) => {
          if (disposed) return;
          if (value === 'connected') {
            setStatus('ready');
            setMessage('');
          } else {
            setStatus('disconnected');
            setMessage(detail ?? 'pty 连接已断开');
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
        <span>终端</span>
        <span className={clsx('term-status', `is-${status}`)}>{STATUS_LABEL[status]}</span>
        <span className="spacer" />
        <button
          type="button"
          className="icon-btn"
          title="清屏"
          onClick={() => termRef.current?.clear()}
          disabled={status !== 'ready'}
        >
          ⌫
        </button>
        <button
          type="button"
          className="icon-btn"
          title="重连终端"
          onClick={() => setEpoch((value) => value + 1)}
        >
          ⟳
        </button>
      </div>
      <div className="term-host-wrap">
        <div className="term-host" ref={hostRef} />
        {status !== 'ready' && (
          <div className="term-overlay">
            <p>{STATUS_LABEL[status]}</p>
            {message && <p className="muted small">{message}</p>}
            {status !== 'connecting' && (
              <button
                type="button"
                className="btn small"
                onClick={() => setEpoch((value) => value + 1)}
              >
                重新连接
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
