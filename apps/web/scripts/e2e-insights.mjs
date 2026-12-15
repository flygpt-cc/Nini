#!/usr/bin/env node
/**
 * Context-cache insights dashboard — real browser, real DOM, fake service.
 *
 *   node apps/web/scripts/e2e-insights.mjs
 *   NINI_E2E_ALLOW_HIGH_SWAP=1 node apps/web/scripts/e2e-insights.mjs
 *
 * `/api/insights/context` is still being implemented, so this driver serves the
 * frozen response shape (plus a `500` and a no-data window) from a same-origin
 * fake service and pins the console side:
 *
 *   A. capability `insights.context` + data → metric cards, five trigger bars,
 *      a 7-point SVG line, a ranked session table;
 *   B. 30/90-day switches re-request `days` and redraw;
 *   C. zero measured steps → 「还没有足够的回合」 (empty state, not an error);
 *   D. `500` → error state with retry, no blank screen;
 *   E. no capability → 「当前 daemon 版本不支持」 **and zero insight requests**;
 *   F. back link + sidebar entry keep `?mock`-less direct routing working;
 *   G. dark and light screenshots of the ready board;
 *   H. `context_health` counters render and `floor_lost > 0` is a warn;
 *   I. an old daemon without `context_health` hides the whole section;
 *   J. `?mock=1` (no backend) shows the same block in the healthy state;
 *   K. mid-turn delivery (§9): five cards + six counts, `>3 %` evictions turn
 *      the column into the warn state, a fresh home says 「还没有中途投递数据」,
 *      and a daemon without the route hides the column without failing.
 *
 * Exit code 0 only when every check passes.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

import {
  buildWeb,
  captureFailure,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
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

const TOKEN = 'e2e-insights-token';
const SESSION_ID = 'ses_insights_demo';

const SESSIONS = [
  {
    id: SESSION_ID,
    title: '缓存为什么一直不命中',
    cwd: '/tmp/nini-insights',
    model: 'demo/model',
    status: 'idle',
    created_at: '2026-12-06T07:00:00.000Z',
    updated_at: '2026-12-06T08:00:00.000Z',
  },
  {
    id: 'ses_insights_second',
    title: '裁剪触发里的字符预算',
    cwd: '/tmp/nini-insights',
    model: 'demo/model',
    status: 'idle',
    created_at: '2026-12-05T07:00:00.000Z',
    updated_at: '2026-12-05T08:00:00.000Z',
  },
];

function daySeries(days) {
  const ratios = [0.31, 0.24, 0.18, 0.36, 0.28, 0.22, 0.42];
  return Array.from({ length: days }, (_, index) => {
    const day = new Date(Date.UTC(2026, 11, 6) - (days - 1 - index) * 86_400_000);
    return {
      date: day.toISOString().slice(0, 10),
      steps: 180 + index * 10,
      cached_ratio: ratios[index % ratios.length],
      non_cached: 120_000 + index * 1_000,
      triggers: {
        none: 120,
        message_count: 60,
        char_count: 10,
        both: 5,
        unknown: 5,
      },
    };
  });
}

function payload(days) {
  return {
    window_days: days,
    generated_at: '2026-12-06T08:00:00.000Z',
    steps: { total: 2147, measured: 1694 },
    cached_ratio: { weighted: 0.278, p50: 0.044, p90: 0.985 },
    non_cached_tokens: { total: 35_230_000, per_turn_p50: 60_000 },
    triggers: { none: 900, message_count: 500, char_count: 200, both: 94, unknown: 100 },
    series: daySeries(days),
    context_health: {
      window_moved_steps: 12,
      floor_lost_steps: 8,
      refetched_steps: 8,
      avg_rows_fetched: 312.5,
    },
    sessions: [
      {
        id: 'ses_insights_big',
        title: '一次写很长的计划',
        steps: 18,
        cached_ratio: 0.04,
        non_cached: 419_316,
        triggers: { char_count: 18 },
      },
      {
        id: SESSION_ID,
        title: '缓存为什么一直不命中',
        steps: 12,
        cached_ratio: 0.55,
        non_cached: 60_000,
        triggers: { message_count: 9, both: 3 },
      },
    ],
  };
}

/**
 * Mid-turn delivery board (§9). 7 days is healthy: evictions are 0, so the
 * column shows plain values with no warn. 30/90 days pushes the same rate to
 * 20 %, so the range switch demonstrates the warn copy. Kept deterministic.
 */
