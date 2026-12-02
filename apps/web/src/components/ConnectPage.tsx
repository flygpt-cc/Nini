import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import { DEFAULT_BASE_URL, loadConnection } from '../lib/api';
import { useStore } from '../store/useStore';

export function ConnectPage() {
  const navigate = useNavigate();
  const status = useStore((state) => state.status);
  const error = useStore((state) => state.error);
  const connectLive = useStore((state) => state.connectLive);
  const connectMock = useStore((state) => state.connectMock);

  const [initial] = useState(() => loadConnection());
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? DEFAULT_BASE_URL);
  const [token, setToken] = useState(initial?.token ?? '');
  const [busy, setBusy] = useState<'live' | 'mock' | null>(null);

  useEffect(() => {
    if (status === 'connected') navigate('/', { replace: true });
  }, [status, navigate]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy('live');
    await connectLive({ baseUrl: baseUrl.trim(), token: token.trim() });
    setBusy(null);
  };

  const enterMock = async () => {
    setBusy('mock');
    await connectMock();
    setBusy(null);
    navigate('/?mock=1', { replace: true });
  };

  return (
    <div className="connect">
      <div className="connect-card">
        <div className="connect-brand">
          <span className="logo-mark">n</span>
          <div>
            <h1>Nini 控制台</h1>
            <p className="muted">远程连接你的 coding agent 服务</p>
          </div>
        </div>

        <form onSubmit={submit} className="connect-form">
          <label className="field">
            <span>Service 地址</span>
            <input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder={DEFAULT_BASE_URL}
              spellCheck={false}
              autoComplete="off"
            />
            <small>Vite dev 下可留空走同源代理（/api、/ws、/health 已转发到 127.0.0.1:4096）</small>
          </label>

          <label className="field">
            <span>Token</span>
            <input
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="~/.nini/token 的内容"
              type="password"
              spellCheck={false}
              autoComplete="off"
            />
            <small>
              读取方式：<code>cat ~/.nini/token</code>
            </small>
          </label>

          <button type="submit" className="btn primary block" disabled={busy !== null}>
            {busy === 'live' ? '连接中…' : '连接'}
          </button>
        </form>

        {error && (
          <p className="connect-error" role="alert">
            连接失败：{error}
          </p>
        )}
        {status === 'connecting' && <p className="muted">正在校验 /health 与 /api/info…</p>}

        <div className="connect-divider">
          <span>或者</span>
        </div>

        <button type="button" className="btn block" disabled={busy !== null} onClick={() => void enterMock()}>
          {busy === 'mock' ? '准备假数据…' : '进入 Mock 演示（无需后端）'}
        </button>
        <p className="muted small">
          演示模式提供假会话、流式回复、工具卡片、权限弹窗、文件与 diff、可交互终端。
        </p>
      </div>
    </div>
  );
}
