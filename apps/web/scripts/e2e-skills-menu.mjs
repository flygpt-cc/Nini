#!/usr/bin/env node
/**
 * `@` panel — Skills group end-to-end (real store/transport, fake service).
 *
 *   node apps/web/scripts/e2e-skills-menu.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-skills-menu.mjs
 *
 * A fake `nini-service` on the **same origin** as `dist` so the console runs its
 * real transport; `GET /api/skills` and `GET /api/files/search` are stubbed from
 * one workspace index.
 *
 * T1277 (T1114): step 9 drives Chrome's **own** IME (`Input.imeSetComposition` +
 * `Input.insertText`, not hand-built `CompositionEvent`s). After an IME
 * composition commits `@`, `Composer.finishComposition` yields `text: null`
 * (onChange already synced the intermediate state) and `onCompositionEnd` used
 * to return early on that null, skipping `syncTrigger` — the `@` panel never
 * re-opened. It now re-evaluates the trigger from the DOM caret on that path.
 * Pinned:
 *
 *   1. the first `@` lazily fetches `/api/skills` exactly once and shows both
 *      groups (「文件」 + 「Skills」), each skill row as `◆ name` + one
 *      description line;
 *   2. `@co` shows both groups (file path + skill whose name/description hits);
 *   3. `@sk` shows Skills alone — no file group, and no file search is spent;
 *   4. Enter / Tab on a skill inserts `@skill:<name> ` with the caret at the
 *      end and the panel closed; typing on does not re-open it;
 *   5. the sent prompt still carries `@skill:<name>` (expansion is the
 *      service's job — the composer only writes plain text);
 *   6. Esc closes the panel and keeps the draft;
 *   7. an IME composition keeps the panel shut (compositionstart → `@`);
 *   8. an empty registry renders 「未安装 Skills」 and still sends files fine;
 *   9. 390 px: the panel never overflows the viewport.
 *
 * Screenshots (apps/web/screenshots):
 *   skills-menu-groups.png  — `@co`, both groups, 1360×900 @2x
 *   skills-menu-only.png    — `@sk`, Skills alone, 390×844 @2x
 *   skills-menu-empty.png   — empty registry, 390×844 @2x
 */

import { mkdir, writeFile } from 'node:fs/promises';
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
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const SHOTS = screenshots(WEB_DIR);

const TOKEN = 'e2e-skills-token';
const SESSION_ID = 'ses_skills_e2e';

const SESSION = {
  id: SESSION_ID,
  title: 'Skills demo session',
  cwd: '/tmp/nini-skills',
  model: 'nini-skills',
  status: 'idle',
  created_at: '2026-12-03T00:00:00.000Z',
  updated_at: '2026-12-03T00:00:00.000Z',
};

/** The workspace index behind `/api/files/search`. */
const FILES = [
  { path: 'src/composer.ts', kind: 'file', size: 2048, mtime: 1764710400 },
  { path: 'src/components', kind: 'dir' },
  { path: 'README.md', kind: 'file', size: 512, mtime: 1764710400 },
];

/** The registry behind `/api/skills` — project/nini/remote, one description-less row. */
const SKILLS = [
  {
    name: 'project-lint',
    description: 'Lint the workspace before commit',
    source: 'project',
    triggers: [],
  },
  {
    name: 'code-review',
    description: 'Review a diff before merging',
    source: 'nini',
    triggers: [],
  },
  {
    name: 'release-notes',
    description: 'Turn a git log into release notes',
    source: 'nini',
    triggers: ['changelog'],
  },
  { name: 'deploy', description: 'Ship a service to k8s', source: 'opencode', triggers: [] },
  { name: 'silent-skill', description: '', source: 'opencode', triggers: [] },
];

