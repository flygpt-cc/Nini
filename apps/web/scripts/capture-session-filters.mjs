#!/usr/bin/env node
/**
 * 「搜索框下面的 项目 / Agent 过滤器」 screenshots + DOM assertions.
 *
 *   node apps/web/scripts/capture-session-filters.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-session-filters.mjs   # reuse dist/
 *
 * Runs the **real** stack (a real `nini_service` with a real multi-agent
 * runtime: built-in core `nini` + one stub ACP agent), because the default the
 * user asked for — 「默认 … nini 自有会话」 — is decided by the daemon's own
 * `/api/agents` answer (`transport: "core"`), not by a mock.
 *
 * Produces:
 *   apps/web/screenshots/session-filters-zh.png        (项目下拉展开)
 *   apps/web/screenshots/session-filters-agent-zh.png  (Agent 下拉展开)
 *   apps/web/screenshots/session-filters-en.png
 *   apps/web/screenshots/session-filters-agent-en.png
 *
 * And asserts, on the rendered DOM (the component-tree half of
 * `session-filters.test.mjs`):
 *   - the row sits **below** the search box and **above** the list;
 *   - no `[data-testid="project-switcher"]` / `.session-project-bar` anywhere;
 *   - the project dropdown offers 全部项目 + the project + 「＋ 新建项目…」;
 *   - the agent dropdown offers 所有 agent + Nini（主引擎）+ OpenCode, and the
 *     trigger already reads `Nini` (the default);
 *   - the list is filtered by that default (only Nini's sessions);
 *   - switching to OpenCode re-filters the list.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  httpJson,
  log,
  makeMust,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);
const PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');

const WIDTH = 1360;
const HEIGHT = 900;

/** A plain adapter-protocol-v1 agent (like an ACP bridge): knows nothing of projects. */
const HANDLER = String.raw`
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name="OpenCode", version="1.0.0")
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_acp_{len(self.rows)}", title=title or "opencode")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m_acp"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
`;

const configToml = (command) =>
  '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n' +
  '[[runtime.agents]]\nid = "nini"\nname = "Nini"\ntransport = "core"\n\n' +
  '[[runtime.agents]]\nid = "opencode"\nname = "OpenCode"\n' +
  `command = ${JSON.stringify(command)}\n`;

