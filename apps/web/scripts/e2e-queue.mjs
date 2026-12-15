#!/usr/bin/env node
/**
 * Prompt queue end-to-end (contract §28), real DOM + fake service, no backend.
 *
 *   node apps/web/scripts/e2e-queue.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-queue.mjs
 *
 * The console runs its real store/transport against a same-origin fake service
 * that speaks the frozen queue contract. Pinned:
 *
 *   1. two sends while the server is busy → both `202`, draft cleared, no 409
 *      banner, and the queue strip shows exactly two rows (`队列 2`);
 *   2. 「↑ 插队」 promotes the tapped row to the head (server + `queue.reordered`);
 *   3. 「× 删除」 drops a row (DELETE + local renumber);
 *   4. Alt+Enter sends `priority:true` (with `queue:true`) — jump the queue;
 *   5. abort clears the FIFO (`queue.cleared`) → the strip disappears;
 *   6. `429 queue_full` keeps the draft and shows 「队列已满」;
 *   7. an old service that ignores `queue` still answers 409 → the readable
 *      「上一回合仍在运行」 banner (no regression);
 *   8. at 390px the strip does not overflow horizontally.
 *
 *   8b. a `↑` on a ghost (restart emptied the FIFO) answers 404 and the console
 *      **reconciles**: the rows clear and no 「插队失败」 is painted.
 *
 * Screenshots: `apps/web/screenshots/queue-web.png`, `queue-web-390.png`.
 */

import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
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
const OUT = screenshots(WEB_DIR);

const TOKEN = 'e2e-queue-token';
const SESSION_ID = 'ses_queue_e2e';

/** The client sees a running turn (so Stop is shown); sends still queue. */
const SESSION = {
  id: SESSION_ID,
  title: 'Queue session',
  cwd: '/tmp/nini-queue',
  model: 'deepseek-oversea/deepseek-flash',
  status: 'running',
  created_at: '2026-12-03T00:00:00.000Z',
  updated_at: '2026-12-03T00:00:00.000Z',
};

