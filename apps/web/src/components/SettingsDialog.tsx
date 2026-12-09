/**
 * Connectors dialog: MCP servers + opencode history import.
 *
 * Both are daemon features the desktop already exposes through native commands.
 * The browser talks to the same `/api/mcp/*` and `/api/import/opencode` routes,
 * so this dialog brings the web console to parity without a desktop shell.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { LangToggle } from './LangToggle';
import { ThemeToggle } from './ThemeToggle';

type Tab = 'appearance' | 'mcp' | 'import' | 'identity' | 'service';

interface McpServer {
  name: string;
  state: string;
  error?: string | null;
  tool_count?: number;
  auto_approve?: boolean;
}

interface McpTool {
  name: string;
  description?: string;
}

interface ImportStatus {
  running?: boolean;
  last_run_at?: string | null;
  counts?: { sessions?: number; messages?: number };
  processed_sessions?: number;
  processed_messages?: number;
}

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  useLang();
  const transport = useStore((state) => state.transport);
  const [tab, setTab] = useState<Tab>('appearance');
  const [servers, setServers] = useState<McpServer[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [configRaw, setConfigRaw] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [tools, setTools] = useState<McpTool[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [identityFiles, setIdentityFiles] = useState<Record<string, string>>({});
  const [identityFile, setIdentityFile] = useState('SOUL.md');
  const [identityDraft, setIdentityDraft] = useState('');
  const [identityHome, setIdentityHome] = useState('');
  const [logName, setLogName] = useState<'service' | 'restart'>('service');
  const [localWorkspaces, setLocalWorkspaces] = useState<
    { name: string; url?: string | null; running?: boolean; active?: boolean }[]
  >([]);
  const pollRef = useRef<number | null>(null);

  const request = useCallback(
    async (method: string, path: string, body?: unknown): Promise<unknown> => {
      if (!transport) throw new Error(t('connectors.notConnected'));
      return transport.transport.request<unknown>(method, path, body);
    },
    [transport],
  );

  const loadServers = useCallback(async () => {
    const raw = (await request('GET', '/api/mcp/servers')) as { items?: McpServer[] };
    setServers(raw.items ?? []);
  }, [request]);

  const loadConfig = useCallback(async () => {
    const raw = (await request('GET', '/api/mcp/config')) as {
      path?: string;
      raw?: string;
      warnings?: string[];
    };
    setConfigPath(raw.path ?? '');
    setConfigRaw(raw.raw ?? '');
    setWarnings(raw.warnings ?? []);
  }, [request]);

  const loadIdentity = useCallback(async () => {
    const raw = (await request('GET', '/api/identity')) as {
      files?: Record<string, string>;
      home?: string;
    };
    const files = raw.files ?? {};
    setIdentityFiles(files);
    setIdentityHome(raw.home ?? '');
    setIdentityDraft(files[identityFile] ?? '');
  }, [request, identityFile]);

  const loadLogs = useCallback(
    async (name: 'service' | 'restart') => {
      const raw = (await request('GET', `/api/logs?name=${name}&tail=200`)) as { lines?: string[] };
      setLogName(name);
      setLogs(raw.lines ?? []);
    },
    [request],
  );

  const loadWorkspaces = useCallback(async () => {
    const raw = (await request('GET', '/api/local-workspaces')) as {
      items?: { name: string; url?: string | null; running?: boolean; active?: boolean }[];
    };
    setLocalWorkspaces(raw.items ?? []);
  }, [request]);

  const loadStatus = useCallback(async () => {
    const raw = (await request('GET', '/api/import/opencode/status')) as ImportStatus;
    setStatus(raw);
    return raw;
  }, [request]);

  useEffect(() => {
    void loadServers().catch(() => undefined);
    void loadConfig().catch(() => undefined);
    void loadStatus().catch(() => undefined);
    void loadIdentity().catch(() => undefined);
    void loadLogs('service').catch(() => undefined);
    void loadWorkspaces().catch(() => undefined);
  }, [loadServers, loadConfig, loadStatus, loadIdentity, loadLogs, loadWorkspaces]);

  useEffect(
    () => () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
    },
    [],
  );

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await task();
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }, []);

  const serverAction = (name: string, action: 'start' | 'stop' | 'restart') =>
    run(async () => {
      await request('POST', `/api/mcp/servers/${encodeURIComponent(name)}/${action}`);
      await loadServers();
    });

  const selectServer = (name: string) =>
    run(async () => {
      setSelected(name);
      const [toolRaw, logRaw] = await Promise.all([
        request('GET', `/api/mcp/servers/${encodeURIComponent(name)}/tools`),
        request('GET', `/api/mcp/servers/${encodeURIComponent(name)}/logs?limit=80`),
      ]);
      setTools(((toolRaw as { items?: McpTool[] }).items ?? []).filter(Boolean));
      setLogs((logRaw as { lines?: string[] }).lines ?? []);
    });

  const saveConfig = () =>
    run(async () => {
      await request('PUT', '/api/mcp/config', { raw: configRaw });
      await loadConfig();
      await request('POST', '/api/mcp/reload');
      await loadServers();
      setNotice({ ok: true, text: t('connectors.mcp.saved') });
    });

  const startImport = () =>
    run(async () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
      pollRef.current = window.setInterval(() => {
        void loadStatus().catch(() => undefined);
      }, 1000);
      try {
        const raw = (await request('POST', '/api/import/opencode', {
          dry_run: false,
          include_config: true,
        })) as { sessions_imported?: number; messages_imported?: number };
        await loadStatus();
        setNotice({
          ok: true,
          text: t('connectors.import.done', {
            sessions: raw.sessions_imported ?? 0,
            messages: raw.messages_imported ?? 0,
          }),
        });
      } finally {
        if (pollRef.current !== null) window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    });

  const scanImport = () =>
    run(async () => {
      const raw = (await request('POST', '/api/import/opencode', {
        dry_run: true,
        include_config: false,
      })) as { sessions_scanned?: number; messages_scanned?: number };
      const sessions = raw.sessions_scanned ?? 0;
      const messages = raw.messages_scanned ?? 0;
      setNotice({
        ok: true,
        text: t('connectors.import.scanned', { sessions, messages }),
      });
    });

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="modal connectors"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        onMouseDown={(event) => event.stopPropagation()}
        data-testid="settings-dialog"
      >
        <div className="connectors-head">
          <h2>{t('settings.title')}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t('action.close')}>
            ×
          </button>
        </div>
        <div className="connectors-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'appearance'}
            className={tab === 'appearance' ? 'is-current' : ''}
            onClick={() => setTab('appearance')}
            data-testid="settings-tab-appearance"
          >
            {t('settings.tab.appearance')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'mcp'}
            className={tab === 'mcp' ? 'is-current' : ''}
            onClick={() => setTab('mcp')}
            data-testid="connectors-tab-mcp"
          >
            {t('connectors.tab.mcp')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'import'}
            className={tab === 'import' ? 'is-current' : ''}
            onClick={() => setTab('import')}
            data-testid="connectors-tab-import"
          >
            {t('connectors.tab.import')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'identity'}
            className={tab === 'identity' ? 'is-current' : ''}
            onClick={() => setTab('identity')}
            data-testid="connectors-tab-identity"
          >
            {t('connectors.tab.identity')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'service'}
            className={tab === 'service' ? 'is-current' : ''}
            onClick={() => setTab('service')}
            data-testid="connectors-tab-service"
          >
            {t('connectors.tab.service')}
          </button>
        </div>

        {notice && (
          <p className={notice.ok ? 'connectors-notice is-ok' : 'connectors-notice is-error'}>
            {notice.text}
          </p>
        )}

        {tab === 'appearance' && (
          <div className="connectors-body">
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">{t('settings.appearance.theme')}</span>
                <span className="muted small">{t('settings.appearance.themeHint')}</span>
              </div>
              <ThemeToggle />
            </div>
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">{t('settings.appearance.language')}</span>
                <span className="muted small">{t('settings.appearance.languageHint')}</span>
              </div>
              <LangToggle />
            </div>
          </div>
        )}

        {tab === 'mcp' && (
          <div className="connectors-body">
            <div className="connectors-list">
              <div className="connectors-list-head">
                <span>{t('connectors.mcp.servers')}</span>
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() => void run(loadServers)}
                  disabled={busy}
                >
                  {t('connectors.refresh')}
                </button>
              </div>
              {servers.length === 0 && <p className="muted small">{t('connectors.mcp.empty')}</p>}
              {servers.map((server) => (
                <div
                  key={server.name}
                  className={selected === server.name ? 'connectors-row is-current' : 'connectors-row'}
                  data-testid={`mcp-server-${server.name}`}
                >
                  <button
                    type="button"
                    className="connectors-row-main"
                    onClick={() => void selectServer(server.name)}
                  >
                    <span className="connectors-row-name">{server.name}</span>
                    <span className="connectors-row-meta">
                      {server.state}
                      {server.tool_count ? ` · ${server.tool_count} ${t('connectors.mcp.toolsUnit')}` : ''}
                    </span>
                    {server.error && <span className="connectors-row-error">{server.error}</span>}
                  </button>
                  <span className="connectors-row-actions">
                    <button type="button" className="btn small ghost" disabled={busy} onClick={() => void serverAction(server.name, 'start')}>
                      {t('connectors.mcp.start')}
                    </button>
                    <button type="button" className="btn small ghost" disabled={busy} onClick={() => void serverAction(server.name, 'stop')}>
                      {t('connectors.mcp.stop')}
                    </button>
                    <button type="button" className="btn small ghost" disabled={busy} onClick={() => void serverAction(server.name, 'restart')}>
                      {t('connectors.mcp.restart')}
                    </button>
                  </span>
                </div>
              ))}
            </div>

            {selected && (
              <div className="connectors-detail">
                <h3>{t('connectors.mcp.tools')}</h3>
                {tools.length === 0 ? (
                  <p className="muted small">{t('connectors.mcp.noTools')}</p>
                ) : (
                  <ul className="connectors-tools">
                    {tools.map((tool) => (
                      <li key={tool.name}>
                        <code>{tool.name}</code>
                        {tool.description ? ` — ${tool.description}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
                <h3>{t('connectors.mcp.logs')}</h3>
                <pre className="connectors-logs">{logs.join('\n') || t('connectors.mcp.noLogs')}</pre>
              </div>
            )}

            <div className="connectors-config">
              <h3>
                {t('connectors.mcp.config')} <code>{configPath}</code>
              </h3>
              {warnings.length > 0 && <p className="connectors-warn">{warnings.join(' · ')}</p>}
              <textarea
                className="connectors-config-raw"
                value={configRaw}
                spellCheck={false}
                onChange={(event) => setConfigRaw(event.target.value)}
                placeholder={'{\n  "mcpServers": {}\n}'}
                data-testid="mcp-config-raw"
              />
              <div className="modal-actions">
                <button type="button" className="btn small primary" disabled={busy} onClick={() => void saveConfig()}>
                  {t('action.save')}
                </button>
              </div>
            </div>
          </div>
        )}

        {tab === 'import' && (
          <div className="connectors-body">
            <p className="muted small">{t('connectors.import.body')}</p>
            <div className="modal-actions">
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => void scanImport()}>
                {t('connectors.import.scan')}
              </button>
              <button type="button" className="btn small primary" disabled={busy} onClick={() => void startImport()}>
                {t('connectors.import.run')}
              </button>
            </div>
            <dl className="connectors-status">
              <dt>{t('connectors.import.state')}</dt>
              <dd>{status?.running ? t('connectors.import.running') : t('connectors.import.idle')}</dd>
              <dt>{t('connectors.import.sessions')}</dt>
              <dd>{status?.processed_sessions ?? status?.counts?.sessions ?? 0}</dd>
              <dt>{t('connectors.import.messages')}</dt>
              <dd>{status?.processed_messages ?? status?.counts?.messages ?? 0}</dd>
            </dl>
          </div>
        )}

        {tab === 'identity' && (
          <div className="connectors-body">
            <p className="muted small">
              {t('connectors.identity.body', { home: identityHome })}
            </p>
            <div className="connectors-tabs">
              {['IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md'].map((name) => (
                <button
                  key={name}
                  type="button"
                  className={identityFile === name ? 'is-current' : ''}
                  onClick={() => {
                    setIdentityFile(name);
                    setIdentityDraft(identityFiles[name] ?? '');
                  }}
                >
                  {name}
                </button>
              ))}
            </div>
            <textarea
              className="connectors-config-raw"
              value={identityDraft}
              spellCheck={false}
              onChange={(event) => setIdentityDraft(event.target.value)}
              data-testid="identity-editor"
            />
            <div className="modal-actions">
              <button
                type="button"
                className="btn small primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await request('PUT', '/api/identity', {
                      file: identityFile,
                      content: identityDraft,
                    });
                    setIdentityFiles((current) => ({ ...current, [identityFile]: identityDraft }));
                    setNotice({ ok: true, text: t('connectors.identity.saved') });
                  })
                }
              >
                {t('action.save')}
              </button>
            </div>
          </div>
        )}

        {tab === 'service' && (
          <div className="connectors-body">
            <div className="connectors-tabs">
              {(['service', 'restart'] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  className={logName === name ? 'is-current' : ''}
                  onClick={() => void run(async () => { await loadLogs(name); })}
                >
                  {t('connectors.service.logName', { name })}
                </button>
              ))}
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => void run(async () => { await loadLogs(logName); })}>
                {t('connectors.refresh')}
              </button>
            </div>
            <pre className="connectors-logs" data-testid="service-logs">
              {logs.join('\n') || t('connectors.service.noLogs')}
            </pre>
            <h3>{t('connectors.service.workspaces')}</h3>
            {localWorkspaces.length === 0 ? (
              <p className="muted small">{t('connectors.service.noWorkspaces')}</p>
            ) : (
              <ul className="connectors-tools">
                {localWorkspaces.map((workspace) => (
                  <li key={workspace.name}>
                    <code>{workspace.name}</code>
                    {workspace.active ? ` · ${t('connectors.service.active')}` : ''}
                    {` · ${workspace.running ? t('connectors.service.running') : t('connectors.service.stopped')}`}
                    {workspace.url ? ` · ${workspace.url}` : ''}
                  </li>
                ))}
              </ul>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="btn small ghost"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t('connectors.service.restartConfirm'))) {
                    void run(async () => {
                      await request('POST', '/api/service/restart', { wait: false });
                      setNotice({ ok: true, text: t('connectors.service.restarting') });
                    });
                  }
                }}
              >
                {t('connectors.service.restart')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