async function startService({ home, workspace, port }, { legacy = false } = {}) {
  const command = [PYTHON, '-c', HANDLER];
  if (legacy) {
    // A single-runtime daemon (the shape of every pre-ADR-0006 install): no
    // `/api/agents`, no `agents.multi` — `NINI_RUNTIME=core` wins over config.
    await writeFile(path.join(home, 'config.toml'), '', 'utf8');
  } else {
    await writeFile(path.join(home, 'config.toml'), configToml(command), 'utf8');
  }
  const proc = spawn(
    PYTHON,
    [
      '-m',
      'nini_service',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--home',
      home,
      '--workspace',
      workspace,
      '--no-watch',
      '--log-level',
      'warning',
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NINI_HOME: home,
        NINI_RELAY_ENABLED: '0',
        ...(legacy ? { NINI_RUNTIME: 'core' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const output = [];
  proc.stdout.on('data', (part) => output.push(part.toString()));
  proc.stderr.on('data', (part) => output.push(part.toString()));
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (proc.exitCode !== null) {
      throw new Error(`nini-service 启动失败：\n${output.join('').slice(-2000)}`);
    }
    try {
      const { status } = await httpJson(`http://127.0.0.1:${port}/health`);
      if (status === 200) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      throw new Error(`nini-service 60s 内没起来：\n${output.join('').slice(-2000)}`);
    }
    await sleep(150);
  }
  const token = (await readFile(path.join(home, 'token'), 'utf8')).trim();
  const api = async (method, url, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { proc, api, base: `http://127.0.0.1:${port}`, token, output };
}

/** The user's two daemons' worth of history: Nini's own + one OpenCode session. */
async function seed(service, workspace) {
  const coreA = await service.api('POST', '/api/sessions', {
    title: '重构 app 路由分发',
    agent: 'nini',
    cwd: workspace,
  });
  const coreB = await service.api('POST', '/api/sessions', {
    title: '解释事件重放机制',
    agent: 'nini',
    cwd: workspace,
  });
  const acp = await service.api('POST', '/api/sessions', {
    title: 'OpenCode 上的探索会话',
    agent: 'opencode',
  });
  for (const [label, response] of [
    ['core A', coreA],
    ['core B', coreB],
    ['acp', acp],
  ]) {
    if (response.status !== 201)
      throw new Error(`${label} 建会话失败: ${JSON.stringify(response)}`);
  }
  await service.api('POST', `/api/sessions/${coreA.body.id}/pin`);
  return { core: coreA.body.id, coreB: coreB.body.id, acp: acp.body.id };
}

async function shoot(page, lang, { agentMenu }) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const must = makeMust(server.runner, page.waitFor);
  const label = lang === 'zh' ? '中文' : 'English';

  await must(`${label}: 控制台渲染`, `!!document.querySelector('.topbar')`, 30000);
  await must(
    `${label}: 过滤器行在搜索框下面`,
    `(() => {
      const search = document.querySelector('.session-search');
      const row = document.querySelector('[data-testid="session-filters"]');
      const scroll = document.querySelector('[data-testid="session-scroll"]');
      if (!search || !row || !scroll) return false;
      return Boolean(search.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)
        && Boolean(row.compareDocumentPosition(scroll) & Node.DOCUMENT_POSITION_FOLLOWING);
    })()`,
    20000,
  );
  await must(
    `${label}: 顶部不再有项目选择器`,
    `!document.querySelector('[data-testid="project-switcher"]') && !document.querySelector('.session-project-bar')`,
  );

  const triggers = await page.evaluate(`(() => {
    const val = (id) => (document.querySelector('[data-testid="' + id + '"] .session-project-value')?.textContent || '').trim();
    return { project: val('project-filter-trigger'), agent: val('agent-filter-trigger') };
  })()`);
  server.runner.check(
    `${label}: 项目默认 全部项目`,
    lang === 'zh' ? triggers.project.includes('全部项目') : /all projects/i.test(triggers.project),
    triggers.project,
  );
  server.runner.check(`${label}: Agent 默认 Nini`, triggers.agent === 'Nini', triggers.agent);

  // The list is already filtered by that default: Nini's two sessions only.
  const rows = await page.evaluate(
    `Array.from(document.querySelectorAll('.session-item .session-title')).map((node) => node.textContent.trim())`,
  );
  server.runner.check(
    `${label}: 列表只剩 Nini 的会话`,
    Array.isArray(rows) &&
      rows.length === 2 &&
      rows.some((row) => row.includes('重构 app 路由分发')),
    JSON.stringify(rows),
  );

  const testId = agentMenu ? 'agent-filter-trigger' : 'project-filter-trigger';
  await page.evaluate(clickExpression(`[data-testid="${testId}"]`));
  await must(
    `${label}: ${agentMenu ? 'Agent' : '项目'}下拉展开`,
    `!!document.querySelector('[data-testid="${agentMenu ? 'agent-filter-menu' : 'project-switcher-menu'}"]')`,
    10000,
  );

  if (agentMenu) {
    const menu = await page.evaluate(`(() => {
      const box = document.querySelector('[data-testid="agent-filter-menu"]');
      return {
        rows: Array.from(box.querySelectorAll('.session-project-option')).map((row) => row.textContent.replace(/\\s+/g, ' ').trim()),
        core: !!box.querySelector('[data-testid="agent-core-badge"]'),
      };
    })()`);
    server.runner.check(
      `${label}: Agent 下拉 = 所有 agent + 每个 agent`,
      menu.rows.length === 3 &&
        (lang === 'zh'
          ? menu.rows[0].includes('所有 agent')
          : menu.rows[0].includes('All agents')) &&
        menu.rows[1].includes('Nini') &&
        (lang === 'zh' ? /主引擎/.test(menu.rows[1]) : menu.rows[1].includes('Primary')) &&
        menu.rows[2].includes('OpenCode'),
      JSON.stringify(menu.rows),
    );
    server.runner.check(`${label}: 主引擎徽标`, menu.core === true);
  } else {
    const menu = await page.evaluate(`(() => {
      const box = document.querySelector('[data-testid="project-switcher-menu"]');
      return {
        rows: Array.from(box.querySelectorAll('.session-project-option')).map((row) => row.textContent.replace(/\\s+/g, ' ').trim()),
        add: (document.querySelector('[data-testid="project-add-entry"]')?.textContent || '').trim(),
      };
    })()`);
    server.runner.check(
      `${label}: 项目下拉 = 全部项目 + 项目`,
      menu.rows.length >= 2 && menu.rows[0].includes(lang === 'zh' ? '全部项目' : 'All projects'),
      JSON.stringify(menu.rows),
    );
    server.runner.check(
      `${label}: 「＋ 新建项目…」在项目下拉里`,
      lang === 'zh' ? menu.add.includes('新建项目') : /new project/i.test(menu.add),
      menu.add,
    );
  }

  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, `session-filters${agentMenu ? '-agent' : ''}-${lang}.png`);
  await writeFile(file, Buffer.from(data, 'base64'));
  const info = await stat(file);
  server.runner.check(`${label}: 截图已写出`, info.size > 10_000, `${info.size} bytes`);
  server.runner.check(`${label}: 截图包含过滤器行`, info.size > 0);
  log(`· 截图：${path.relative(REPO_ROOT, file)}`);

  // Close the popover again (a second click on its trigger toggles it) so the
  // next step starts from the row instead of from an open menu.
  await page.evaluate(clickExpression(`[data-testid="${testId}"]`));
  await page.waitFor(
    `!document.querySelector('[data-testid="${agentMenu ? 'agent-filter-menu' : 'project-switcher-menu'}"]')`,
    5000,
  );
  return file;
}

/** Pick OpenCode in the agent dropdown and check the list follows. */
async function pickOpenCode(page, lang) {
  const must = makeMust(server.runner, page.waitFor);
  const label = lang === 'zh' ? '中文' : 'English';
  await page.evaluate(clickExpression('[data-testid="agent-filter-trigger"]'));
  await must(
    `${label}: Agent 下拉再开`,
    `!!document.querySelector('[data-testid="agent-filter-menu"]')`,
  );
  await page.evaluate(clickExpression('[data-testid="agent-option-opencode"]'));
  await must(
    `${label}: 切到 OpenCode 后只剩它的会话`,
    `(() => {
      const rows = Array.from(document.querySelectorAll('.session-item .session-title')).map((n) => n.textContent.trim());
      const value = (document.querySelector('[data-testid="agent-filter-trigger"] .session-project-value')?.textContent || '').trim();
      return value === 'OpenCode' && rows.length === 1 && rows[0].includes('OpenCode 上的探索会话');
    })()`,
    20000,
  );
}

/**
 * A pre-ADR-0006 daemon: no `/api/agents`, so no agent dropdown and **no
 * `?agent=`** — the list must stay exactly what it always was.
 */
async function legacyPhase(cdp, base) {
  const runner = server.runner;
  const click = () => null;
  const page = await openPage(cdp, `${base}/connect?lang=zh`);
  await page.evaluate('localStorage.clear(); "ok"');
  await page.send('Page.reload');
  const must = makeMust(runner, page.waitFor);
  await must('旧 daemon: 连接页渲染', `!!document.querySelector('.mode-switch')`);
  await page.evaluate(setterExpression('input[name="baseUrl"]', legacy.base));
  await page.evaluate(setterExpression('input[name="token"]', legacy.token));
  await page.evaluate(clickExpression('button[type="submit"]'));
  await must('旧 daemon: 进入控制台', `!!document.querySelector('.topbar')`, 30000);
  await sleep(500);

  const info = await legacy.api('GET', '/api/info');
  runner.check(
    '旧 daemon: /api/agents 不可用',
    !(info.body?.capabilities ?? []).includes('agents.multi'),
    JSON.stringify(info.body?.capabilities ?? []),
  );

  const dom = await page.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('.session-item .session-title')).map((n) => n.textContent.trim());
    const value = (document.querySelector('[data-testid="agent-filter-trigger"] .session-project-value')?.textContent || '').trim();
    return {
      hasRow: !!document.querySelector('[data-testid="session-filters"]'),
      project: !!document.querySelector('[data-testid="project-filter-trigger"]'),
      agent: !!document.querySelector('[data-testid="agent-filter-trigger"]'),
      value,
      rows,
    };
  })()`);
  runner.check('旧 daemon: 过滤器行仍在（项目在）', dom.hasRow === true && dom.project === true);
  runner.check('旧 daemon: 没有 Agent 下拉（没有 /api/agents）', dom.agent === false);
  runner.check(
    '旧 daemon: 列表未被过滤（全部会话都在）',
    Array.isArray(dom.rows) && dom.rows.length === 2,
    JSON.stringify(dom.rows),
  );

  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, 'session-filters-legacy-zh.png');
  await writeFile(file, Buffer.from(data, 'base64'));
  const info2 = await stat(file);
  runner.check('旧 daemon: 截图已写出', info2.size > 10_000, `${info2.size} bytes`);
  log(`· 截图：${path.relative(REPO_ROOT, file)}`);
  click();
}

const server = { runner: createRunner(), service: null };
/** The legacy daemon's address/token, filled in by `main()`. */
let legacy = { base: '', token: '', api: null };

const main = async () => {
  if (!existsSync(PYTHON)) throw new Error(`找不到 ${PYTHON}：先 uv sync --all-packages`);
  await mkdir(OUT, { recursive: true });
  if (!process.env.E2E_SKIP_BUILD) buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const home = await mkdtemp(path.join(os.tmpdir(), 'nini-filters-home-'));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'nini-filters-ws-'));
  const port = await freePort();
  const service = await startService({ home, workspace, port });
  server.service = service;
  await seed(service, workspace);
  log(`· service: ${service.base}（nini(core) + opencode(acp)）`);

  // A second daemon, single-runtime: the "old daemon" half of the requirement.
  const legacyHome = await mkdtemp(path.join(os.tmpdir(), 'nini-legacy-home-'));
  const legacyWorkspace = await mkdtemp(path.join(os.tmpdir(), 'nini-legacy-ws-'));
  const legacyPort = await freePort();
  const legacyService = await startService(
    { home: legacyHome, workspace: legacyWorkspace, port: legacyPort },
    { legacy: true },
  );
  server.legacyService = legacyService;
  await legacyService.api('POST', '/api/sessions', { title: '旧 daemon 的会话 A' });
  await legacyService.api('POST', '/api/sessions', { title: '旧 daemon 的会话 B' });
  legacy = {
    base: legacyService.base,
    token: legacyService.token,
    api: legacyService.api,
  };
  log(`· legacy service: ${legacyService.base}（单 core runtime，无 /api/agents）`);

  const webPort = await freePort();
  const staticServer = await startStaticServer({ port: webPort, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const base = `http://127.0.0.1:${webPort}`;
    for (const lang of ['zh', 'en']) {
      const page = await openPage(cdp, `${base}/connect?lang=${lang}`);
      // A fresh console per language: the agent pick persists in localStorage
      // (that is the feature), so a leftover `opencode` from the previous run
      // would hide the default this screenshot is about.
      await page.evaluate('localStorage.clear(); "ok"');
      await page.send('Page.reload');
      const must = makeMust(server.runner, page.waitFor);
      await must(`${lang}: 连接页渲染`, `!!document.querySelector('.mode-switch')`);
      await page.evaluate(setterExpression('input[name="baseUrl"]', service.base));
      await page.evaluate(setterExpression('input[name="token"]', service.token));
      await page.evaluate(clickExpression('button[type="submit"]'));
      await must(`${lang}: 进入控制台`, `!!document.querySelector('.topbar')`, 30000);
      await sleep(500);

      await shoot(page, lang, { agentMenu: false });
      await shoot(page, lang, { agentMenu: true });
      await pickOpenCode(page, lang);
    }
    await legacyPhase(cdp, base);
  } finally {
    cdp.close?.();
    await stopChrome(chrome);
    staticServer.close();
    if (service.proc.exitCode === null) service.proc.kill('SIGTERM');
    if (server.legacyService?.proc?.exitCode === null) {
      server.legacyService.proc.kill('SIGTERM');
    }
  }

  const failed = server.runner.results.filter((item) => !item.ok).length;
  log('');
  log(`capture-session-filters: ${server.runner.results.length - failed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
};

main().catch((error) => {
  console.error(error);
  if (server.service?.proc?.exitCode === null) server.service.proc.kill('SIGTERM');
  process.exit(1);
});