class FakeQueueService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    this.prompts = [];
    this.calls = [];
    /** `queue` (default) | `full` (429) | `busy409` (old service). */
    this.mode = 'queue';
    this.items = [];
    this.queueSeq = 0;
    this.promotes = [];
    this.deletes = [];
    this.aborts = 0;
    /**
     * Steer scenario: the multi-agent daemon (`agents.multi` + `prompt.steer`)
     * and the agent this session is bound to. `null` = the plain single-agent
     * daemon every other scenario runs against, byte for byte.
     */
    this.steerAgentScenario = false;
    this.sessionAgent = null;
  }

  async handle(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    const pathname = url.pathname;
    this.calls.push(`${req.method} ${pathname}`);

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_queue_e2e',
        name: 'nini-queue-e2e',
        version: '0.1.0-queue',
        protocol: 1,
        workspace: '/tmp/nini-queue',
        capabilities: this.steerAgentScenario
          ? ['files', 'agents.multi', 'prompt.steer', 'prompt.queue']
          : ['files'],
        model: 'deepseek-flash',
        model_source: 'file',
        provider_id: 'deepseek-mainland',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: 'deepseek-mainland/deepseek-flash', providers: {} });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      this.json(res, 200, []);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/agents') {
      // ADR-0006: `prompt.steer` is per agent. `opencode` is the agent that
      // cannot be steered mid-turn (the case the composer must explain).
      this.json(res, 200, {
        default: 'nini',
        items: [
          {
            id: 'nini',
            name: 'nini',
            default: true,
            running: true,
            capabilities: { 'prompt.steer': true, 'prompt.queue': true },
          },
          {
            id: 'opencode',
            name: 'opencode',
            default: false,
            running: true,
            capabilities: { 'prompt.steer': false, 'prompt.queue': true },
          },
        ],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: [this.sessionRow()] });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      this.json(res, 200, {
        session: { ...this.sessionRow() },
        messages: [],
        parts: [],
        last_seq: this.seq,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`) {
      this.json(res, 200, { items: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: '.', depth: 2, children: [] });
      return true;
    }

    // --- queue routes (§28.4) ---------------------------------------------
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/queue`) {
      this.json(res, 200, { items: this.items });
      return true;
    }
    const promote = new RegExp(`^/api/sessions/${SESSION_ID}/queue/([^/]+)/promote$`).exec(
      pathname,
    );
    if (req.method === 'POST' && promote) {
      const queueId = decodeURIComponent(promote[1]);
      this.promotes.push(queueId);
      const item = this.items.find((entry) => entry.queue_id === queueId);
      if (!item) {
        this.json(res, 404, { code: 'not_found', message: 'no such queue item' });
        return true;
      }
      this.items = [item, ...this.items.filter((entry) => entry.queue_id !== queueId)];
      this.renumber();
      const ids = this.items.map((entry) => entry.queue_id);
      // Real service shape: reorder events carry bare queue ids, not objects.
      this.emit('queue.reordered', { items: ids, reason: 'promote' });
      this.json(res, 200, { ok: true, queue_id: queueId, position: 1, items: ids });
      return true;
    }
    const remove = new RegExp(`^/api/sessions/${SESSION_ID}/queue/([^/]+)$`).exec(pathname);
    if (req.method === 'DELETE' && remove) {
      const queueId = decodeURIComponent(remove[1]);
      this.deletes.push(queueId);
      const removed = this.items.find((entry) => entry.queue_id === queueId);
      if (!removed) {
        // The real service (§28.4 / `routes.py`) answers a gone row with
        // `404 queue_item_not_found` — the exact answer a restarted daemon gives
        // a row the client still shows.
        this.json(res, 404, {
          code: 'queue_item_not_found',
          message: `unknown queue item ${queueId}`,
        });
        return true;
      }
      this.items = this.items.filter((entry) => entry.queue_id !== queueId);
      this.renumber();
      // The real service also broadcasts `queue.cleared` for the removed id
      // (seq-ordered over the WS, so a late `queue.reordered` cannot resurrect
      // it). The client still filters locally for an instant response.
      this.emit('queue.cleared', {
        reason: 'user',
        items: [{ queue_id: removed.queue_id, text: removed.text }],
      });
      this.json(res, 200, { removed: true });
      return true;
    }

    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/abort`) {
      this.aborts += 1;
      const cleared = this.items.map((entry) => ({ queue_id: entry.queue_id, text: entry.text }));
      this.items = [];
      this.emit('queue.cleared', { reason: 'abort', items: cleared });
      this.json(res, 200, { ok: true, session_id: SESSION_ID, aborted: true, cleared });
      return true;
    }

    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/prompt`) {
      const body = await this.readJson(req);
      this.prompts.push(body);

      if (this.mode === 'full') {
        this.json(res, 429, { code: 'queue_full', message: 'prompt queue is full (10)' });
        return true;
      }
      if (this.mode === 'busy409') {
        this.json(res, 409, {
          code: 'session_busy',
          message: 'a turn is still running for this session',
          running_ms: 5000,
        });
        return true;
      }

      // Busy server: never start the turn, queue it and answer 202.
      this.queueSeq += 1;
      const queueId = `q_${this.queueSeq}`;
      const item = {
        queue_id: queueId,
        position: 0,
        text: String(body.text ?? ''),
        attachments: [],
        created_at: new Date().toISOString(),
      };
      // §28 priority: insert at the head, everything else appends (FIFO).
      if (body.priority === true) this.items.unshift(item);
      else this.items.push(item);
      this.renumber();
      const stored = this.items.find((entry) => entry.queue_id === queueId) ?? item;
      this.emit('prompt.queued', stored);
      this.json(res, 202, {
        queued: true,
        queue_id: queueId,
        position: stored.position,
        message_id: null,
      });
      return true;
    }

    this.json(res, 404, { code: 'not_found', message: `no route for ${req.method} ${pathname}` });
    return true;
  }

  /** One session row, carrying the agent it is bound to (ADR-0006). */
  sessionRow() {
    return {
      ...SESSION,
      queue_len: this.items.length,
      ...(this.sessionAgent ? { agent: this.sessionAgent } : {}),
    };
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      const since = Number(url.searchParams.get('since') || '0');
      if ((url.searchParams.get('token') || '') !== TOKEN) {
        socket.close(4401, 'unauthorized');
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      this.send(
        socket,
        this.envelope(
          'server.hello',
          { server_id: 'srv_queue_e2e', name: 'nini-queue-e2e', protocol: 1 },
          0,
        ),
      );
      for (const event of this.events) if (event.seq > since) this.send(socket, event);
    });
  }

  renumber() {
    this.items = this.items.map((entry, index) => ({ ...entry, position: index + 1 }));
  }

  envelope(type, data, seq) {
    return { v: 1, seq, ts: new Date().toISOString(), type, session: SESSION_ID, data };
  }

  emit(type, data) {
    this.seq += 1;
    const event = this.envelope(type, data, this.seq);
    this.events.push(event);
    for (const socket of this.sockets) this.send(socket, event);
    return event;
  }

  send(socket, message) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }

  async readJson(req) {
    const raw = await new Promise((resolve) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });
    if (!raw || raw.length === 0) return {};
    try {
      return JSON.parse(raw.toString('utf8'));
    } catch {
      return {};
    }
  }

  json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
}