function deliveryPayload(days) {
  const steered = 30;
  const dropped = { timeout: 4, no_boundary: 1, aborted: 1, failed: 0, user: 1 };
  const evicted = days >= 30 ? 6 : 0;
  const evict = evicted / steered;
  return {
    generated_at: '2026-12-06T08:00:00.000Z',
    window_days: days,
    counts: {
      steered,
      dropped,
      broken: 3,
      break_failed: 1,
      evicted_total: evicted,
      queued_busy: 10,
      turns: 40,
    },
    rates: {
      steer_used: { value: 0.75, insufficient: false, sample: 40 },
      steer_timeout: { value: 0.1081, insufficient: false, sample: 37 },
      steer_evict: { value: evict, insufficient: false, sample: steered },
      break: { value: 0.075, insufficient: false, sample: 40 },
    },
    step_lag: { p50: 2, p95: 3.75, samples: 12 },
    flags: { steer_evict_over_budget: evict > 0.03, steer_evict_threshold: 0.03 },
  };
}

/** The shape my real home produces today: one steer, 25 turns — three rates
 *  are withheld (sample 1) and only the break rate is readable. */
const SMALL_DELIVERY = {
  generated_at: '2026-12-06T08:00:00.000Z',
  window_days: 7,
  counts: {
    steered: 1,
    dropped: { timeout: 0, no_boundary: 0, aborted: 0, failed: 0, user: 0 },
    broken: 0,
    break_failed: 0,
    evicted_total: 0,
    queued_busy: 0,
    turns: 25,
  },
  rates: {
    steer_used: { value: null, insufficient: true, sample: 1 },
    steer_timeout: { value: null, insufficient: true, sample: 1 },
    steer_evict: { value: null, insufficient: true, sample: 1 },
    break: { value: 0, insufficient: false, sample: 25 },
  },
  step_lag: { p50: 1, p95: 1, samples: 1 },
  flags: { steer_evict_over_budget: false, steer_evict_threshold: 0.03 },
};

const EMPTY_DELIVERY = {
  generated_at: '2026-12-06T08:00:00.000Z',
  window_days: 7,
  counts: {
    steered: 0,
    dropped: { timeout: 0, no_boundary: 0, aborted: 0, failed: 0, user: 0 },
    broken: 0,
    break_failed: 0,
    evicted_total: 0,
    queued_busy: 0,
    turns: 0,
  },
  rates: {
    steer_used: { value: null, insufficient: true, sample: 0 },
    steer_timeout: { value: null, insufficient: true, sample: 0 },
    steer_evict: { value: null, insufficient: true, sample: 0 },
    break: { value: null, insufficient: true, sample: 0 },
  },
  step_lag: { p50: null, p95: null, samples: 0 },
  flags: { steer_evict_over_budget: false, steer_evict_threshold: 0.03 },
};

const EMPTY = {
  window_days: 7,
  generated_at: '2026-12-06T08:00:00.000Z',
  steps: { total: 0, measured: 0 },
  cached_ratio: { weighted: 0, p50: 0, p90: 0 },
  non_cached_tokens: { total: 0, per_turn_p50: 0 },
  triggers: { none: 0, message_count: 0, char_count: 0, both: 0, unknown: 0 },
  series: [],
  sessions: [],
};

class FakeService {
  constructor() {
    this.state = 'ok';
    this.insightHits = 0;
  }

  reset(state) {
    this.state = state;
    this.insightHits = 0;
  }

