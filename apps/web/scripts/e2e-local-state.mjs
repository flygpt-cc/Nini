#!/usr/bin/env node
/**
 * T730 / C6 — the end-to-end evidence for 「仅本地副本 / 可能不是最新 / 会话已失效」.
 *
 *   node apps/web/scripts/e2e-local-state.mjs
 *
 * 为什么不能只用 `?mock=1` ＋ 真库：`App.tsx` 在 mock 模式**不开**本地数据层
 * （demo 没有账号 / server_id 语义），所以 `local_state` 永远不会出现。这里改用
 * **vite dev server**（`import.meta.env.DEV` 才挂 `window.__nini`）并把 **同一份
 * fake provider**（`apps/web/scripts/local-state-ui.test.mjs` 里那个）装到
 * `__nini.localTap.setLocalReadProvider` 上 —— 换成假库的只有存储引擎，跑的是
 * **真的** store 动作链：
 *
 *   `refreshSessions` → `fillSessionsFromLocal`（画本地行）
 *        → `reconcileScopeCompletion`（完整 scope 往返 → `markReplicas`）
 *        → 回读库 → 重绘内存行 → SessionList 渲染 pill
 *
 * 场景（每条都断言 DOM，截图都是真实像素）：
 *
 *   A. 在线：`?agent=alpha` 的完整往返不含 `ses_demo_replica` → 该行变 `replicas`，
 *      行上出现「仅本地副本」；同页列出的行**没有**标记（`live` 不误闪）。
 *   B. 会话页：打开该行 → 头部状态条「这是本机副本，可能不是最新」＋
 *      `truncated` 的第二句「更早的历史本机取不到」。
 *   C. 390 窄屏：pill 不挤压标题（标题宽度 / pill 是否越出行盒都量）。
 *   D. 失效态：`/snapshot` 与 `/messages` 都答 `409 session_missing` → 占位文案是
 *      「这个会话已经不在了 …」，页面上**没有** `（HTTP 409）`。
 *   E. 离线：列表请求失败 ＋ 已置位的副本行 → 标记仍在；其余 `live` 行没有被误标，
 *      且 `markReplicas` 一次都没被调用（ADR §v2.1-3 的「离线不误报」）。
 *
 * 输出：`apps/web/screenshots/t730/*.png`（失败时 exit 1）。
 */

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  connectCdp,
  createRunner,
  freePort,
  log,
  ON_NARROW_CHAT_SCREEN,
  openPage,
  sleep,
  startChrome,
  stopChrome,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const OUT = screenshots(WEB_DIR, 't730');

const REPLICA = 'ses_demo_replica';
const LIVE = 'ses_demo_auth';
const DROPPED = 'ses_demo_replay';

/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 16;
const runner = createRunner().expect(EXPECTED_CHECKS);

/* ------------------------------------------------------------- page helpers */

async function shoot(page, name) {
  await page.evaluate(`(() => {
    if (document.getElementById('nini-shot-freeze')) return;
    const style = document.createElement('style');
    style.id = 'nini-shot-freeze';
    style.textContent = '*, *::before, *::after { caret-color: transparent !important; animation: none !important; transition: none !important; }';
    document.head.appendChild(style);
  })()`);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
}