const ROW_COUNT = `document.querySelectorAll('.queue-row').length`;
const ROW_TEXTS = `Array.from(document.querySelectorAll('.queue-row .queue-text')).map((el) => el.textContent)`;
const TEXTAREA = `document.querySelector('.composer textarea')`;

/** Type a draft through the native setter (React ignores `.value = x`). */
async function typeDraft(evaluate, value) {
  await evaluate(setterExpression('.composer textarea', value));
  await sleep(80);
}

const pressEnter = (alt = false) => `(() => {
  const el = document.querySelector('.composer textarea');
  if (!el) return false;
  el.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', bubbles: true, cancelable: true, altKey: ${alt ? 'true' : 'false'},
  }));
  return true;
})()`;

/** Click the promote/remove button of the row whose text contains `needle`. */
const clickOnRow = (needle, selector) => `(() => {
  const rows = Array.from(document.querySelectorAll('.queue-row'));
  const row = rows.find((el) => (el.querySelector('.queue-text')?.textContent || '').includes(${JSON.stringify(needle)}));
  if (!row) return false;
  const button = row.querySelector(${JSON.stringify(selector)});
  if (!button) return false;
  button.click();
  return true;
})()`;

async function runScenario({ runner, page, service }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  // --- connect -----------------------------------------------------------
  await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.topbar')`, 20000);
  await must('会话列表加载', `document.body.textContent.includes('Queue session')`);

  // --- 1. two sends while busy → two queued rows, draft cleared ----------
  await typeDraft(evaluate, '第一条排队');
  await must(
    '发送按钮可用（运行中也能排队）',
    `!document.querySelector('.composer-actions .btn.primary')?.disabled`,
  );
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('第一条入队（队列 1 行）', `${ROW_COUNT} === 1`, 10000);
  runner.check('入队后草稿清空', String(await evaluate(`${TEXTAREA}?.value || ''`)) === '');
  runner.check(
    '入队后没有 409 忙回合提示',
    (await evaluate(`!document.querySelector('.busy-turn')`)) === true,
  );
  runner.check(
    '标题行写明「队列 1」',
    String(await evaluate(`document.querySelector('.queue-bar')?.textContent || ''`)).includes(
      '队列 1',
    ),
  );

  await typeDraft(evaluate, '第二条排队');
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('第二条入队（队列 2 行）', `${ROW_COUNT} === 2`, 10000);
  // The 202 response and the prompt.queued event carry the same id: exactly 2.
  runner.check('202 响应 + 事件不产生重复行', (await evaluate(ROW_COUNT)) === 2);
  const texts = await evaluate(ROW_TEXTS);
  runner.check(
    '两行按 FIFO 顺序',
    texts[0] === '第一条排队' && texts[1] === '第二条排队',
    JSON.stringify(texts),
  );
  runner.check(
    'prompt 体带 queue:true',
    service.prompts.length >= 2 && service.prompts.every((body) => body.queue === true),
    JSON.stringify(service.prompts.map((body) => ({ queue: body.queue }))),
  );
  runner.check(
    '队首行是「已在队首」静态标签，不再给一个装了可点的 ↑',
    (await evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.queue-row'));
      const head = rows.find((el) => el.dataset.position === '1');
      if (!head) return false;
      return !head.querySelector('.queue-promote') && !!head.querySelector('.queue-at-head');
    })()`)) === true,
  );
  runner.check(
    '非队首行仍有「↑ 插队」按钮',
    (await evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.queue-row'));
      const tail = rows.find((el) => el.dataset.position === '2');
      return Boolean(tail && tail.querySelector('button.queue-promote'));
    })()`)) === true,
  );
  await shoot(page, 'queue-web.png');

  // --- 2. promote the second row to the head -----------------------------
  await evaluate(clickOnRow('第二条排队', '.queue-promote'));
  await must('插队后由服务端 + 事件更新为队首', `(${ROW_TEXTS})[0] === '第二条排队'`, 10000);
  runner.check(
    'promote 打到服务端',
    service.promotes.includes('q_2'),
    JSON.stringify(service.promotes),
  );
  const afterPromote = await evaluate(
    `Array.from(document.querySelectorAll('.queue-row')).map((el) => [el.dataset.position, el.querySelector('.queue-text')?.textContent])`,
  );
  runner.check(
    '插队后队首为 #1',
    afterPromote[0]?.[0] === '1' && afterPromote[0]?.[1] === '第二条排队',
    JSON.stringify(afterPromote),
  );

  // --- 3. remove a row ---------------------------------------------------
  await evaluate(clickOnRow('第二条排队', '.queue-remove'));
  await must('删除后只剩 1 行', `${ROW_COUNT} === 1`, 10000);
  runner.check('删除打到服务端', service.deletes.includes('q_2'), JSON.stringify(service.deletes));
  runner.check(
    '剩下的行重排为 #1',
    String(await evaluate(`document.querySelector('.queue-row')?.dataset.position`)) === '1',
  );

  // --- 4. Alt+Enter = priority send --------------------------------------
  await typeDraft(evaluate, '插队发送');
  await evaluate(pressEnter(true));
  // Poll the recorded bodies for the priority flag.
  {
    const deadline = Date.now() + 10000;
    while (!service.prompts.some((body) => body.text === '插队发送') && Date.now() < deadline) {
      await sleep(100);
    }
  }
  const priorityBody = service.prompts.find((body) => body.text === '插队发送');
  runner.check(
    'Alt+Enter 的 prompt 带 priority:true 与 queue:true',
    priorityBody?.priority === true && priorityBody?.queue === true,
    JSON.stringify(priorityBody),
  );
  await must('插队发送也入队', `${ROW_COUNT} === 2`, 10000);
  runner.check(
    'priority 发送插到队首（#1）',
    (await evaluate(
      `Array.from(document.querySelectorAll('.queue-row .queue-text'))[0]?.textContent`,
    )) === '插队发送',
    JSON.stringify(await evaluate(ROW_TEXTS)),
  );

  // --- 5. abort clears the FIFO -----------------------------------------
  await evaluate(clickExpression('.composer-actions .btn.danger'));
  await must('abort 后队列清空（队列条消失）', `!document.querySelector('.queue-bar')`, 10000);
  runner.check('abort 打到服务端', service.aborts >= 1, `aborts=${service.aborts}`);

  // --- 6. 429 queue_full keeps the draft --------------------------------
  service.mode = 'full';
  await typeDraft(evaluate, '这条会撞满队列');
  await evaluate(pressEnter(false));
  await must(
    '队列满时提示「队列已满」',
    `(document.querySelector('.toasts')?.textContent || '').includes('队列已满')`,
    10000,
  );
  runner.check(
    '队列满时草稿保留',
    (await waitFor(`${TEXTAREA}?.value === '这条会撞满队列'`, 5000)) === true,
    String(await evaluate(`${TEXTAREA}?.value || ''`)),
  );
  runner.check(
    '队列满时没有忙回合提示',
    (await evaluate(`!document.querySelector('.busy-turn')`)) === true,
  );

  // 429 did not queue anything.
  await must('队列满时不入队', `!document.querySelector('.queue-bar')`, 5000);

  // --- 7. old service 409 → readable busy banner (regression) ------------
  service.mode = 'busy409';
  await typeDraft(evaluate, '旧服务会 409');
  await evaluate(pressEnter(false));
  await must('旧服务 409 → 忙回合提示条', `!!document.querySelector('.busy-turn')`, 10000);
  const banner = String(await evaluate(`document.querySelector('.busy-turn')?.textContent || ''`));
  runner.check('忙回合提示写明「上一回合仍在运行」', banner.includes('上一回合仍在运行'), banner);
  runner.check(
    '页面上没有裸露的 HTTP 409',
    !String(await evaluate(`document.body.textContent || ''`)).includes('HTTP 409'),
  );
  // --- 8. daemon restart: 404 removal is silent, resume clears the ghosts --
  service.mode = 'queue';
  await typeDraft(evaluate, '幽灵一');
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('幽灵一入队', `${ROW_COUNT} === 1`, 10000);
  await typeDraft(evaluate, '幽灵二');
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('幽灵二入队', `${ROW_COUNT} === 2`, 10000);

  // A restart empties the daemon's in-memory FIFO *without* an event: the tab
  // still shows two rows the service no longer has (§28 keeps this in memory).
  service.items = [];
  runner.check(
    '重启后服务端队列已空（客户端仍显示 2 行）',
    (await evaluate(ROW_COUNT)) === 2 && service.items.length === 0,
  );

  // The `×` on a gone row is 404 `queue_item_not_found` → treated as done:
  // the row goes and no `删除排队项失败` toast is painted.
  const deletesBefore = service.deletes.length;
  await evaluate(clickOnRow('幽灵一', '.queue-remove'));
  await must('404 删除后该行消失', `${ROW_COUNT} === 1`, 10000);
  await sleep(300);
  runner.check(
    '404 删除不弹「删除排队项失败」',
    // The harness pins Chrome to `--lang=zh-CN`; accept the English copy too so
    // this check cannot be decided by a locale.
    (await evaluate(`(() => {
      const text = document.querySelector('.toasts')?.textContent || '';
      return !text.includes('删除排队项失败') && !/could not remove the queued prompt/i.test(text);
    })()`)) === true,
    String(await evaluate(`document.querySelector('.toasts')?.textContent || ''`)),
  );
  runner.check(
    '404 删除确实打到了服务端',
    service.deletes.length === deletesBefore + 1,
    JSON.stringify(service.deletes),
  );

  // Foreground resume is the reconciliation trigger: the remaining ghost must
  // disappear with no click at all.
  const queueGetsBefore = service.calls.filter(
    (call) => call === `GET /api/sessions/${SESSION_ID}/queue`,
  ).length;
  await evaluate(`(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    return true;
  })()`);
  await sleep(200);
  await evaluate(`(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    return true;
  })()`);
  await must('回前台后幽灵行自动消失（无需手动删）', `${ROW_COUNT} === 0`, 10000);
  let refetchedQueue = false;
  {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const now = service.calls.filter(
        (call) => call === `GET /api/sessions/${SESSION_ID}/queue`,
      ).length;
      if (now > queueGetsBefore) {
        refetchedQueue = true;
        break;
      }
      await sleep(100);
    }
  }
  runner.check(
    '回前台重新对账队列（GET /queue）',
    refetchedQueue,
    `queueGets≥${queueGetsBefore + 1}`,
  );
  await evaluate(`(() => {
    delete document.visibilityState;
    return true;
  })()`);

  // --- 9. another restart: the `↑` on a ghost reconciles, never "插队失败" --
  service.mode = 'queue';
  await typeDraft(evaluate, '幽灵甲');
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('幽灵甲入队', `${ROW_COUNT} === 1`, 10000);
  await typeDraft(evaluate, '幽灵乙');
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('幽灵乙入队', `${ROW_COUNT} === 2`, 10000);
  // Let the 202 receipts + `prompt.queued` events settle: a late event arriving
  // after the restart would re-add a row the reconcile just dropped (harness
  // timing, not the client's contract — events are id-deduped, not replayed).
  await sleep(400);

  // The daemon restarted again: its in-memory FIFO is empty, this tab still
  // paints both rows, and row 2 still carries a real `↑` (position 2).
  service.items = [];
  const promoteGetsBefore = service.calls.filter(
    (call) => call === `GET /api/sessions/${SESSION_ID}/queue`,
  ).length;
  const promotesBefore = service.promotes.length;
  await evaluate(clickOnRow('幽灵乙', '.queue-promote'));
  await must('插队幽灵行后队列清空（服务端说它不在队列里）', `${ROW_COUNT} === 0`, 10000);
  await sleep(300);
  runner.check(
    '404 插队不弹「插队失败」',
    (await evaluate(`(() => {
      const text = document.querySelector('.toasts')?.textContent || '';
      return !text.includes('插队失败') && !/could not jump the queue/i.test(text);
    })()`)) === true,
    String(await evaluate(`document.querySelector('.toasts')?.textContent || ''`)),
  );
  await shoot(page, 'queue-web-ghost-promote.png');
  runner.check(
    '404 插队确实打到了服务端',
    service.promotes.length === promotesBefore + 1,
    JSON.stringify(service.promotes),
  );
  let promoteRefetched = false;
  {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const now = service.calls.filter(
        (call) => call === `GET /api/sessions/${SESSION_ID}/queue`,
      ).length;
      if (now > promoteGetsBefore) {
        promoteRefetched = true;
        break;
      }
      await sleep(100);
    }
  }
  runner.check(
    '404 插队后重新对账队列（GET /queue）',
    promoteRefetched,
    `queueGets≥${promoteGetsBefore + 1}`,
  );
}