  json(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  capabilities() {
    return this.state === 'unsupported' ? ['files'] : ['files', 'insights.context'];
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-insights-e2e', version: '0.1.0' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_insights_e2e',
        name: 'nini-insights-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: '/tmp/nini-insights',
        capabilities: this.capabilities(),
        model: 'demo/model',
        model_source: 'file',
        provider_id: 'demo',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: null, providers: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: SESSIONS });
      return true;
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && sessionMatch) {
      const session = SESSIONS.find((item) => item.id === decodeURIComponent(sessionMatch[1]));
      this.json(
        res,
        session ? 200 : 404,
        session
          ? { session, messages: [], last_seq: 0, has_more: false, oldest_seq: null }
          : { code: 'not_found', message: 'no session' },
      );
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: url.searchParams.get('path') || '.', children: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/insights/context') {
      this.insightHits += 1;
      if (this.state === 'error') {
        this.json(res, 500, { code: 'insights_failed', message: 'insights exploded' });
        return true;
      }
      if (this.state === 'empty') {
        this.json(res, 200, EMPTY);
        return true;
      }
      const days = Number(url.searchParams.get('days') || '7');
      const body = payload(days);
      if (this.state === 'nohealth') {
        // Old daemon: the whole `context_health` block is absent.
        delete body.context_health;
      }
      this.json(res, 200, body);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/insights/delivery') {
      if (this.state === 'error') {
        this.json(res, 500, { code: 'insights_failed', message: 'insights exploded' });
        return true;
      }
      if (this.state === 'nodelivery') {
        this.json(res, 404, { code: 'not_found', message: 'no delivery board' });
        return true;
      }
      if (this.state === 'empty') {
        this.json(res, 200, EMPTY_DELIVERY);
        return true;
      }
      if (this.state === 'small') {
        this.json(res, 200, SMALL_DELIVERY);
        return true;
      }
      this.json(res, 200, deliveryPayload(Number(url.searchParams.get('days') || '7')));
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `${req.method} ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    const wss = new WS.Server({ server, path: '/ws' });
    wss.on('connection', (socket) => {
      socket.on('message', (data) => {
        try {
          if (JSON.parse(data.toString()).type === 'ping') {
            socket.send(JSON.stringify({ type: 'pong', seq: 0 }));
          }
        } catch {
          /* ignore */
        }
      });
      socket.send(
        JSON.stringify({
          v: 1,
          seq: 0,
          ts: new Date().toISOString(),
          type: 'server.hello',
          session: null,
          data: {
            server_id: 'srv_insights_e2e',
            name: 'nini-insights-e2e',
            version: '0.1.0',
            protocol: 1,
            workspace: '/tmp/nini-insights',
          },
        }),
      );
    });
    return wss;
  }
}

async function screenshot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
}

async function boot(page, webBase, route) {
  // localStorage is origin-scoped: an `about:blank` target cannot write the
  // saved connection. Land on the origin once before seeding it.
  const origin = await page.evaluate('location.origin');
  if (origin !== webBase) {
    await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/connect`)}); true`);
    await page.waitFor(`location.origin === ${JSON.stringify(webBase)}`, 10000);
  }
  await page.evaluate(
    `window.localStorage.setItem('nini.web.connection', JSON.stringify({ mode: 'direct', baseUrl: '', token: ${JSON.stringify(TOKEN)} })); true`,
  );
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}${route}`)}); true`);
  const connected = await page.waitFor(`document.querySelector('.pill-connected') !== null`, 15000);
  return connected === true;
}

async function setTheme(page, theme) {
  await page.evaluate(`window.localStorage.setItem('nini.theme', ${JSON.stringify(theme)}); true`);
  await page.evaluate(`window.location.reload(); true`);
}

let server;
let chrome;
let cdp;
let page;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 31;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const service = new FakeService();
  const port = await freePort();
  server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  const webBase = `http://127.0.0.1:${port}`;

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  page = await openPage(cdp, 'about:blank');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // A. ready board, dark theme.
  service.reset('ok');
  const booted = await boot(page, webBase, '/insights');
  runner.check('直连 + 能力位 → 看板加载', booted);
  if (booted) {
    await page.evaluate(`window.localStorage.setItem('nini.theme', 'dark'); true`);
    await page.evaluate(`window.location.reload(); true`);
    await page.waitFor(
      `document.querySelector('[data-testid="insights-card-hit"]') !== null`,
      15000,
    );
    await page.waitFor(`document.documentElement.dataset.theme === 'dark'`, 5000);
    const hit = await page.evaluate(
      `document.querySelector('[data-testid="insights-card-hit"] .insights-value')?.textContent`,
    );
    runner.check('加权命中率 27.8%', hit === '27.8%', String(hit));
    const tokens = await page.evaluate(
      `document.querySelector('[data-testid="insights-card-noncached"] .insights-value')?.textContent`,
    );
    runner.check('非缓存 token 35.2M', tokens === '35.2M', String(tokens));
    const bars = await page.evaluate(
      `document.querySelectorAll('[data-testid="insights-trigger-bars"] > li').length`,
    );
    runner.check('五条触发占比条（含 unknown）', bars === 5, String(bars));
    const health = await page.evaluate(`(() => {
      const read = (id) => document.querySelector('[data-testid="insights-health-' + id + '"] .insights-value')?.textContent;
      return {
        present: document.querySelector('[data-testid="insights-health"]') !== null,
        windowMoved: read('window-moved'),
        floorLost: read('floor-lost'),
        refetched: read('refetched'),
        avgRows: read('avg-rows'),
        warn: document.querySelector('[data-testid="insights-health-warn"]') !== null,
        ok: document.querySelector('[data-testid="insights-health-ok"]') !== null,
        note: document.querySelector('[data-testid="insights-health-note"]')?.textContent || '',
      };
    })()`);
    runner.check('上下文健康块出现', health.present === true);
    runner.check(
      '上下文健康四个数字（12 / 8 / 8 / 312.5）',
      health.windowMoved === '12' &&
        health.floorLost === '8' &&
        health.refetched === '8' &&
        health.avgRows === '312.5',
      `${health.windowMoved} / ${health.floorLost} / ${health.refetched} / ${health.avgRows}`,
    );
    runner.check(
      '地板丢失 > 0 → 醒目前缀失效警告',
      health.warn === true && health.ok === false && /地板被挤出取数窗口/.test(health.note),
      health.note,
    );
    await screenshot(page, 'insights-health-warn-dark.png');

    // D-delivery. Mid-turn delivery column (§9): five cards + six counts.
    const delivery = await page.evaluate(`(() => {
      const read = (id) => document.querySelector('[data-testid="' + id + '"] .insights-value')?.textContent;
      return {
        present: document.querySelector('[data-testid="insights-delivery"]') !== null,
        used: read('insights-delivery-used'),
        timeout: read('insights-delivery-timeout'),
        evict: read('insights-delivery-evict'),
        brk: read('insights-delivery-break'),
        lag: read('insights-delivery-lag'),
        warn: document.querySelector('[data-testid="insights-delivery-warn"]') !== null,
        insufficient: document.querySelector('[data-testid="insights-delivery-used"]')?.getAttribute('data-insufficient'),
        counts: ['steered', 'queued', 'timeout', 'broken', 'break-failed', 'evicted']
          .map((key) => read('insights-delivery-count-' + key)),
      };
    })()`);
    runner.check('中途投递栏出现（五张指标卡）', delivery.present === true);
    runner.check(
      '四个率按一位小数渲染（75.0% / 10.8% / 0.0% / 7.5%）',
      delivery.used === '75.0%' &&
        delivery.timeout === '10.8%' &&
        delivery.evict === '0.0%' &&
        delivery.brk === '7.5%',
      `${delivery.used} / ${delivery.timeout} / ${delivery.evict} / ${delivery.brk}`,
    );
    runner.check(
      '插话延迟是步数（p50 2.0 · p95 3.8 步）',
      /p50 2\.0 · p95 3\.8 步/.test(delivery.lag ?? ''),
      String(delivery.lag),
    );
    runner.check(
      '六个计数（30 / 10 / 4 / 3 / 1 / 0）',
      delivery.counts.join('/') === '30/10/4/3/1/0',
      delivery.counts.join('/'),
    );
    runner.check(
      '滑出率 0% → 不报警',
      delivery.warn === false && delivery.insufficient === 'false',
    );
    await screenshot(page, 'insights-delivery-dark.png');

    const points = await page.evaluate(`document.querySelectorAll('.insights-point').length`);
    runner.check('7 天折线 7 个点', points === 7, String(points));
    const rows = await page.evaluate(
      `document.querySelectorAll('[data-testid="insights-table"] tbody tr').length`,
    );
    runner.check('会话表两行，按非缓存降序', rows === 2, String(rows));
    const firstName = await page.evaluate(
      `document.querySelector('[data-testid="insights-table"] tbody tr .insights-session-title')?.textContent`,
    );
    runner.check(
      '排行榜第一行是非缓存最高的会话',
      firstName === '一次写很长的计划',
      String(firstName),
    );
    await page.evaluate(
      `document.querySelectorAll('.insights-point')[0].dispatchEvent(new MouseEvent('click', { bubbles: true })); true`,
    );
    const readout = await page.evaluate(
      `document.querySelector('[data-testid="insights-chart-readout"]')?.textContent`,
    );
    runner.check('点击折线点显示当天 steps', /180 个回合/.test(readout ?? ''), String(readout));
    await screenshot(page, 'insights-ready-dark.png');

    // B. range switch re-requests `days` and redraws.
    const before = service.insightHits;
    await page.evaluate(`document.querySelector('[data-testid="insights-range-30"]').click()`);
    const switched = await page.waitFor(
      `document.querySelectorAll('.insights-point').length === 30`,
      10000,
    );
    runner.check('30 天切换重取并重绘', switched === true && service.insightHits > before);

    // B2. The same range switch pushes evictions past the 3 % budget.
    const warn = await page.evaluate(`(() => ({
      pill: document.querySelector('[data-testid="insights-delivery-warn"]')?.textContent || '',
      note: document.querySelector('[data-testid="insights-delivery-warn-note"]')?.textContent || '',
      evict: document.querySelector('[data-testid="insights-delivery-evict"] .insights-value')?.textContent,
    }))()`);
    runner.check(
      '滑出率 > 3% → 警示色 + 插话容量与预算不匹配',
      warn.evict === '20.0%' &&
        warn.pill.includes('插话容量与预算不匹配') &&
        /有 6 次插话被上下文窗口滑出/.test(warn.note),
      `${warn.evict} · ${warn.pill} · ${warn.note}`,
    );
    await screenshot(page, 'insights-delivery-warn-dark.png');

    // G. light screenshot of the ready board.
    await setTheme(page, 'light');
    const lightReady = await page.waitFor(
      `document.querySelector('[data-testid="insights-card-hit"]') !== null && document.documentElement.dataset.theme === 'light'`,
      15000,
    );
    runner.check('浅色主题正常渲染', lightReady === true);
    await screenshot(page, 'insights-ready-light.png');
  }

  // C. empty window.
  service.reset('empty');
  await setTheme(page, 'dark');
  const emptyReady = await page.waitFor(
    `document.querySelector('[data-testid="insights-empty"]') !== null`,
    15000,
  );
  const emptyText = await page.evaluate(
    `document.querySelector('[data-testid="insights-empty"]')?.textContent || ''`,
  );
  runner.check(
    '全 0 数据 → 空状态',
    emptyReady === true && emptyText.includes('还没有足够的回合'),
    emptyText,
  );
  const deliveryEmpty = await page.evaluate(
    `document.querySelector('[data-testid="insights-delivery-empty"]')?.textContent || ''`,
  );
  runner.check(
    '新装 → 中途投递栏说还没有数据（不是一排 0%）',
    deliveryEmpty.includes('还没有中途投递数据'),
    deliveryEmpty,
  );
  await screenshot(page, 'insights-empty.png');

  // C2. Three-state rule in the UI: a sample of 1 prints 数据不足（样本 1）,
  // never 0.0%, while the break rate (25 turns) still prints its number.
  service.reset('small');
  await page.evaluate(`window.location.reload(); true`);
  const smallReady = await page.waitFor(
    `document.querySelector('[data-testid="insights-delivery-used"]') !== null`,
    15000,
  );
  const small = await page.evaluate(`(() => {
    const read = (id) => document.querySelector('[data-testid="' + id + '"] .insights-value')?.textContent || '';
    return {
      used: read('insights-delivery-used'),
      evict: read('insights-delivery-evict'),
      brk: read('insights-delivery-break'),
      flag: document.querySelector('[data-testid="insights-delivery-used"]')?.getAttribute('data-insufficient'),
    };
  })()`);
  runner.check(
    '样本 1 → 数据不足（样本 1），不是 0.0%',
    smallReady === true &&
      small.used === '数据不足（样本 1）' &&
      small.evict === '数据不足（样本 1）' &&
      small.flag === 'true',
    `${small.used} / ${small.evict}`,
  );
  runner.check('打断率分母 25 ≥ 20 → 正常显示 0.0%', small.brk === '0.0%', String(small.brk));
  await screenshot(page, 'insights-delivery-insufficient-dark.png');

  // D. endpoint failure.
  service.reset('error');
  await page.evaluate(`window.location.reload(); true`);
  const errorReady = await page.waitFor(
    `document.querySelector('[data-testid="insights-error"]') !== null`,
    15000,
  );
  const errorText = await page.evaluate(
    `document.querySelector('[data-testid="insights-error"]')?.textContent || ''`,
  );
  runner.check(
    '接口 500 → 错误态可重试',
    errorReady === true && errorText.includes('insights exploded'),
    errorText,
  );
  await screenshot(page, 'insights-error.png');

  // H. old daemon: the whole `context_health` block is absent → hidden, not 0.
  service.reset('nohealth');
  await page.evaluate(`window.location.reload(); true`);
  const noHealthReady = await page.waitFor(
    `document.querySelector('[data-testid="insights-card-hit"]') !== null`,
    15000,
  );
  const healthAbsent = await page.evaluate(
    `document.querySelector('[data-testid="insights-health"]') === null`,
  );
  runner.check(
    '缺 context_health → 健康块整体隐藏（不显示 0）',
    noHealthReady === true && healthAbsent === true,
  );
  await screenshot(page, 'insights-health-hidden.png');

  // H2. A daemon that predates `/insights/delivery`: the column is hidden, the
  // rest of the board is untouched (404 must not fail the page).
  service.reset('nodelivery');
  await page.evaluate(`window.location.reload(); true`);
  const noDeliveryReady = await page.waitFor(
    `document.querySelector('[data-testid="insights-card-hit"]') !== null`,
    15000,
  );
  const deliveryAbsent = await page.evaluate(
    `document.querySelector('[data-testid="insights-delivery"]') === null`,
  );
  runner.check(
    '缺 /insights/delivery → 中途投递栏整体隐藏（页面不报错）',
    noDeliveryReady === true && deliveryAbsent === true,
  );

  // E. capability missing: no request at all.
  service.reset('unsupported');
  await page.evaluate(`window.location.reload(); true`);
  const unsupported = await page.waitFor(
    `document.querySelector('[data-testid="insights-unsupported"]') !== null`,
    15000,
  );
  const unsupportedText = await page.evaluate(
    `document.querySelector('[data-testid="insights-unsupported"]')?.textContent || ''`,
  );
  runner.check(
    '缺能力位 → 不支持提示且不发请求',
    unsupported === true &&
      unsupportedText.includes('当前 daemon 版本不支持') &&
      service.insightHits === 0,
    `${unsupportedText} · hits=${service.insightHits}`,
  );
  await screenshot(page, 'insights-unsupported.png');

  // The entry itself is capability-gated: with the capability absent it is not
  // rendered in the sidebar at all.
  await boot(page, webBase, '/');
  const chatReady = await page.waitFor(`document.querySelector('.composer') !== null`, 15000);
  const noEntry = await page.evaluate(
    `document.querySelector('[data-testid="session-insights-link"]') === null`,
  );
  runner.check('缺能力位时侧栏不显示入口', chatReady === true && noEntry === true);

  // F. back link + sidebar entry.
  service.reset('ok');
  await boot(page, webBase, '/insights');
  await page.waitFor(`document.querySelector('[data-testid="insights-card-hit"]') !== null`, 15000);
  await page.evaluate(`document.querySelector('[data-testid="insights-back"]').click()`);
  const home = await page.waitFor(
    `location.pathname === '/' && document.querySelector('.composer') !== null`,
    10000,
  );
  runner.check('「返回会话」回到控制台', home === true);
  await page.evaluate(`document.querySelector('[data-testid="session-insights-link"]').click()`);
  const backToBoard = await page.waitFor(
    `location.pathname === '/insights' && document.querySelector('[data-testid="insights-page"]') !== null`,
    10000,
  );
  runner.check('侧栏入口重新进入看板', backToBoard === true);

  // I. `?mock=1` (no backend at all) renders the same block: 7 days is the
  // healthy state (floor 0), 30 days shows the warn counters.
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/?mock=1`)}); true`);
  const mockChat = await page.waitFor(
    `document.querySelector('[data-testid="session-insights-link"]') !== null`,
    15000,
  );
  await page.evaluate(`document.querySelector('[data-testid="session-insights-link"]').click()`);
  const mockReady = await page.waitFor(
    `document.querySelector('[data-testid="insights-health"]') !== null`,
    15000,
  );
  const mockHealth = await page.evaluate(`(() => {
    const read = (id) => document.querySelector('[data-testid="insights-health-' + id + '"] .insights-value')?.textContent;
    return {
      windowMoved: read('window-moved'),
      floorLost: read('floor-lost'),
      avgRows: read('avg-rows'),
      ok: document.querySelector('[data-testid="insights-health-ok"]') !== null,
    };
  })()`);
  runner.check(
    'mock 7 天：健康块四个数字正确且为正常态',
    mockChat === true &&
      mockReady === true &&
      mockHealth.windowMoved === '12' &&
      mockHealth.floorLost === '0' &&
      mockHealth.avgRows === '312.5' &&
      mockHealth.ok === true,
    `${mockHealth.windowMoved} / ${mockHealth.floorLost} / ${mockHealth.avgRows} ok=${mockHealth.ok}`,
  );
  await screenshot(page, 'insights-health-mock-ok.png');

  const failed = runner.summary('E2E insights');
  if (failed > 0) await captureFailure(cdp, page.sessionId);
  process.exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  log(`FAIL  ${error instanceof Error ? error.stack : String(error)}`);
  if (cdp && page) await captureFailure(cdp, page.sessionId);
  process.exitCode = 1;
} finally {
  await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
  await sleep(100);
}