async function shootBox(page, selector, name, pad = 8) {
  const rect = await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  if (!rect) throw new Error(`截不到 ${selector}`);
  const viewport = await page.evaluate(`({ w: innerWidth, h: innerHeight })`);
  const x = Math.max(0, Math.floor(rect.x - pad));
  const y = Math.max(0, Math.floor(rect.y - pad));
  const width = Math.min(viewport.w - x, Math.ceil(rect.width + pad * 2));
  const height = Math.min(viewport.h - y, Math.ceil(rect.height + pad * 2));
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x, y, width, height, scale: 2 },
  });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}（${width}×${height} @2x）`);
  return file;
}

let vite;
let chrome;

async function startDevServer(port) {
  const proc = spawn(
    path.join(REPO_ROOT, 'node_modules', '.bin', 'vite'),
    ['--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: WEB_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  proc.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  proc.stderr.on('data', (chunk) => {
    output += String(chunk);
  });
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) return proc;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) throw new Error(`vite dev server 没起来：\n${output}`);
    await sleep(200);
  }
}

/**
 * The fake local layer: two rows for agent `alpha` — one the daemon still lists
 * (`LIVE`), one it will never list (`REPLICA`, which therefore gets demoted), and
 * a body for the demoted one (the ADR's `replicas ⇒ has_body`).
 */
const INSTALL_PROVIDER = `(() => {
  const now = new Date().toISOString();
  const row = (id, extra) => ({
    id,
    title: id === ${JSON.stringify(REPLICA)} ? '已经删掉的会话（本机副本）' : '重构 app 路由分发',
    cwd: null,
    model: 'claude-sonnet-4-6',
    status: 'idle',
    created_at: now,
    updated_at: now,
    pinned_at: null,
    agent: 'alpha',
    ...extra,
  });
  const rows = [
    row(${JSON.stringify(LIVE)}, { local_state: 'live' }),
    // truncated: true = 服务端那一次读也没够到会话开头（T725）。
    row(${JSON.stringify(REPLICA)}, { local_state: 'live', truncated: true }),
  ];
  const parts = [
    { id: 'ses_demo_replica_p1', message_id: 'ses_demo_replica_m1', type: 'text', text: '这段会话在 agent 那边已经删掉了。' },
    { id: 'ses_demo_replica_p2', message_id: 'ses_demo_replica_m2', type: 'text', text: '本机留着的最后一段正文：还能读、能搜、能导出；发送需要 agent 重新持有它。' },
  ];
  const messages = [
    { id: 'ses_demo_replica_m1', session: ${JSON.stringify(REPLICA)}, role: 'user', created_at: now, status: 'completed' },
    { id: 'ses_demo_replica_m2', session: ${JSON.stringify(REPLICA)}, role: 'assistant', created_at: now, status: 'completed' },
  ];
  const marks = [];
  const provider = {
    readSessions: async () => rows,
    readSession: async (id) => (id === ${JSON.stringify(REPLICA)} ? { messages, parts } : undefined),
    writeSession: async () => 0,
    writeSummaries: async () => 0,
    markReplicas: async (updates) => {
      marks.push(...updates.map((entry) => entry.id));
      for (const update of updates) {
        const target = rows.find((entry) => entry.id === update.id);
        // 真 layer 在这里守 I1（replicas ⇒ has_body）；夹具里的行都有正文。
        if (target) {
          target.local_state = 'replicas';
          target.last_seen_at = update.last_seen_at;
        }
      }
      return updates.length;
    },
    status: { open: true, database_name: 'nini-client-e2e' },
  };
  window.__t730 = { rows, marks, provider };
  window.__nini.localTap.setLocalReadProvider(provider);
  return true;
})()`;

/** Set the agent filter to `alpha` and run one real refresh. */
const SCOPED_REFRESH = `(async () => {
  const store = window.__nini.store;
  store.setState({ agentFilter: 'alpha' });
  await store.getState().refreshSessions({ cache: false });
  return {
    marks: window.__t730.marks.slice(),
    replica: store.getState().sessions[${JSON.stringify(REPLICA)}]?.local_state ?? null,
    live: store.getState().sessions[${JSON.stringify(LIVE)}]?.local_state ?? null,
  };
})()`;

const READ_ROWS = `(() => {
  const badge = (id) => {
    const row = document.querySelector('[data-session-id="' + id + '"]');
    const pill = row?.querySelector('[data-testid="session-replica-badge"]');
    if (!pill) return null;
    return {
      text: pill.textContent.trim(),
      title: pill.getAttribute('title'),
      rect: (() => { const r = pill.getBoundingClientRect(); return { x: r.x, right: r.right, width: r.width }; })(),
    };
  };
  const rowBox = (id) => {
    const el = document.querySelector('[data-session-id="' + id + '"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const title = el.querySelector('.session-title');
    return {
      row: { x: r.x, right: r.right, width: r.width },
      titleWidth: title ? title.getBoundingClientRect().width : null,
      titleScroll: title ? title.scrollWidth : null,
    };
  };
  return {
    replica: badge(${JSON.stringify(REPLICA)}),
    live: badge(${JSON.stringify(LIVE)}),
    replicaRow: rowBox(${JSON.stringify(REPLICA)}),
    liveRow: rowBox(${JSON.stringify(LIVE)}),
    rows: document.querySelectorAll('[data-session-id]').length,
  };
})()`;

const READ_NOTICE = `(() => {
  const banner = document.querySelector('[data-testid="chat-replica-banner"]');
  if (!banner) return null;
  return {
    text: banner.textContent.replace(/\\s+/g, ' ').trim(),
    truncated: document.querySelector('[data-testid="chat-replica-truncated"]')?.textContent?.trim() ?? null,
    role: banner.getAttribute('role'),
    belowHeader: (() => {
      const head = document.querySelector('.chat-head');
      return Boolean(head) && banner.compareDocumentPosition(head) === Node.DOCUMENT_POSITION_PRECEDING;
    })(),
  };
})()`;

const READ_FAILED = `(() => {
  const box = document.querySelector('[data-testid="chat-first-frame-failed"]');
  if (!box) return null;
  return {
    text: box.textContent.replace(/\\s+/g, ' ').trim(),
    http: /HTTP\\s*\\d{3}/.test(box.textContent),
  };
})()`;

const main = async () => {
  await mkdir(OUT, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  vite = await startDevServer(port);
  log(`· vite dev server：${base}`);

  chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  try {
    const page = await openPage(cdp, 'about:blank');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 960,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.evaluate(`window.location.assign(${JSON.stringify(`${base}/connect`)}); true`);
    await page.waitFor(`location.origin === ${JSON.stringify(base)}`, 15000);
    await page.evaluate(`window.localStorage.setItem('nini.theme', 'dark'); true`);
    await page.evaluate(
      `window.location.assign(${JSON.stringify(`${base}/?mock=1&lang=zh`)}); true`,
    );
    const connected = await page.waitFor(
      `document.querySelector('.pill-connected') !== null`,
      20000,
    );
    runner.check('mock 控制台连上', connected === true);
    const seam = await page.waitFor(`window.__nini?.localTap !== undefined`, 8000);
    runner.check('DEV 构建暴露 window.__nini.{store,localTap}', seam === true);
    await page.waitFor(`document.querySelector('[data-session-id]') !== null`, 15000);

    /* ---------------------------------------- D. 失效态（先做：只换 header） */
    const patched = await page.evaluate(`(() => {
      const transport = window.__nini.store.getState().transport;
      const original = transport.transport.request.bind(transport.transport);
      const originalMessages = transport.listMessages.bind(transport);
      window.__t730restore = () => {
        transport.transport.request = original;
        transport.listMessages = originalMessages;
      };
      const gone = () => Object.assign(new Error('会话不存在'), { status: 409, code: 'session_missing' });
      transport.transport.request = async (method, requestPath, body, options) => {
        if (String(requestPath).includes('/snapshot')) throw gone();
        return original(method, requestPath, body, options);
      };
      transport.listMessages = async () => { throw gone(); };
      return true;
    })()`);
    runner.check('D0. 把该会话的 snapshot/messages 换答 409 session_missing', patched === true);

    await page.evaluate(`window.__nini.store.getState().selectSession(${JSON.stringify(DROPPED)})`);
    const failed = await page.waitFor(
      `!!document.querySelector('[data-testid="chat-first-frame-failed"]')`,
      15000,
    );
    const failedCopy = failed ? await page.evaluate(READ_FAILED) : null;
    runner.check(
      'D. 失效会话说人话：占位文案是「这个会话已经不在了」，页面上没有 HTTP 状态码',
      Boolean(failedCopy) &&
        failedCopy.text.includes('这个会话已经不在了') &&
        failedCopy.text.includes('本机只保留了上次同步的副本') &&
        failedCopy.http === false,
      JSON.stringify(failedCopy),
    );
    await page.evaluate(`window.__nini.store.setState({ toasts: [] }); true`);
    await sleep(250);
    await shoot(page, 'session-missing-copy.png');

    // 收起错误态：换回一个正常会话并把 transport 放回原样。
    await page.evaluate(`(() => {
      window.__t730restore();
      const store = window.__nini.store;
      store.setState({ historyError: {}, toasts: [] });
      return true;
    })()`);

    /* ------------------- A. 在线：完整 scope 往返不含该行 → replicas + 标记 */
    const installed = await page.evaluate(INSTALL_PROVIDER);
    runner.check('A0. 装上 fake 本地层（两行：一条会留在列表里，一条不会）', installed === true);

    const scoped = await page.evaluate(SCOPED_REFRESH);
    runner.check(
      'A1. 完整往返之后：消失的行在库里与内存里都是 replicas；被列出的行仍是 live',
      scoped?.replica === 'replicas' && scoped?.live !== 'replicas',
      JSON.stringify(scoped),
    );
    runner.check(
      'A2. markReplicas 只收到那一条（本轮列出的行不会被误标）',
      Array.isArray(scoped?.marks) && scoped.marks.length === 1 && scoped.marks[0] === REPLICA,
      JSON.stringify(scoped?.marks),
    );

    const rows = await page.waitFor(
      `document.querySelector('[data-session-id="${REPLICA}"] [data-testid="session-replica-badge"]') !== null && ${READ_ROWS}`,
      10000,
    );
    runner.check(
      'A3. 行上出现「仅本地副本」，tooltip 说「可能不是最新」',
      Boolean(rows?.replica) &&
        rows.replica.text === '仅本地副本' &&
        rows.replica.title === '这是本机保存的副本，可能不是最新',
      JSON.stringify(rows?.replica),
    );
    runner.check(
      'A4. live 行没有标记（不是所有行都被标成副本）',
      rows?.live === null,
      JSON.stringify(rows?.live),
    );
    // 让右侧对话页落在一个真的会话上（截图里不要留骨架屏）。
    await page.evaluate(`window.__nini.store.getState().selectSession(${JSON.stringify(LIVE)})`);
    await page.waitFor(`document.querySelectorAll('.chat-scroll .msg').length > 0`, 10000);
    await sleep(300);
    await shoot(page, 'list-replica-badge.png');
    await shootBox(page, `[data-session-id="${REPLICA}"]`, 'row-replica-badge.png', 10);

    /* ------------------------------- B. 会话页头部：可能不是最新 + truncated */
    await page.evaluate(
      `document.querySelector('[data-session-id="${REPLICA}"] .session-item')?.click() ?? null`,
    );
    const notice = await page.waitFor(READ_NOTICE, 12000);
    runner.check(
      'B1. 会话页头部状态条：「这是本机副本，可能不是最新」，位置在头部之下',
      Boolean(notice) &&
        notice.text.includes('这是本机副本，可能不是最新') &&
        notice.belowHeader === true &&
        notice.role === 'status',
      JSON.stringify(notice),
    );
    runner.check(
      'B2. truncated 为真 → 追加「更早的历史本机取不到」',
      notice?.truncated === '更早的历史本机取不到',
      JSON.stringify(notice?.truncated),
    );
    const transcript = await page.waitFor(
      `document.querySelectorAll('.chat-scroll .msg').length >= 2`,
      8000,
    );
    runner.check('B3. 副本的正文仍然读得到（离线可读，不是空会话）', transcript === true);
    await sleep(300);
    await shoot(page, 'chat-replica-banner.png');

    /* ----------------------------------------------- C. 390 窄屏不挤压标题 */
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await sleep(400);
    // 窄屏落地在列表屏（T822 ①），宽 → 窄重排也是一次重新落地；只有停在对话屏时才
    // 需要点会话头上的 `‹ 会话` 回列表（已在列表时这个点击是空转）。
    if (await page.evaluate(ON_NARROW_CHAT_SCREEN)) {
      await page.evaluate(`document.querySelector('[data-testid="chat-back"]').click(); true`);
    }
    await page.waitFor(
      `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`,
      8000,
    );
    await sleep(300);
    const narrow = await page.evaluate(READ_ROWS);
    runner.check(
      'C1. 390 下 pill 仍在行内（不越出行盒右边）',
      Boolean(narrow?.replica?.rect) &&
        Boolean(narrow?.replicaRow?.row) &&
        narrow.replica.rect.right <= narrow.replicaRow.row.right + 1 &&
        narrow.replica.rect.x >= narrow.replicaRow.row.x,
      JSON.stringify({ pill: narrow?.replica, row: narrow?.replicaRow }),
    );
    runner.check(
      'C2. 390 下标题宽度没被 pill 挤没（>60% 行宽）',
      Boolean(narrow?.replicaRow) &&
        narrow.replicaRow.titleWidth >= narrow.replicaRow.row.width * 0.6,
      JSON.stringify(narrow?.replicaRow),
    );
    await shoot(page, 'narrow-390-list-replica.png');

    /* ------------------------- E. 离线：标记仍在，live 行不误标、零置位 */
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 960,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await sleep(300);
    const offline = await page.evaluate(`(async () => {
      const store = window.__nini.store;
      const transport = store.getState().transport;
      const before = window.__t730.marks.length;
      transport.transport.request = async () => {
        throw Object.assign(new Error('network down'), { status: 0, code: 'network_error' });
      };
      // 断网 + 列表请求失败：不许改任何 local_state（§v2.1-3）。
      await store.getState().refreshSessions({ cache: false });
      // 连接态也按「断了」呈现（真实离线的样子）；transport 仍在，控制台不卸载。
      store.setState({ status: 'error' });
      const state = store.getState();
      store.setState({ toasts: [] });
      return {
        marks: window.__t730.marks.length - before,
        status: state.status,
        replica: state.sessions[${JSON.stringify(REPLICA)}]?.local_state ?? null,
        live: state.sessions[${JSON.stringify(LIVE)}]?.local_state ?? null,
      };
    })()`);
    runner.check(
      'E1. 离线/请求失败：一次 markReplicas 都没发生（离线不改状态）',
      offline?.marks === 0,
      JSON.stringify(offline),
    );
    const afterOffline = await page.waitFor(`${READ_ROWS}`, 8000);
    runner.check(
      'E2. 离线重启后副本标记仍在（离线持久），live 行仍没有标记（不误报）',
      afterOffline?.replica?.text === '仅本地副本' && afterOffline?.live === null,
      JSON.stringify({ replica: afterOffline?.replica, live: afterOffline?.live }),
    );
    await sleep(300);
    await shoot(page, 'offline-keeps-badge.png');

    const failedCount = runner.summary('T730 local state');
    if (failedCount > 0) process.exitCode = 1;
  } finally {
    if (chrome) await stopChrome(chrome);
    if (vite) vite.kill('SIGTERM');
  }
};

main().catch((error) => {
  log(`✖ ${error?.stack || error}`);
  process.exitCode = 1;
});
