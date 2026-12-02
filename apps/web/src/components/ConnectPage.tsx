import clsx from 'clsx';
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import {
  DEFAULT_BASE_URL,
  DEFAULT_RELAY_URL,
  formatRelayCode,
  isRelayCode,
  loadConnectionForm,
  normalizeRelayCode,
  type ConnectionConfig,
  type ConnectionMode,
} from '../lib/api';
import { useStore } from '../store/useStore';

export function ConnectPage() {
  const navigate = useNavigate();
  const status = useStore((state) => state.status);
  const error = useStore((state) => state.error);
  const connectLive = useStore((state) => state.connectLive);
  const connectMock = useStore((state) => state.connectMock);

  const [initial] = useState(() => loadConnectionForm());
  const [mode, setMode] = useState<ConnectionMode>(initial?.mode ?? 'direct');
  const [baseUrl, setBaseUrl] = useState(
    initial?.mode === 'direct' ? initial.baseUrl : DEFAULT_BASE_URL,
  );
  const [token, setToken] = useState(initial?.mode === 'direct' ? initial.token : '');
  const [relayUrl, setRelayUrl] = useState(
    initial?.mode === 'relay' ? initial.relayUrl : DEFAULT_RELAY_URL,
  );
  const [code, setCode] = useState(initial?.mode === 'relay' ? initial.code : '');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState<'live' | 'mock' | null>(null);

  useEffect(() => {
    if (status === 'connected') navigate('/', { replace: true });
  }, [status, navigate]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const config: ConnectionConfig =
      mode === 'relay'
        ? { mode: 'relay', relayUrl: relayUrl.trim(), code: normalizeRelayCode(code) }
        : { mode: 'direct', baseUrl: baseUrl.trim(), token: token.trim() };
    if (config.mode === 'relay') {
      if (!config.relayUrl) {
        setFormError('请填写 relay 地址，例如 wss://relay.example.com');
        return;
      }
      if (!isRelayCode(config.code)) {
        setFormError(
          '配对码是 10 位（形如 XXXXX-XXXXX，Crockford 字母数字）；service 侧执行 nini pair 获取',
        );
        return;
      }
    }
    setFormError('');
    setBusy('live');
    await connectLive(config);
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

        <div className="mode-switch" role="tablist" aria-label="连接方式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'direct'}
            className={clsx('mode-btn', mode === 'direct' && 'is-active')}
            onClick={() => {
              setMode('direct');
              setFormError('');
            }}
          >
            直连
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'relay'}
            className={clsx('mode-btn', mode === 'relay' && 'is-active')}
            onClick={() => {
              setMode('relay');
              setFormError('');
            }}
          >
            中继（NAT 穿透）
          </button>
        </div>

        <form onSubmit={submit} className="connect-form">
          {mode === 'direct' ? (
            <>
              <label className="field">
                <span>Service 地址</span>
                <input
                  name="baseUrl"
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder={DEFAULT_BASE_URL}
                  spellCheck={false}
                  autoComplete="off"
                />
                <small>
                  Vite dev 下可留空走同源代理（/api、/ws、/health 已转发到 127.0.0.1:4096）
                </small>
              </label>

              <label className="field">
                <span>Token</span>
                <input
                  name="token"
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
            </>
          ) : (
            <>
              <label className="field">
                <span>Relay 地址</span>
                <input
                  name="relayUrl"
                  value={relayUrl}
                  onChange={(event) => setRelayUrl(event.target.value)}
                  placeholder="wss://relay.example.com"
                  spellCheck={false}
                  autoComplete="off"
                />
                <small>
                  relay 的根地址，客户端会自动接 /v1/client?h=…；http(s) 会被换成 ws(s)。
                </small>
              </label>

              <label className="field">
                <span>配对码</span>
                <input
                  name="code"
                  value={code}
                  onChange={(event) => setCode(event.target.value.toUpperCase())}
                  onBlur={() => setCode((current) => formatRelayCode(current))}
                  placeholder="XXXXX-XXXXX"
                  inputMode="text"
                  autoComplete="one-time-code"
                  spellCheck={false}
                />
                <small>
                  在 service 所在机器执行 <code>nini pair</code> 取 10 位码（形如 XXXXX-XXXXX），300
                  秒内有效；旧的 6 位数字码仍可用。配对链路端到端加密， relay 只看到密文。
                </small>
              </label>
            </>
          )}

          <button type="submit" className="btn primary block" disabled={busy !== null}>
            {busy === 'live' ? '连接中…' : mode === 'relay' ? '通过中继连接' : '连接'}
          </button>
        </form>

        {(formError || error) && (
          <p className="connect-error" role="alert">
            {formError || `连接失败：${error}`}
          </p>
        )}
        {status === 'connecting' && (
          <p className="muted">
            {mode === 'relay' ? '正在连接 relay 并等待机器路由…' : '正在校验 /health 与 /api/info…'}
          </p>
        )}

        <div className="connect-divider">
          <span>或者</span>
        </div>

        <button
          type="button"
          className="btn block"
          disabled={busy !== null}
          onClick={() => void enterMock()}
        >
          {busy === 'mock' ? '准备假数据…' : '进入 Mock 演示（无需后端）'}
        </button>
        <p className="muted small">
          演示模式提供假会话、流式回复、工具卡片、权限弹窗、文件与 diff、可交互终端。
        </p>
      </div>
    </div>
  );
}