/** 390px: open a fresh page at phone width and prove the strip does not overflow. */
async function runNarrowScenario({ runner, cdp, base, service }) {
  // Seed a waiting prompt server-side so connecting must restore it from
  // `GET /queue` (contract §28.4) — `queue_len` is non-zero on the session.
  service.items = [
    {
      queue_id: 'q_seed',
      position: 1,
      text: '连接后恢复的排队项',
      attachments: [],
      created_at: new Date().toISOString(),
    },
  ];
  service.queueSeq = Math.max(service.queueSeq ?? 0, 1);

  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await page.send('Page.navigate', { url: `${base}/connect` });
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('窄屏连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('窄屏进入控制台', `!!document.querySelector('.topbar')`, 20000);
  await must('窄屏会话加载', `document.body.textContent.includes('Queue session')`, 15000);

  // Connecting with `queue_len>0` restores the FIFO from the REST read.
  await must(
    '连接后恢复队列条（GET /queue）',
    `${ROW_COUNT} === 1 && document.body.textContent.includes('连接后恢复的排队项')`,
    10000,
  );

  service.mode = 'queue';
  await evaluate(setterExpression('.composer textarea', '窄屏第一条'));
  await sleep(120);
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('窄屏下再入队一行', `${ROW_COUNT} === 2`, 10000);

  const overflow = await evaluate(`(() => {
    const bar = document.querySelector('.queue-bar');
    if (!bar) return 'no-bar';
    const row = bar.querySelector('.queue-row');
    const composer = document.querySelector('.composer');
    const doc = document.documentElement;
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      barOverflow: bar.scrollWidth - bar.clientWidth,
      rowOverflow: row ? row.scrollWidth - row.clientWidth : 0,
      composerOverflow: composer ? composer.scrollWidth - composer.clientWidth : 0,
    };
  })()`);
  runner.check(
    '390px 队列条与输入区不横向溢出',
    overflow &&
      overflow.docOverflow <= 1 &&
      overflow.barOverflow <= 1 &&
      overflow.rowOverflow <= 1 &&
      overflow.composerOverflow <= 1,
    JSON.stringify(overflow),
  );
  await shoot(page, 'queue-web-390.png');

  // Dark theme: the strip consumes tokens only, so it must flip in place.
  await evaluate(`document.documentElement.setAttribute('data-theme', 'dark')`);
  const darkBg = String(await evaluate(`getComputedStyle(document.body).backgroundColor`));
  const darkBarVisible = Boolean(await evaluate(`!!document.querySelector('.queue-bar')`));
  runner.check(
    '深色主题下队列条仍可见（背景变深）',
    (() => {
      const match = /rgba?\(([^)]+)\)/.exec(darkBg);
      if (!match) return false;
      const [r, g, b] = match[1].split(',').map((part) => Number(part.trim()));
      return (r + g + b) / 3 < 40 && darkBarVisible;
    })(),
    darkBg,
  );
  await shoot(page, 'queue-web-dark.png');
}

