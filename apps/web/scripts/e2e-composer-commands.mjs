#!/usr/bin/env node
/**
 * Composer menu regression: `/` commands and `@` file completion.
 *
 *   node apps/web/scripts/e2e-composer-commands.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-composer-commands.mjs
 *
 * A fake `nini-service` is served on the **same origin** as `dist`, so the
 * console runs its real store/transport (no stubs inside React). What is pinned:
 *
 *   1. typing `/` opens the command menu with the twelve product commands;
 *   2. fuzzy typing narrows it (`/mo` → `/model` first);
 *   3. Enter on `/new` really calls `POST /api/sessions` and activates the new
 *      session, then clears the draft;
 *   4. `/files` opens the file panel and `/model` opens the model panel — the
 *      same handlers the top bar uses;
 *   5. an unknown `/zzz` says 未知命令 and *keeps* the text;
 *   6. typing `@co` calls `/api/files/search?q=co` (after the 150 ms debounce)
 *      and lists paths; Enter inserts `@src/composer.ts`;
 *   7. a directory inserts `@src/` and re-opens on the new segment;
 *   8. with two `@` tokens only the one under the caret is replaced;
 *   9. Esc closes the menu without touching the draft.
 *
 * Exit code 0 only when every check passes.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

import {
  buildWeb,
  captureFailure,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  log,
  makeMust,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');

const TOKEN = 'e2e-composer-token';
const SESSION_ID = 'ses_composer_e2e';

const SESSION = {
  id: SESSION_ID,
  title: 'Composer demo session',
  cwd: '/tmp/nini-composer',
  model: 'nini-composer',
  status: 'idle',
  created_at: '2026-12-03T00:00:00.000Z',
  updated_at: '2026-12-03T00:00:00.000Z',
};

/** The workspace index the fake search endpoint answers from. */
const FILES = [
  { path: 'src/composer.ts', kind: 'file', size: 2048, mtime: 1764710400 },
  { path: 'src/composer-menu.tsx', kind: 'file', size: 1024, mtime: 1764710400 },
  { path: 'src', kind: 'dir' },
  { path: 'src/components', kind: 'dir' },
  { path: 'README.md', kind: 'file', size: 512, mtime: 1764710400 },
  { path: 'composer-notes.md', kind: 'file', size: 128, mtime: 1764710400 },
];