class FakeService {
  constructor() {
    this.seq = 0;
    this.sockets = new Set();
    this.requests = [];
    this.sessions = [{ ...SESSION }];
    this.prompts = [];
    this.emptySkills = false;
    this.skillsRequests = 0;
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
        server_id: 'srv_skills_e2e',
        name: 'nini-skills-e2e',
        version: '0.1.0-skills',
        protocol: 1,
        workspace: '/tmp/nini-skills',
        capabilities: ['files', 'files.search', 'skills'],
        model: 'deepseek-flash',
        model_source: 'file',
        provider_id: 'deepseek-mainland',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, {
        default: 'deepseek-mainland/deepseek-flash',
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
    if (req.method === 'GET' && pathname === '/api/skills') {
      this.skillsRequests += 1;
      const items = this.emptySkills ? [] : SKILLS;
      this.json(res, 200, { items, count: items.length });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: this.sessions });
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
      const items = FILES.filter((item) => item.path.toLowerCase().includes(q)).slice(0, limit);
      this.json(res, 200, { items });
      return true;
    }
    // The right panel is open on wide screens; these keep it quiet (a missing
    // route would paint a red error band into the screenshots).
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, {
        path: '.',
        children: [
          { name: 'src', path: 'src', type: 'dir' },
          { name: 'README.md', path: 'README.md', type: 'file', size: 512 },
        ],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/content') {
      this.json(res, 200, {
        path: 'README.md',
        content: '# skills demo\n\n@skill: picks live in this workspace.\n',
        hash: 'h_skills_readme',
      });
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
      if ((url.searchParams.get('token') || '') !== TOKEN) {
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
          server_id: 'srv_skills_e2e',
          name: 'nini-skills-e2e',
          version: '0.1.0-skills',
          protocol: 1,
          workspace: '/tmp/nini-skills',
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

  fileSearches() {
    return this.requests.filter((item) => item.path === '/api/files/search');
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

const skillRows = `Array.from(document.querySelectorAll('.composer-menu-item[data-group="skills"]')).map((el) => ({
  name: el.querySelector('.composer-menu-skill-name')?.textContent?.trim() ?? '',
  desc: el.querySelector('.composer-menu-skill-desc')?.textContent?.trim() ?? '',
  source: el.querySelector('.composer-menu-skill-source')?.textContent?.trim() ?? '',
  icon: el.querySelector('.composer-menu-icon')?.textContent?.trim() ?? '',
}))`;

const screenshot = async (cdpPage, name) => {
  await mkdir(SHOTS, { recursive: true });
  const shot = await cdpPage.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(SHOTS, name), Buffer.from(shot.data, 'base64'));
  log(`· 截图：screenshots/${name}`);
};

async function main() {
  // T1181: assertions this script prints on a clean pass; summary() fails on drift.
  // T1277: was 34 — the IME leg aborted the run before step 10, so the count had
  // never included the four `must(...)` checks after it. A clean pass is 40.
  // T1290: +1 — the source badge check joins the project>nini>remote order pin;
  // a clean pass is 41.
  const EXPECTED_CHECKS = 41;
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
  const baseUrl = `http://127.0.0.1:${port}`;

  /** (Re)enter the console on an already-saved connection. */
  const enterConsole = async (must, { first = false } = {}) => {
    if (first) {
      await must('连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
      await page.evaluate(setterExpression('input[name="baseUrl"]', baseUrl));
      await page.evaluate(setterExpression('input[name="token"]', TOKEN));
      await page.evaluate(clickExpression('button[type="submit"]'));
    }
    await must('进入控制台', `!!document.querySelector('.composer textarea')`, 30000);
    await must('会话列表已加载', `!!document.querySelector('.session-item')`, 15000);
    await page.evaluate(clickExpression('.session-item'));
    await must('输入框可用', `!document.querySelector('[data-composer-input]').disabled`, 10000);
  };

  /** Close the files/terminal panel: screenshots show the composer only. */
  const closePanel = async () => {
    await page.evaluate(
      `(() => { document.querySelector('.sheet-close')?.click(); return true; })()`,
    );
    await sleep(250);
  };

  /** Flip the OS side of the theme (the stored preference is `system`). */
  const setSystemTheme = async (value) => {
    await page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    });
    await sleep(200);
  };

  try {
    page = await openPage(cdp, `${baseUrl}/connect`);
    const must = makeMust(runner, page.waitFor);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await enterConsole(must, { first: true });
    await closePanel();

    // ---- 1. first `@` lazily loads skills, both groups render ---------------
    await page.evaluate(typeExpression('[data-composer-input]', '@'));
    await must(
      '@ 同时出现两组',
      `!!document.querySelector('.composer-menu-group[data-group="skills"]') && !!document.querySelector('.composer-menu-group[data-group="files"]')`,
      8000,
    );
    await must(
      'Skills 组有可选项',
      `document.querySelectorAll('.composer-menu-item[data-group="skills"] .composer-menu-skill-name').length > 0`,
      8000,
    );
    const rows = await page.evaluate(skillRows);
    runner.check(
      'Skills 行带 ◆ 前缀',
      rows.every((row) => row.icon === '◆'),
      JSON.stringify(rows),
    );
    runner.check(
      'Skills 行带一行描述',
      rows.some((row) => row.name === 'code-review' && row.desc.includes('Review a diff')),
      JSON.stringify(rows),
    );
    runner.check(
      '排序：project > nini > remote',
      rows.map((row) => row.name).join(',') ===
        'project-lint,code-review,release-notes,deploy,silent-skill',
      JSON.stringify(rows.map((row) => row.name)),
    );
    runner.check(
      'Skills 行展示来源',
      rows.every((row) => row.source.length > 0) &&
        rows[0]?.source === 'project' &&
        rows[1]?.source === 'nini' &&
        rows[3]?.source === 'opencode',
      JSON.stringify(rows.map((row) => [row.name, row.source])),
    );
    runner.check('首次 @ 请求了 /api/skills', fake.skillsRequests === 1, `${fake.skillsRequests}`);
    await setSystemTheme('dark');
    await screenshot(page, 'skills-menu-source-order.png');

    // ---- 2. `@co` mixes files and skills -----------------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '@co'));
    await must(
      '@co 两组都在',
      `!!document.querySelector('.composer-menu-group[data-group="files"]') && Array.from(document.querySelectorAll('.composer-menu-item[data-group="skills"] .composer-menu-skill-name')).some((el) => el.textContent.includes('code-review'))`,
      8000,
    );
    await must(
      '@co 文件行加载完成',
      `Array.from(document.querySelectorAll('.composer-menu-item[data-group="files"] .composer-menu-label')).some((el) => el.textContent.includes('composer'))`,
      8000,
    );
    const fileRows = await page.evaluate(
      `Array.from(document.querySelectorAll('.composer-menu-item[data-group="files"] .composer-menu-label')).map((el) => el.textContent.trim())`,
    );
    runner.check(
      '文件行仍在（沿用 @path）',
      fileRows.some((label) => label.includes('composer')),
      JSON.stringify(fileRows),
    );
    // Screenshot in the brand's dark archive.
    await setSystemTheme('dark');
    const darkTheme = await page.evaluate(`document.documentElement.dataset.theme`);
    runner.check('深色主题生效', darkTheme === 'dark', String(darkTheme));
    await screenshot(page, 'skills-menu-groups.png');

    // ---- 3. a description-less skill shows the placeholder ------------------
    await page.evaluate(typeExpression('[data-composer-input]', '@skill:silent'));
    await must(
      '@skill: 过滤到无描述项',
      `!!document.querySelector('.composer-menu-item[data-group="skills"]')`,
      5000,
    );
    const silent = await page.evaluate(skillRows);
    runner.check(
      '描述缺失显示占位',
      silent.length === 1 && silent[0].desc === '无描述',
      JSON.stringify(silent),
    );

    // ---- 4. Enter inserts `@skill:name ` (trailing space, panel closed) ----
    await page.evaluate(typeExpression('[data-composer-input]', '@skill:deploy'));
    await must(
      'deploy 单行',
      `document.querySelectorAll('.composer-menu-item[data-group="skills"]').length === 1`,
      5000,
    );
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await sleep(250);
    const draft = await page.evaluate(`document.querySelector('[data-composer-input]').value`);
    const caret = await page.evaluate(
      `document.querySelector('[data-composer-input]').selectionStart`,
    );
    runner.check(
      'Enter 插入 @skill:name 空格结尾',
      draft === '@skill:deploy ',
      `draft=${JSON.stringify(draft)}`,
    );
    runner.check('光标在末尾', caret === draft.length, `caret=${caret} len=${draft.length}`);
    const closedAfterPick = await page.evaluate(`!document.querySelector('.composer-menu')`);
    runner.check('选择后菜单关闭', closedAfterPick);

    // Typing on must not re-open the panel (`@skill:` token already ended).
    await page.evaluate(typeExpression('[data-composer-input]', `${draft}now`));
    const stillClosed = await page.evaluate(`!document.querySelector('.composer-menu')`);
    runner.check('继续输入不再弹 @', stillClosed);

    // ---- 5. Tab completes a skill too -------------------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '@skill:code'));
    await must(
      'code 单行',
      `document.querySelectorAll('.composer-menu-item[data-group="skills"]').length === 1`,
      5000,
    );
    await page.evaluate(pressExpression('Tab'));
    await sleep(250);
    const tabbed = await page.evaluate(`document.querySelector('[data-composer-input]').value`);
    runner.check(
      'Tab 补全 @skill:',
      tabbed === '@skill:code-review ',
      `draft=${JSON.stringify(tabbed)}`,
    );

    // ---- 6. send keeps the reference in the prompt text --------------------
    await page.evaluate(typeExpression('[data-composer-input]', '@skill:deploy summarise this'));
    await page.evaluate(pressExpression('Enter', `{ shiftKey: false }`));
    await sleep(600);
    runner.check(
      '发送后 prompt 保留 @skill:',
      fake.prompts.some((text) => text.includes('@skill:deploy')),
      JSON.stringify(fake.prompts),
    );

    // ---- 7. `@sk` = Skills alone (and no file search spent) ----------------
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await setSystemTheme('light');
    const lightTheme = await page.evaluate(`document.documentElement.dataset.theme`);
    runner.check('浅色主题生效', lightTheme === 'light', String(lightTheme));
    await closePanel();
    const searchesBefore = fake.fileSearches().length;
    await page.evaluate(typeExpression('[data-composer-input]', '@sk'));
    await must(
      '@sk 出现 Skills 组',
      `!!document.querySelector('.composer-menu-group[data-group="skills"]')`,
      5000,
    );
    const onlySkills = await page.evaluate(
      `!document.querySelector('.composer-menu-group[data-group="files"]') && !document.querySelector('.composer-menu-item[data-group="files"]')`,
    );
    runner.check('@sk 只有 Skills 组', onlySkills);
    const skSearches = fake
      .fileSearches()
      .slice(searchesBefore)
      .filter((item) => /q=sk(&|$)/.test(String(item.query)));
    runner.check('@sk 不请求文件搜索', skSearches.length === 0, JSON.stringify(skSearches));
    runner.check('懒加载只发生一次', fake.skillsRequests === 1, `${fake.skillsRequests}`);
    await sleep(200);
    const overflow = await page.evaluate(`(() => {
      const menu = document.querySelector('.composer-menu');
      const rect = menu?.getBoundingClientRect();
      return {
        scroll: document.documentElement.scrollWidth,
        inner: window.innerWidth,
        menuRight: rect ? Math.round(rect.right) : -1,
      };
    })()`);
    runner.check(
      '390 宽不溢出',
      overflow.scroll <= overflow.inner && overflow.menuRight <= overflow.inner,
      JSON.stringify(overflow),
    );
    await screenshot(page, 'skills-menu-only.png');

    // ---- 8. Esc closes, draft kept ----------------------------------------
    await page.evaluate(pressExpression('Escape'));
    await sleep(200);
    const escClosed = await page.evaluate(`!document.querySelector('.composer-menu')`);
    const escDraft = await page.evaluate(`document.querySelector('[data-composer-input]').value`);
    runner.check('Esc 关闭菜单', escClosed);
    runner.check('Esc 不改动草稿', escDraft === '@sk', `draft=${JSON.stringify(escDraft)}`);

    // ---- 9. IME composing keeps the panel shut ----------------------------
    // Driven through Chrome's **own** IME input (`Input.imeSetComposition` +
    // `Input.insertText`), not hand-built `CompositionEvent`s: a real commit
    // fires compositionend and the text edit in the browser's order, and the
    // hand-built version could not tell a product bug from an impossible event
    // sequence. The input is focused first, exactly like a user's caret.
    //
    // T1114/T1277: the 390 px narrow shell keeps the session list on top and
    // puts `.chat` at `visibility: hidden`, so a hidden textarea cannot take
    // focus and CDP `Input.*` lands on `<body>` (the old run sent IME input to
    // nothing and the failure was indistinguishable from the product bug). The
    // 390 layout was already asserted in step 7; run the IME leg at desktop
    // width where the composer is actually focusable, then restore 390×844 @2x
    // for the empty-registry screenshot.
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(200);
    await page.evaluate(typeExpression('[data-composer-input]', ''));
    await page.evaluate(
      `(() => { document.querySelector('[data-composer-input]').focus(); return true; })()`,
    );
    await page.send('Input.imeSetComposition', { text: '@', selectionStart: 1, selectionEnd: 1 });
    await sleep(250);
    const duringCompose = await page.evaluate(`!document.querySelector('.composer-menu')`);
    runner.check('组字期间不弹菜单', duringCompose);
    await page.send('Input.insertText', { text: '@' });
    await must(
      '组字结束后重新判定（IME 提交 @ 重新打开面板）',
      `!!document.querySelector('.composer-menu[data-kind="at"]')`,
      5000,
    );

    // ---- 10. empty registry state -----------------------------------------
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(150);
    fake.emptySkills = true;
    fake.skillsRequests = 0;
    await page.evaluate(typeExpression('[data-composer-input]', ''));
    await page.send('Page.navigate', { url: `${baseUrl}/` });
    await sleep(400);
    await enterConsole(must);
    await closePanel();
    await setSystemTheme('dark');
    await page.evaluate(typeExpression('[data-composer-input]', '@'));
    await must(
      '空注册表显示未安装 Skills',
      `Array.from(document.querySelectorAll('.composer-menu')).some((el) => el.textContent.includes('未安装 Skills'))`,
      8000,
    );
    const emptyRows = await page.evaluate(
      `Array.from(document.querySelectorAll('.composer-menu-item')).map((el) => el.textContent.trim())`,
    );
    runner.check(
      '空态下文件组仍可用',
      emptyRows.some((row) => row.includes('文件')) ||
        emptyRows.some((row) => row.includes('搜索工作区')),
      JSON.stringify(emptyRows),
    );
    await sleep(200);
    await screenshot(page, 'skills-menu-empty.png');
    runner.check('空态也 request 了 skills', fake.skillsRequests === 1, `${fake.skillsRequests}`);

    const failed = runner.summary('skills menu e2e');
    if (failed > 0) await captureFailure(cdp, page.sessionId);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (error) {
    log(`✖ ${error?.message ?? error}`);
    if (page) await captureFailure(cdp, page.sessionId);
    runner.summary('skills menu e2e');
    process.exitCode = 1;
  } finally {
    cdp.close?.();
    chrome.proc?.kill('SIGTERM');
    server.close();
  }
}

await main();