/**
 * Agent that cannot be steered (opencode): the composer must say *why* Enter
 * queues instead of leaving the send looking dead. A nini session is opened the
 * same way to prove the line is not shown there (steer works).
 */
async function runSteerHintScenario({ runner, cdp, base, service }) {
  const openConsole = async (agent) => {
    service.steerAgentScenario = true;
    service.sessionAgent = agent;
    const page = await openPage(cdp, 'about:blank');
    await page.send('Page.navigate', { url: `${base}/connect` });
    const { evaluate, waitFor } = page;
    const check = makeMust(runner, waitFor);
    await check('steer 场景：连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
    await evaluate(setterExpression('input[name="baseUrl"]', ''));
    await evaluate(setterExpression('input[name="token"]', TOKEN));
    await evaluate(clickExpression('button[type="submit"]'));
    await check('steer 场景：进入控制台', `!!document.querySelector('.topbar')`, 20000);
    await check(
      'steer 场景：会话加载',
      `document.body.textContent.includes('Queue session')`,
      15000,
    );
    return { page, evaluate, waitFor, check };
  };

  // --- opencode: the explanation line, for the whole running turn ----------
  {
    const { page, evaluate, check } = await openConsole('opencode');
    await check(
      'opencode 会话：输入框说明「该 agent 不支持运行中插话」',
      // Chrome is pinned to zh by the harness; the English alternative keeps the
      // check honest if that pin ever moves.
      `(() => {
        const hint = document.querySelector('[data-composer-steer-hint="unavailable"]');
        if (!hint) return false;
        const text = hint.textContent || '';
        return /该 agent 不支持运行中插话/i.test(text) || /cannot be steered/i.test(text);
      })()`,
      10000,
    );
    await check(
      '同一条写明回车会排队',
      `(() => {
        const text = document.querySelector('[data-composer-steer-hint="unavailable"]')?.textContent || '';
        return /回车将排队/i.test(text) || /enter queues/i.test(text);
      })()`,
    );
    runner.check(
      'opencode 会话不再显示旧的「⏎ 插话」提示',
      (await evaluate(`!document.querySelector('[data-composer-steer-hint="1"]')`)) === true,
    );
    await typeDraft(evaluate, '这条会排队');
    await sleep(200);
    runner.check(
      '有草稿时也不会误报「插话」',
      (await evaluate(`!document.querySelector('[data-composer-steer-hint="1"]')`)) === true,
      String(
        await evaluate(`document.querySelector('[data-composer-steer-hint]')?.textContent || ''`),
      ),
    );
    await shoot(page, 'queue-web-steer-unavailable.png');
  }

  // --- nini: steer works, so that line must NOT appear --------------------
  {
    // No screenshot here: the assertion pair below is the whole point, and the
    // opencode page above already carries the visual evidence.
    const { evaluate, check } = await openConsole('nini');
    runner.check(
      'nini 会话不显示「该 agent 不支持插话」',
      (await evaluate(`!document.querySelector('[data-composer-steer-hint="unavailable"]')`)) ===
        true,
    );
    await typeDraft(evaluate, '这条会插话');
    await check(
      'nini 会话仍然是「⏎ 插话 · 排队」提示',
      `(() => {
        const text = document.querySelector('[data-composer-steer-hint="1"]')?.textContent || '';
        return /插话/i.test(text) || /steer/i.test(text);
      })()`,
      10000,
    );
  }
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 65;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const state = { service: null, staticServer: null, chrome: null, cdp: null };

  const cleanup = async () => {
    try {
      state.cdp?.close();
    } catch {
      /* ignore */
    }
    if (state.chrome) {
      state.chrome.proc.kill('SIGKILL');
      await rm(state.chrome.userDataDir, { recursive: true, force: true }).catch(() => {});
    }
    if (state.service?.wss) await new Promise((resolve) => state.service.wss.close(resolve));
    if (state.staticServer) await new Promise((resolve) => state.staticServer.close(resolve));
  };

  try {
    if (!process.env.E2E_SKIP_BUILD) buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    if (!existsSync(path.join(DIST, 'index.html'))) {
      throw new Error('apps/web/dist 不存在，先跑 pnpm -C apps/web build');
    }
    const webPort = await freePort();
    const webBase = `http://127.0.0.1:${webPort}`;
    state.service = new FakeQueueService();
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake queue service + web on ${webBase}`);

    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· chrome headless on :${state.chrome.port}`);

    const page = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await runScenario({ runner, page, service: state.service });
      await runNarrowScenario({
        runner,
        cdp: state.cdp,
        base: webBase,
        service: state.service,
      });
      await runSteerHintScenario({
        runner,
        cdp: state.cdp,
        base: webBase,
        service: state.service,
      });
    } catch (error) {
      await captureFailure(state.cdp, page.sessionId);
      throw error;
    }

    const failed = runner.summary('prompt-queue e2e');
    await cleanup();
    process.exit(failed === 0 ? 0 : 1);
  } catch (error) {
    log(`FATAL: ${error?.stack || error}`);
    await cleanup();
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
