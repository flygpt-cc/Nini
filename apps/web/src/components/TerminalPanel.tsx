import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';

import type { PtyHandle } from '../lib/api';
import { errorText } from '../lib/format';
import { t } from '../lib/i18n';
import { ptyCwdOf, ptyOptions } from '../lib/sessionPath';
import { onThemeChange } from '../lib/theme';
import { useStore } from '../store/useStore';

type PtyStatus = 'connecting' | 'ready' | 'disconnected' | 'error';

/**
 * xterm needs concrete colours, and it renders to canvas — CSS variables never
 * reach it. Read the live tokens so a theme switch repaints the terminal with
 * the same palette as the rest of the console (dark archive / light paper).
 */
function readTerminalTheme() {
  const styles =
    typeof document === 'undefined' ? null : getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) =>
    styles?.getPropertyValue(name).trim() || fallback;
  return {
    background: token('--bg-sunken', '#0a0a0a'),
    foreground: token('--text', '#e0e0e0'),
    cursor: token('--text', '#e0e0e0'),
    selectionBackground: token('--line-strong', '#2a2a2a'),
  };
}

const STATUS_KEY: Record<PtyStatus, string> = {
  connecting: 'terminal.connecting',
  ready: 'terminal.ready',
  disconnected: 'terminal.disconnected',
  error: 'terminal.error',
};

export function TerminalPanel() {
  const transport = useStore((state) => state.transport);
  // New PTYs start in the open session's `cwd` (the project path). Read as a
  // primitive so a session switch re-renders, but note it is *not* an effect
  // dependency below: see the "新建 vs 已在跑" note on the start effect.
  const sessionCwd = useStore((state) =>
    ptyCwdOf(state.activeSessionId ? state.sessions[state.activeSessionId] : null),
  );
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const ptyRef = useRef<PtyHandle | null>(null);
  // Latest session cwd, read at PTY-creation time. A ref (not a dependency) is
  // what keeps a running shell where the user left it.
  const cwdRef = useRef<string | null>(null);
  const [startCwd, setStartCwd] = useState<string | null>(null);
  const [status, setStatus] = useState<PtyStatus>('connecting');
  const [message, setMessage] = useState('');
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    cwdRef.current = sessionCwd;
  }, [sessionCwd]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !transport) return;
    let disposed = false;

    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 12,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      // xterm 自己解析颜色，拿不到 CSS 变量：从 :root 读当前主题的 token，
      // 再在 `nini:theme` 事件里重算（见下方 effect）。
      theme: readTerminalTheme(),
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

    // 取舍（用户要求）：**新建**的终端用当前会话 cwd；**已在跑**的终端不强行
    // 换目录 —— 那是用户的工作现场（可能正在跑 dev server 或已经 cd 过）。所以
    // 会话 cwd 只通过 `cwdRef` 读取、不进本 effect 的依赖：切会话不会重开 PTY；
    // 点 ⟳「重连」或面板重新挂载才会新建一个 PTY，那时读到的就是新会话的 cwd。
    const start = async () => {
      try {
        const cols = Math.max(2, term.cols);
        const rows = Math.max(2, term.rows);
        // `cwd` 缺省时 daemon 用自己的 workspace（空态，与改动前一致）。
        const startAt = cwdRef.current;
        const handle = await transport.openPty(ptyOptions(startAt, cols, rows));
        if (disposed) {
          handle.close();
          return;
        }
        setStartCwd(startAt);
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
    // Deliberately NOT depending on the session / its cwd: a running terminal is
    // the user's working directory, not a view of the session. ⟳ (epoch) and a
    // remount are the only ways to get a new PTY, and those read `cwdRef`.
  }, [transport, epoch]);

  // Repaint the terminal when the theme flips — xterm cannot read CSS variables.
  useEffect(
    () =>
      onThemeChange(() => {
        const term = termRef.current;
        if (term) term.options.theme = readTerminalTheme();
      }),
    [],
  );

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
      {startCwd && (
        <div className="term-cwd" title={startCwd}>
          <span className="muted">{t('terminal.cwd')}</span>
          <code className="term-cwd-path">{startCwd}</code>
        </div>
      )}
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