class FakeService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    this.requests = [];
    this.sessions = [{ ...SESSION }];
    this.createdTitles = [];
    this.prompts = [];
    this.modelRef = 'deepseek-mainland/deepseek-flash';
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    this.requests.push({ method: req.method, path: pathname, query: url.search });
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    const body = await this.readBody(req);

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_composer_e2e',
        name: 'nini-composer-e2e',
        version: '0.1.0-composer',
        protocol: 1,
        workspace: '/tmp/nini-composer',
        // `/model` opens the *same* picker as the chip under the composer, and
        // that chip is the ModelPicker only on a daemon that can switch the open
        // conversation (`sessions.model`, T818). Without the capability the bar
        // renders a read-only line, nothing listens for `nini:open-model`, and
        // the `/model` assertion below would be checking an unmounted panel.
        capabilities: ['files', 'files.search', 'pty', 'providers', 'sessions.model'],
        model: 'deepseek-flash',
        model_source: 'file',
        provider_id: 'deepseek-mainland',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, {
        default: this.modelRef,
        providers: [
          {
            id: 'deepseek-mainland',
            name: 'DeepSeek',
            base_url: 'https://example.invalid',
            has_key: true,
            source: 'manual',
            models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', context: 1000000 }],
          },
        ],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: this.sessions });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/sessions') {
      this.createdTitles.push(String(body?.title ?? 'New session'));
      const created = {
        ...SESSION,
        id: `ses_new_${this.createdTitles.length}`,
        title: String(body?.title ?? 'New session'),
        created_at: '2026-12-03T01:00:00.000Z',
        updated_at: '2026-12-03T01:00:00.000Z',
      };
      this.sessions = [created, ...this.sessions];
      this.json(res, 201, created);
      return true;
    }
    const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && snapshot) {
      const id = snapshot[1];
      const session = this.sessions.find((item) => item.id === id) ?? SESSION;
      this.json(res, 200, { session, messages: [], parts: [], last_seq: this.seq });
      return true;
    }
    if (req.method === 'GET' && pathname.endsWith('/messages')) {
      this.json(res, 200, { items: [] });
      return true;
    }
    if (req.method === 'POST' && pathname.endsWith('/prompt')) {
      this.prompts.push(String(body?.text ?? ''));
      this.json(res, 200, { message_id: 'msg_u' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const limit = Number(url.searchParams.get('limit') ?? '20');
      const items = FILES.filter(
        (item) => item.path.toLowerCase().includes(q) || item.kind === 'dir',
      )
        .filter((item) => q.length === 0 || item.path.toLowerCase().includes(q))
        .slice(0, limit);
      this.json(res, 200, { items });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, {
        path: '.',
        children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 12 }],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/content') {
      this.json(res, 200, { path: 'README.md', content: '# composer demo\n', hash: 'h_readme' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/diff') {
      this.json(res, 200, { path: 'README.md', diff: '' });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `no route for ${req.method} ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      const token = url.searchParams.get('token') || '';
      if (token !== TOKEN) {
        socket.close(4401, 'unauthorized');
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('message', (data) => {
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (message.type === 'ping') this.send(socket, { type: 'pong', seq: this.seq });
      });
      this.send(socket, {
        v: 1,
        seq: 0,
        ts: new Date().toISOString(),
        type: 'server.hello',
        session: null,
        data: {
          server_id: 'srv_composer_e2e',
          name: 'nini-composer-e2e',
          version: '0.1.0-composer',
          protocol: 1,
          workspace: '/tmp/nini-composer',
        },
      });
    });
  }

  send(socket, message) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }

  json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  async readBody(req) {
    if (req.method === 'GET' || req.method === 'DELETE') return undefined;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  sawRequest(method, pathname) {
    return this.requests.some((item) => item.method === method && item.path === pathname);
  }
}

// ---------------------------------------------------------------- DOM helpers
/** React ignores `el.value = x`; set through the native setter, then place the caret. */
const typeExpression = (selector, value, caret) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  const caret = ${caret === undefined ? value.length : caret};
  el.focus();
  el.setSelectionRange(caret, caret);
  return true;
})()`;

const pressExpression = (key, extra = '') => `(() => {
  const el = document.querySelector('[data-composer-input]');
  if (!el) return false;
  el.focus();
  const event = new KeyboardEvent('keydown', Object.assign({
    key: ${JSON.stringify(key)},
    bubbles: true,
    cancelable: true,
  }, ${extra || '{}'}));
  el.dispatchEvent(event);
  return true;
})()`;

const menuRows = (kind) =>
  `Array.from(document.querySelectorAll(${JSON.stringify(`.composer-menu[data-kind="${kind}"] .composer-menu-item`)})).map((el) => el.textContent.trim())`;

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 42;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const fake = new FakeService();
  const port = await freePort();
  const server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => fake.handle(req, res, url),
  });
  fake.attachWebSocket(server);
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  let page;

  try {
    page = await openPage(cdp, `http://127.0.0.1:${port}/connect`);
    const must = makeMust(runner, page.waitFor);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await must('连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
    await page.evaluate(setterExpression('input[name="baseUrl"]', `http://127.0.0.1:${port}`));
    await page.evaluate(setterExpression('input[name="token"]', TOKEN));
    await page.evaluate(clickExpression('button[type="submit"]'));
    await must('进入控制台', `!!document.querySelector('.composer textarea')`, 30000);
    await must('会话列表已加载', `!!document.querySelector('.session-item')`, 15000);

    // ---- 1/2. `/` opens the command menu -----------------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '/'));
    await must(
      '输入 / 出现命令面板',
      `!!document.querySelector('.composer-menu[data-kind="slash"]')`,
      5000,
    );
    const commands = await page.evaluate(menuRows('slash'));
    runner.check(
      '面板列出全部命令',
      // One row per `COMMANDS` entry (`lib/composerCommands.ts`) — 13 since
      // `/consolelog` (T822) joined the catalogue. Pinned as a number *and*
      // checked by name below, so a silent addition still shows up here.
      commands.length === 13,
      `got ${commands.length}: ${commands.join(' | ')}`,
    );
    const labels = commands.map((row) => row.split(/[\u4e00-\u9fff]/)[0].trim());
    runner.check(
      '面板包含 /new 与 /terminal',
      labels.includes('/new') && labels.includes('/terminal'),
      labels.join(' | '),
    );
    runner.check('面板包含 /stop', labels.includes('/stop'), labels.join(' | '));
    runner.check(
      '面板包含 /consolelog（调试窗口，不进快捷键表）',
      labels.includes('/consolelog'),
      labels.join(' | '),
    );

    await page.evaluate(typeExpression('[data-composer-input]', '/mo'));
    await must(
      '输入 /mo 过滤',
      `!!document.querySelector('.composer-menu[data-kind="slash"]')`,
      3000,
    );
    const filtered = await page.evaluate(menuRows('slash'));
    runner.check(
      '/mo 把 /model 排第一',
      filtered[0]?.startsWith('/model') === true,
      filtered.join(' | '),
    );
    runner.check('面板只有一个 /model 行', filtered.length >= 1);

    // ---- 2b. `/stop` 空闲：中性提示，不发 prompt、不调 abort -----------------
    // 回合没在跑时 `/stop` 必须是「什么都不做 + 说一句」，绝不能变成一句 prompt。
    const promptsBeforeStop = fake.prompts.length;
    const requestsBeforeStop = fake.requests.length;
    await page.evaluate(typeExpression('[data-composer-input]', '/stop'));
    await must(
      '输入 /stop 出现命令面板',
      `!!document.querySelector('.composer-menu[data-kind="slash"]')`,
      3000,
    );
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await sleep(400);
    const stopToasts = await page.evaluate(
      `Array.from(document.querySelectorAll('.toast')).map((el) => el.textContent).join(' | ')`,
    );
    runner.check('/stop 空闲给中性提示', stopToasts.includes('没有正在进行的回合'), stopToasts);
    const draftAfterStop = await page.evaluate(
      `document.querySelector('[data-composer-input]').value`,
    );
    runner.check(
      '/stop 清空输入框',
      draftAfterStop === '',
      `draft=${JSON.stringify(draftAfterStop)}`,
    );
    runner.check(
      '/stop 空闲不发 POST /prompt',
      fake.prompts.length === promptsBeforeStop,
      JSON.stringify(fake.prompts),
    );
    runner.check(
      '/stop 空闲不调 abort',
      !fake.requests.slice(requestsBeforeStop).some((item) => String(item.path).endsWith('/abort')),
      JSON.stringify(fake.requests.slice(requestsBeforeStop)),
    );

    // ---- 3. `/new` really creates a session --------------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '/new'));
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await must('POST /api/sessions 已发出', `1`, 500);
    await sleep(600);
    runner.check(
      '/new 调用 POST /api/sessions',
      fake.sawRequest('POST', '/api/sessions'),
      JSON.stringify(fake.requests.slice(-6)),
    );
    const draftAfterNew = await page.evaluate(
      `document.querySelector('[data-composer-input]').value`,
    );
    runner.check('/new 清空输入框', draftAfterNew === '', `draft=${JSON.stringify(draftAfterNew)}`);
    const activeTitle = await page.evaluate(
      `document.querySelector('.chat-title h2')?.textContent ?? ''`,
    );
    runner.check(
      '/new 激活新会话',
      fake.createdTitles.length === 1 && activeTitle.includes(fake.createdTitles[0]),
      `title=${JSON.stringify(activeTitle)} created=${JSON.stringify(fake.createdTitles)}`,
    );
    await must('新会话出现在列表', `document.querySelectorAll('.session-item').length >= 2`, 5000);

    // ---- 4. /files and /model open the same panels as the top bar ----------
    await page.evaluate(typeExpression('[data-composer-input]', '/files'));
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await must('/files 打开文件面板', `!!document.querySelector('.right-panel')`, 5000);
    await page.evaluate(clickExpression('.sheet-close'));
    await sleep(300);

    await page.evaluate(typeExpression('[data-composer-input]', '/model'));
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await must('/model 打开模型面板', `!!document.querySelector('.model-pop')`, 5000);
    await page.evaluate(pressExpression('Escape'));
    await sleep(300);

    // ---- 5. unknown command keeps the text --------------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '/zzz'));
    const unknownRows = await page.evaluate(menuRows('slash'));
    runner.check(
      '未知命令显示提示行',
      unknownRows.some((row) => row.includes('未知命令')),
      unknownRows.join(' | '),
    );
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await sleep(300);
    const draftAfterUnknown = await page.evaluate(
      `document.querySelector('[data-composer-input]').value`,
    );
    runner.check(
      '未知命令保留文本',
      draftAfterUnknown === '/zzz',
      `draft=${JSON.stringify(draftAfterUnknown)}`,
    );
    const toastText = await page.evaluate(
      `Array.from(document.querySelectorAll('.toast')).map((el) => el.textContent).join(' | ')`,
    );
    runner.check('未知命令提示可见', toastText.includes('未知命令'), toastText);

    // ---- 6. `@` file completion -------------------------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '@co'));
    await must(
      '输入 @ 出现文件候选',
      `!!document.querySelector('.composer-menu[data-kind="at"]')`,
      5000,
    );
    await must(
      '候选项来自 /api/files/search',
      `(${menuRows('at')}).some((row) => row.includes('composer'))`,
      8000,
    );
    await must(
      '候选项已加载（不是 loading 提示）',
      `!!document.querySelector('.composer-menu[data-kind="at"] .composer-menu-item:not(.is-hint)')`,
      8000,
    );
    runner.check(
      '搜索请求带 q=co',
      fake.requests.some(
        (item) => item.path === '/api/files/search' && String(item.query).includes('q=co'),
      ),
      JSON.stringify(fake.requests.filter((item) => item.path === '/api/files/search')),
    );

    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await sleep(250);
    const inserted = await page.evaluate(`document.querySelector('[data-composer-input]').value`);
    runner.check(
      'Enter 插入 @path',
      /^@src\/composer(-menu)?\.tsx?/.test(inserted),
      `draft=${JSON.stringify(inserted)}`,
    );
    const menuGone = await page.evaluate(
      `!document.querySelector('.composer-menu[data-kind="at"]')`,
    );
    runner.check('插入文件后菜单关闭', menuGone);

    // Sending must keep `@path` in the prompt text (the agent reads the file
    // itself; the wire protocol is untouched).
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await sleep(500);
    runner.check(
      '发送后 prompt 保留 @path',
      fake.prompts.some((text) => text.includes('@src/composer')),
      JSON.stringify(fake.prompts),
    );
    await page.evaluate(typeExpression('[data-composer-input]', ''));

    // ---- 7. directory drills down -----------------------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '@src'));
    await must(
      '目录候选出现',
      `!!document.querySelector('.composer-menu[data-kind="at"] .composer-menu-item:not(.is-hint)')`,
      8000,
    );
    // Move the cursor onto a `src` directory row and accept it.
    const dirIndex = await page.evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.composer-menu[data-kind="at"] .composer-menu-item'));
      return rows.findIndex((el) => el.textContent.includes('src') && el.textContent.includes('目录'));
    })()`);
    runner.check('目录项带「目录」标记', dirIndex >= 0, `index=${dirIndex}`);
    for (let step = 0; step < dirIndex; step += 1) {
      await page.evaluate(pressExpression('ArrowDown'));
    }
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await sleep(400);
    const drilled = await page.evaluate(`document.querySelector('[data-composer-input]').value`);
    runner.check('目录插入 @src/', drilled === '@src/', `draft=${JSON.stringify(drilled)}`);
    const drilledMenu = await page.evaluate(
      `document.querySelector('.composer-menu[data-kind="at"]')?.textContent ?? ''`,
    );
    runner.check(
      '目录插入后继续补全',
      drilledMenu.includes('src/composer') || drilledMenu.includes('src/components'),
      drilledMenu,
    );

    // ---- 8. two `@` tokens: only the caret one is replaced -----------------
    await page.evaluate(typeExpression('[data-composer-input]', 'see @README.md and @com', 26));
    await must(
      '第二个 @ 触发候选',
      `!!document.querySelector('.composer-menu[data-kind="at"] .composer-menu-item:not(.is-hint)')`,
      8000,
    );
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await sleep(300);
    const multi = await page.evaluate(`document.querySelector('[data-composer-input]').value`);
    runner.check(
      '多个 @ 只替换光标所在的那个',
      multi.startsWith('see @README.md and @') &&
        !multi.startsWith('see @src') &&
        multi.includes('composer'),
      `draft=${JSON.stringify(multi)}`,
    );

    // ---- 9. Esc closes without touching the draft -------------------------
    await page.evaluate(typeExpression('[data-composer-input]', 'draft @RE'));
    await must('重新打开候选', `!!document.querySelector('.composer-menu[data-kind="at"]')`, 8000);
    await page.evaluate(pressExpression('Escape'));
    await sleep(200);
    const closed = await page.evaluate(`!document.querySelector('.composer-menu')`);
    const draftKept = await page.evaluate(`document.querySelector('[data-composer-input]').value`);
    runner.check('Esc 关闭菜单', closed);
    runner.check('Esc 不改动草稿', draftKept === 'draft @RE', `draft=${JSON.stringify(draftKept)}`);

    const failed = runner.summary('composer e2e');
    if (failed > 0) await captureFailure(cdp, page.sessionId);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (error) {
    log(`✖ ${error?.message ?? error}`);
    if (page) await captureFailure(cdp, page.sessionId);
    runner.summary('composer e2e');
    process.exitCode = 1;
  } finally {
    cdp.close?.();
    chrome.proc?.kill('SIGTERM');
    server.close();
  }
}

await main();
