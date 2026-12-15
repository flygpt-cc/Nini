#!/usr/bin/env node
/**
 * Event-stream stability regression for the web console (P0: React error #185).
 *
 * The console used to apply every protocol event as its own store write. With a
 * token-level `part.delta` stream plus the fs watcher's `file.changed` firehose,
 * writes land between React's commit and its passive-effect flush; the
 * `useSyncExternalStore` snapshot check then forces a sync re-render from the
 * passive phase and React's nested-update counter ratchets to its limit:
 *
 *   Maximum update depth exceeded … (error #185)
 *     at getRootForUpdatedFiber → forceStoreRerender → subscribeToStore
 *     at setState (zustand) → handleEvent
 *
 * That throw happens inside the event pump, so the console shows
 * 「事件流中断：… React error #185」and freezes (`lastSeq` stops advancing).
 *
 * This script drives the real built console against a same-origin fake service
 * and asserts:
 *
 *   A. 500 coalesced `part.delta` burst    → every delta applied exactly once
 *   B. socket drop + 300-delta backlog     → `resync.required` → snapshot rebuild
 *                                            → no duplicated text, seq re-anchored
 *   C. `file.changed` storm + big file tree → no #185, page stays responsive
 *   D. optional soak (`SOAK_MS`)           → sockets/timers/heap do not grow
 *   E. T822 ③ rebuild with no snapshot      → exactly ONE `resync.required`
 *                                            (the old cursor fell back to 0 and
 *                                            looped: reconnect → gap → rebuild)
 *
 * Exit code 0 only when every check passes.
 *
 *   node apps/web/scripts/e2e-stream-stability.mjs
 *   SOAK_MS=600000 node apps/web/scripts/e2e-stream-stability.mjs   # 10 min
 */

import { readFileSync } from 'node:fs';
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
  makeMust,
  openPage,
  sleep,
  startChrome,
  stopChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');

const TOKEN = 'e2e-stream-token';
const SESSION_ID = 'ses_stream_e2e';

/**
 * T994 — the fake service must use the **real** replay cap, not a toy 120.
 * The daemon's `EventBus` declares `REPLAY_LIMIT = 5000` in
 * `apps/nini-service/nini_service/bus.py`; read it from source (read-only
 * reference, no Python import), so a change to the daemon constant cannot
 * silently drift from this scenario.
 */
function serviceReplayLimit() {
  const file = path.join(REPO_ROOT, 'apps/nini-service/nini_service/bus.py');
  const source = readFileSync(file, 'utf8');
  const match = /^REPLAY_LIMIT\s*=\s*(\d+)\s*$/m.exec(source);
  if (!match) throw new Error(`REPLAY_LIMIT not found in ${file}`);
  return Number(match[1]);
}
const REPLAY_LIMIT = serviceReplayLimit();
if (REPLAY_LIMIT !== 5000) {
  log(`· T994：service REPLAY_LIMIT=${REPLAY_LIMIT}（来自 apps/nini-service/nini_service/bus.py）`);
}
const BURST_DELTAS = 500;
const BACKLOG_DELTAS = 300;
/** Push the seq gap past the real replay cap with cheap filler frames. */
const GAP_FILLERS = Math.max(0, REPLAY_LIMIT + 1 - BACKLOG_DELTAS);
const FILE_EVENTS = 400;
const SOAK_MS = Number(process.env.SOAK_MS || 15000);

const SESSION = {
  id: SESSION_ID,
  title: 'Stream stability session',
  cwd: '/tmp/nini-stream',
  model: 'nini-stream',
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:00.000Z',
};

/** Token text that survives markdown unchanged, so duplicates are detectable. */
const tokenText = (index) => `delta${index} `;

class FakeStreamService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    this.resyncRequired = 0;
    this.messages = new Map(); // id -> message
    this.parts = new Map(); // id -> part (text accumulated)
    this.messageOrder = [];
    this.partOrder = new Map();
    this.streaming = null;
    this.msgCounter = 0;
    this.treeFetches = 0;
    /** T822 ③ — rebuild-without-a-snapshot scenario counters/flags. */
    this.snapshotFetches = 0;
    this.snapshotReadable = true;
    /** Replay the last N events even when their seq is <= since (at-least-once overlap). */
    this.overlapReplay = 2;
    /** Send every replayed frame twice (duplicate frames inside one batch). */
    this.duplicateFrames = false;
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    const auth = req.headers.authorization || '';
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (pathname === '/health')
      return (json(200, { ok: true, name: 'nini-stream-e2e', version: '0.1.0' }), true);
    if (auth !== `Bearer ${TOKEN}`)
      return (json(401, { code: 'unauthorized', message: 'bad token' }), true);

    if (req.method === 'GET' && pathname === '/api/info')
      return (
        json(200, {
          server_id: 'srv_stream_e2e',
          name: 'nini-stream-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: '/tmp/nini-stream',
        }),
        true
      );
    if (req.method === 'GET' && pathname === '/api/sessions')
      return (json(200, { items: [SESSION] }), true);
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      this.snapshotFetches += 1;
      // T822 ③：`snapshotReadable=false` 模拟「重建期间答不出快照」（会话在断线
      // 期间消失 / 快照读不到）。客户端这时**不能**把游标回落到 0。
      if (!this.snapshotReadable) return (json(200, {}), true);
      return (
        json(200, {
          session: SESSION,
          messages: this.messageOrder.map((id) => this.messages.get(id)),
          parts: [...this.parts.values()],
          last_seq: this.seq,
        }),
        true
      );
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`)
      return (json(200, { items: this.messageOrder.map((id) => this.messages.get(id)) }), true);
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.treeFetches += 1;
      // A workspace root of $HOME produces hundreds of nodes; the point is that
      // a `file.changed` storm must not re-walk it once per event.
      const children = [];
      for (let i = 0; i < 200; i += 1) {
        children.push({
          path: `src/mod-${i}.ts`,
          name: `mod-${i}.ts`,
          type: 'file',
          size: 100 + i,
        });
      }
      for (let i = 0; i < 20; i += 1) {
        children.push({
          path: `pkg${i}`,
          name: `pkg${i}`,
          type: 'dir',
          children: Array.from({ length: 10 }, (_, j) => ({
            path: `pkg${i}/f${j}.ts`,
            name: `f${j}.ts`,
            type: 'file',
          })),
        });
      }
      return (json(200, { path: '.', depth: 2, children }), true);
    }
    if (req.method === 'GET' && pathname === '/api/files/content')
      return (json(200, { path: 'README.md', content: '# x\n', hash: 'h' }), true);
    if (req.method === 'GET' && pathname === '/api/files/diff')
      return (json(200, { path: 'README.md', diff: '' }), true);
    if (req.method === 'POST' && pathname === '/api/pty')
      return (json(200, { pty_id: 'pty_stream_e2e' }), true);
    return (
      json(404, { code: 'not_found', message: `no route for ${req.method} ${pathname}` }),
      true
    );
  }

  attachWebSocket(server) {
    const wss = new WS.Server({ server, path: '/ws' });
    wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      const since = Number(url.searchParams.get('since') || '0');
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
        data: {
          server_id: 'srv_stream_e2e',
          name: 'nini-stream-e2e',
          version: '0.1.0',
          protocol: 1,
        },
      });
      if (this.seq - since > REPLAY_LIMIT) {
        this.resyncRequired += 1;
        this.send(socket, {
          v: 1,
          seq: this.seq,
          ts: new Date().toISOString(),
          type: 'resync.required',
          data: { since, latest: this.seq },
        });
        return;
      }
      for (const event of this.events) {
        if (event.seq > since) {
          this.send(socket, event);
          if (this.duplicateFrames) this.send(socket, event);
        }
      }
      // Overlapping replay: the tail of the log is re-sent even though the client
      // already applied it (`seq <= since`). The client must drop it by seq.
      if (this.overlapReplay > 0) {
        for (const event of this.events.slice(-this.overlapReplay)) {
          if (event.seq > 0 && event.seq <= since) this.send(socket, event);
        }
      }
    });
    return wss;
  }

  send(socket, payload) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      /* socket vanished */
    }
  }

  emit(type, data, session = SESSION_ID) {
    this.seq += 1;
    const event = { v: 1, seq: this.seq, ts: new Date().toISOString(), type, session, data };
    this.events.push(event);
    if (this.events.length > 8000) this.events.splice(0, 4000);
    for (const socket of this.sockets) this.send(socket, event);
    return event;
  }

  startStreaming() {
    const now = new Date().toISOString();
    this.msgCounter += 1;
    const messageId = `msg_stream_${this.msgCounter}`;
    const partId = `prt_stream_${this.msgCounter}`;
    this.messages.set(messageId, {
      id: messageId,
      session: SESSION_ID,
      role: 'assistant',
      status: 'streaming',
      created_at: now,
    });
    this.messageOrder.push(messageId);
    this.parts.set(partId, { id: partId, message_id: messageId, type: 'text', text: '' });
    this.partOrder.set(messageId, [partId]);
    this.streaming = { messageId, partId };
    this.emit('message.created', { message: this.messages.get(messageId) });
    this.emit('part.updated', { message_id: messageId, part: this.parts.get(partId) });
  }

  delta(text) {
    const { messageId, partId } = this.streaming;
    const part = this.parts.get(partId);
    part.text += text;
    this.emit('part.delta', { message_id: messageId, part_id: partId, delta: text });
  }

  /** Burst `count` deltas at ~2ms cadence, batching the socket frames slightly. */
  async burst(start, count) {
    for (let index = 0; index < count; index += 1) {
      this.delta(tokenText(start + index));
      if (index % 50 === 49) await sleep(0);
    }
  }

  /** Rotate to a new assistant message so a long soak does not grow one part forever. */
  rotateStreaming() {
    this.startStreaming();
  }

  heartbeat() {
    const event = {
      v: 1,
      seq: this.seq,
      ts: new Date().toISOString(),
      type: 'server.heartbeat',
      data: { uptime_s: 1 },
    };
    for (const socket of this.sockets) this.send(socket, event);
  }

  dropSockets() {
    for (const socket of this.sockets) {
      try {
        socket.close(1012, 'e2e forced drop');
      } catch {
        /* already gone */
      }
    }
    this.sockets.clear();
  }
}

/** Expected transcript text for a delta range (spaces preserved). */
function expectedText(total) {
  let text = '';
  for (let index = 0; index < total; index += 1) text += tokenText(index);
  return text.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// scenario
// ---------------------------------------------------------------------------

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 39;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const service = new FakeStreamService();
  const port = await freePort();
  const server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  const webBase = `http://127.0.0.1:${port}`;

  const chrome = await startChrome();
  const consoleErrors = [];
  const exceptions = [];
  const cdp = await connectCdp(chrome.wsUrl, (message) => {
    if (message.method === 'Runtime.consoleAPICalled') {
      const text = message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ');
      if (message.params.type === 'error') consoleErrors.push(text);
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      exceptions.push(details.exception?.description || details.text);
    }
  });
  const page = await openPage(cdp, 'about:blank');

  // Same-origin connection (empty baseUrl) + instrumentation installed before
  // the app boots: WebSocket / interval counters and the store probe.
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      try {
        localStorage.setItem('nini.web.connection', JSON.stringify({ mode: 'direct', baseUrl: '', token: ${JSON.stringify(TOKEN)} }));
      } catch (error) {}
      window.__probe = { sockets: 0, socketsOpen: 0, intervals: 0, timers: 0 };
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          super(...args);
          window.__probe.sockets += 1;
          window.__probe.socketsOpen += 1;
          this.addEventListener('close', () => { window.__probe.socketsOpen -= 1; });
        }
      };
      const nativeSetInterval = window.setInterval.bind(window);
      const nativeClearInterval = window.clearInterval.bind(window);
      const liveIntervals = new Set();
      window.setInterval = (fn, ms, ...rest) => {
        const id = nativeSetInterval(fn, ms, ...rest);
        liveIntervals.add(id);
        window.__probe.intervals = liveIntervals.size;
        return id;
      };
      window.clearInterval = (id) => {
        liveIntervals.delete(id);
        window.__probe.intervals = liveIntervals.size;
        return nativeClearInterval(id);
      };
    `,
  });
  await page.send('Page.navigate', { url: `${webBase}/` });
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  try {
    // --- connect -----------------------------------------------------------
    await must(
      '控制台连接成功',
      `document.querySelector('.pill-label')?.textContent === '已连接'`,
      20000,
    );
    await must(
      '会话标题渲染',
      `document.querySelector('.chat-title h2')?.textContent === ${JSON.stringify(SESSION.title)}`,
    );

    const textLength = () =>
      evaluate(
        `(document.querySelector('.msg-assistant .msg-body')?.textContent ?? '').replace(/\\s+/g, ' ').trim().length`,
      );
    const seqNow = async () => {
      const label = await evaluate(`document.querySelector('.pill-seq')?.textContent ?? ''`);
      return Number(String(label).replace(/[^0-9]/g, ''));
    };
    /**
     * "The UI's cursor catches up with the server" is a **convergence** property,
     * not a sample: the check waits (bounded) for the pill to reach the server's
     * current seq and then compares the two numbers it just read. Sampling once
     * and declaring a failure is what produced "UI 502 vs 服务端 802" on a
     * rebuild that was simply still in flight.
     */
    const seqConverged = async (timeout = 20000) => {
      const target = service.seq;
      const reached = await waitFor(
        `Number((document.querySelector('.pill-seq')?.textContent ?? '').replace(/[^0-9]/g, '')) === ${target}`,
        timeout,
      );
      const ui = await seqNow();
      const server = service.seq;
      return {
        ok: Boolean(reached) && ui === server,
        evidence: `UI ${ui} vs 服务端 ${server}（收敛目标 ${target}）`,
      };
    };
    /**
     * Toast evidence that does not depend on *when* it is sampled: a
     * MutationObserver records every 「快照重建」 toast the moment it appears, so
     * the assertion is "shown exactly once" even when the toast (6s TTL) has
     * already left the DOM by the time the transcript assertion runs.
     */
    await evaluate(`(() => {
      window.__rebuildToasts = [];
      const record = () => {
        for (const el of document.querySelectorAll('.toast-text')) {
          const text = el.textContent ?? '';
          if (text.includes('快照重建') && !window.__rebuildToasts.includes(text)) {
            window.__rebuildToasts.push(text);
          }
        }
      };
      record();
      new MutationObserver(record).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      return true;
    })()`);
    /**
     * Rows, and how many *distinct* message ids they carry. A duplicated render
     * shows up as `rows > unique` — a structural invariant, unlike a row count
     * sampled at an arbitrary instant (T952/T984: assert what the DOM says about
     * itself, not how long it took to get there).
     */
    const rowState = () =>
      evaluate(`(() => {
        const rows = [...document.querySelectorAll('.msg')];
        const ids = rows.map((el) => el.getAttribute('data-message-id'));
        return {
          rows: rows.length,
          unique: new Set(ids).size,
          assistant: document.querySelectorAll('.msg-assistant').length,
          dup: ids.filter((id, index) => id === null || ids.indexOf(id) !== index),
        };
      })()`);

    // --- A. 500-delta burst ------------------------------------------------
    service.startStreaming();
    await must('流式消息出现', `!!document.querySelector('.msg-assistant')`, 10000);
    await service.burst(0, BURST_DELTAS);
    const burstExpected = expectedText(BURST_DELTAS);
    let ok = await waitFor(
      `(document.querySelector('.msg-assistant .msg-body')?.textContent ?? '').replace(/\\s+/g, ' ').trim() === ${JSON.stringify(burstExpected)}`,
      20000,
    );
    runner.check(
      '500 条 part.delta 全部按顺序应用一次（无丢失/重复）',
      Boolean(ok),
      ok ? undefined : `实际长度 ${await textLength()}，期望 ${burstExpected.length}`,
    );
    {
      const rows = await rowState();
      runner.check(
        '消息行没有被复制（1 条 assistant，且每个 id 只渲染一次）',
        rows.assistant === 1 && rows.rows === rows.unique,
        JSON.stringify(rows),
      );
    }
    {
      const seq = await seqConverged();
      runner.check('seq 追平服务端', seq.ok, seq.evidence);
    }

    // --- B. drop + backlog → resync.required → snapshot rebuild ------------
    const beforeDrop = service.seq;
    service.dropSockets();
    await sleep(500); // let the client notice and start its backoff
    for (let index = 0; index < BACKLOG_DELTAS; index += 1)
      service.delta(tokenText(BURST_DELTAS + index));
    // Filler frames only advance `seq` (unknown type ignored by client §7):
    // with the real cap (5000) 300 deltas alone is no longer over the limit.
    for (let index = 0; index < GAP_FILLERS; index += 1)
      service.emit('e2e.filler', { gap: index }, SESSION_ID);
    runner.check(
      '构造出超出补发上限的缺口（cap=真实 REPLAY_LIMIT）',
      service.seq - beforeDrop > REPLAY_LIMIT,
      `gap ${service.seq - beforeDrop} vs REPLAY_LIMIT ${REPLAY_LIMIT}`,
    );
    await must(
      '重连后恢复连接状态',
      `document.querySelector('.pill-label')?.textContent === '已连接'`,
      30000,
    );
    await waitFor(`document.querySelector('.pill-label')?.textContent === '已连接'`, 20000);
    const rebuildExpected = expectedText(BURST_DELTAS + BACKLOG_DELTAS);
    ok = await waitFor(
      `(document.querySelector('.msg-assistant .msg-body')?.textContent ?? '').replace(/\\s+/g, ' ').trim() === ${JSON.stringify(rebuildExpected)}`,
      30000,
    );
    runner.check(
      '重建后文本完整且不重复（快照 + 重放不叠字）',
      Boolean(ok),
      ok ? undefined : `实际长度 ${await textLength()}，期望 ${rebuildExpected.length}`,
    );
    runner.check(
      '服务端确实要求过 resync',
      service.resyncRequired > 0,
      `resyncRequired=${service.resyncRequired}`,
    );
    {
      // Convergence, not a snapshot of a moving picture: wait until the DOM is
      // self-consistent (one row per id, exactly one assistant row) and then
      // assert it. A transient duplicate that resolves is fine; one that stays
      // is the bug this check exists for.
      //
      // T1180 — two fixes to the predicate, both required:
      //   1. `rows.length > 0`: the old `rows.length === new Set(ids).size` is
      //      true on an empty list (`0 === 0`), so "nothing rendered yet" was
      //      indistinguishable from "no duplicates". Empty is "not ready", not
      //      "converged".
      //   2. no 5 s wall clock: a `resync()` clears the transcript while the
      //      snapshot is in flight, and on a slow CI runner that gap exceeded
      //      5 s. The rebuild's own completion signal is the pill seq reaching
      //      the server's latest — wait for that (bounded like the 30 s text
      //      wait above) together with the positive row count.
      const targetSeq = service.seq;
      // Return the sampled row state from the same evaluate that decides
      // convergence: sampling it again in a second round-trip is what let a
      // resync clear the DOM in between (the old `rows:0` detail).
      const converged = await waitFor(
        `(() => {
          const rows = [...document.querySelectorAll('.msg')];
          const ids = rows.map((el) => el.getAttribute('data-message-id'));
          const assistant = document.querySelectorAll('.msg-assistant').length;
          const seq = Number((document.querySelector('.pill-seq')?.textContent ?? '').replace(/[^0-9]/g, ''));
          if (rows.length > 0 &&
              rows.length === new Set(ids).size &&
              assistant === 1 &&
              seq >= ${targetSeq}) {
            return JSON.stringify({ rows: rows.length, unique: new Set(ids).size, assistant, seq });
          }
          return '';
        })()`,
        30000,
      );
      const rows = converged ? JSON.parse(String(converged)) : await rowState();
      runner.check(
        '重建后消息仍只有 1 条（且没有重复 id 的行）',
        Boolean(converged) && rows.rows > 0 && rows.assistant === 1 && rows.rows === rows.unique,
        `${JSON.stringify(rows)}${converged ? '' : `（未在 30s 内等到 rows>0 且 seq ≥ ${targetSeq}）`}`,
      );
    }
    {
      const seq = await seqConverged();
      runner.check('重建后 seq 重新锚定到服务端', seq.ok, seq.evidence);
    }
    runner.check('重建期间没有被踢回连接页', (await evaluate('location.pathname')) === '/');
    const firstToast = await evaluate(`window.__rebuildToasts.length`);
    runner.check(
      '实时缺口（用户正看着）弹了 1 条重建提示',
      firstToast === 1,
      `recorded=${firstToast} ${JSON.stringify(await evaluate('window.__rebuildToasts'))}`,
    );

    // --- C. file.changed storm (the #185 trigger) --------------------------
    const stormStart = Date.now();
    for (let index = 0; index < FILE_EVENTS; index += 1) {
      service.emit('file.changed', { path: `src/mod-${index % 200}.ts`, kind: 'modified' });
      if (index % 20 === 19) await sleep(10);
    }
    const stormMs = Date.now() - stormStart;
    const evaluateStart = Date.now();
    const responsive = await evaluate(`document.querySelector('.pill-seq')?.textContent || ''`);
    const roundTrip = Date.now() - evaluateStart;
    runner.check(
      `file.changed 风暴后页面仍可响应（${FILE_EVENTS} 事件 / ${stormMs}ms，往返 ${roundTrip}ms）`,
      Boolean(responsive) && roundTrip < 2000,
      roundTrip >= 2000 ? '主线程被阻塞' : undefined,
    );
    ok = await waitFor(`document.querySelector('.pill-label')?.textContent === '已连接'`, 5000);
    runner.check('风暴后仍保持连接', Boolean(ok));
    await waitFor(
      `Number((document.querySelector('.pill-seq')?.textContent ?? '').replace(/[^0-9]/g, '')) >= ${service.seq}`,
      15000,
    );
    {
      const ui = await seqNow();
      const server = service.seq;
      runner.check(
        '风暴后 seq 继续推进（事件泵没停）',
        ui >= server,
        `UI ${ui} vs 服务端 ${server}`,
      );
    }

    // --- E. T822 ③：没有快照的重建不得变成 resync 自循环 ---------------------
    // 复现条件：重建期间服务端答不出快照（会话在断线期间消失 / 快照读失败）。
    // 旧实现把游标回落到 0 → 每次重连都要求同一段超限补发 → `resync.required`
    // → 重建 → 0 → … 自循环。新实现只允许**一次**重建，然后锚定在 latest 上。
    service.snapshotReadable = false;
    const resyncBeforeLoop = service.resyncRequired;
    const snapshotsBeforeLoop = service.snapshotFetches;
    // The recorder above already answers "how many were ever shown"; this live
    // count is only log evidence, so there is no need to wait out the 6s TTL.
    const toastsBeforeLoop = await evaluate(
      `[...document.querySelectorAll('.toast-text')].filter((el) => el.textContent.includes('快照重建')).length`,
    );
    service.dropSockets();
    await sleep(500);
    // 只推进 seq（filler 帧：客户端按契约 §7 忽略未知类型），不改正文 ——
    // 这一场要证明的是游标，不是文本。
    for (let index = 0; index < REPLAY_LIMIT + 40; index += 1) {
      service.emit('e2e.filler', { index }, SESSION_ID);
    }
    await waitFor(`document.querySelector('.pill-label')?.textContent === '已连接'`, 30000);
    await sleep(4000); // 旧实现：4s 内至少再循环 3 次（退避 250/500/1000/2000ms）
    const loopBuilds = service.resyncRequired - resyncBeforeLoop;
    const loopSnapshots = service.snapshotFetches - snapshotsBeforeLoop;
    runner.check(
      'T822 ③ 无快照重建：resync.required 只出现一次（旧实现自循环）',
      loopBuilds === 1,
      `resyncRequired +${loopBuilds}（期望 1）`,
    );
    runner.check(
      'T822 ③ 重建没有被静音跳过（快照读尝试过）',
      loopSnapshots >= 1,
      `snapshot 读 ${loopSnapshots} 次`,
    );
    runner.check(
      'T822 ③ 重建后仍是已连接',
      (await evaluate(`document.querySelector('.pill-label')?.textContent`)) === '已连接',
    );
    {
      const seq = await seqConverged();
      runner.check('T822 ③ 游标锚在服务端 latest（没有回到 0）', seq.ok, seq.evidence);
    }
    const rebuildToasts = await evaluate(`window.__rebuildToasts.length`);
    runner.check(
      'T822 ③ 同一条重建提示 10 分钟内不再弹（全程只弹过 B 那 1 条）',
      rebuildToasts === 1,
      `before=${toastsBeforeLoop} during=${rebuildToasts}`,
    );
    log(
      `· T822 ③ 日志：resync.required ×${loopBuilds}，snapshot 读 ×${loopSnapshots}，` +
        `toast before=${toastsBeforeLoop} during=${rebuildToasts}`,
    );
    // E 之后正文是空的 ——「快照答不出来」的诚实状态，客户端不会凭空造行。
    // 让快照恢复可用、再制造一次缺口，把正文按快照恢复回来，D 才能从一个
    // 完整的状态开始比较（否则 D 量到的是 E 留下的空/半份转录）。
    service.snapshotReadable = true;
    service.dropSockets();
    for (let index = 0; index < REPLAY_LIMIT + 40; index += 1) {
      service.emit('e2e.filler', { restore: index }, SESSION_ID);
    }
    await waitFor(`document.querySelector('.pill-label')?.textContent === '已连接'`, 30000);
    const restored = await waitFor(
      `document.querySelectorAll('.msg-assistant').length === ${service.messageOrder.length}`,
      15000,
    );
    runner.check('T822 ③ 快照恢复可用后正文按快照回填（不是凭空造行）', Boolean(restored));

    // --- D. duplicate injection (the "no duplicated data" contract) --------
    // Everything below re-sends already-applied frames (at-least-once) and
    // duplicates each frame inside one batch; counts and text must not move.
    const readRows = () =>
      evaluate(
        `[...document.querySelectorAll('.msg-assistant .msg-body')].map((el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim().length)`,
      );
    const expectedLengths = () =>
      service.messageOrder.map((id) => {
        const partIds = service.partOrder.get(id) ?? [];
        return partIds
          .map(
            (partId) => (service.parts.get(partId)?.text ?? '').replace(/\s+/g, ' ').trim().length,
          )
          .reduce((total, length) => total + length, 0);
      });
    const rowsMatchExpected = (rows, expected) =>
      rows.length === expected.length && rows.every((length, index) => length === expected[index]);

    // Snapshot must carry all messages, then the reconnect replays two of them
    // (`seq <= since`) with every frame sent twice.
    service.duplicateFrames = true;
    service.rotateStreaming();
    await service.burst(9000, 6);
    service.rotateStreaming();
    await service.burst(9100, 6);
    await waitFor(`document.querySelectorAll('.msg-assistant').length === 3`, 10000);
    // Setup precondition, not the dedupe contract: the section below re-sends
    // already-applied frames, so all it needs to start from is **3 message rows
    // with unique ids and non-empty bodies**. It deliberately does *not* pin the
    // exact text here: a reconnect that replays `part.delta` twice can leave the
    // text doubled until the next snapshot rebuild (see card
    // `task-part.delta-e2e-stream-stability-d-bf2c03`), which is exactly the state
    // the duplicate-injection scenario then drains and re-checks. The **contract**
    // — «replayed frames must not duplicate text» — is asserted after the ring is
    // explicitly drained (`snapshot + since 重叠重放` and
    // `20 次重连后 … 文本长度不变`), both after the queue has settled.
    {
      const precondition = await evaluate(`(() => {
        const rows = [...document.querySelectorAll('.msg-assistant')];
        const ids = rows.map((row) => row.getAttribute('data-message-id'));
        const bodies = rows.map((row) => (row.querySelector('.msg-body .md')?.textContent ?? '').trim().length);
        return {
          count: rows.length,
          unique: new Set(ids).size,
          emptyBodies: bodies.filter((length) => length === 0).length,
        };
      })()`);
      runner.check(
        '快照前：3 条消息、id 唯一、正文都非空（文本完整性交给下面的重放断言）',
        precondition.count === 3 && precondition.unique === 3 && precondition.emptyBodies === 0,
        JSON.stringify(precondition),
      );
    }

    const resyncBefore = service.resyncRequired;
    service.dropSockets();
    for (let index = 0; index < REPLAY_LIMIT + 40; index += 1)
      service.emit('e2e.filler', { dup: index }, SESSION_ID);
    await waitFor(`document.querySelector('.pill-label')?.textContent === '已连接'`, 30000);
    await sleep(1200);
    runner.check(
      '快照 + since 重叠重放确实走了 resync',
      service.resyncRequired > resyncBefore,
      `resyncRequired ${resyncBefore} → ${service.resyncRequired}`,
    );
    let rows = await readRows();
    runner.check(
      'snapshot 含全部消息 + 重放旧 seq：条数/文本不变（无重复 part、无重复文本）',
      rows.length === service.messageOrder.length && rowsMatchExpected(rows, expectedLengths()),
      `UI ${JSON.stringify(rows)} vs 期望 ${JSON.stringify(expectedLengths())}`,
    );

    // 20 reconnect cycles, each replaying the tail twice (duplicate frames).
    let reconnects = 0;
    for (let round = 0; round < 20; round += 1) {
      service.dropSockets();
      // Wait until the client noticed the drop, then until it resumed, so a
      // "still connected" sample cannot be counted as a successful reconnect.
      await waitFor(`document.querySelector('.pill-label')?.textContent !== '已连接'`, 4000);
      const ok = await waitFor(
        `document.querySelector('.pill-label')?.textContent === '已连接'`,
        15000,
      );
      if (!ok) break;
      reconnects += 1;
      await sleep(150);
    }
    await sleep(800);
    rows = await readRows();
    const expected = expectedLengths();
    runner.check(`连续 ${reconnects} 次重连全部恢复连接`, reconnects === 20, `实际 ${reconnects}`);
    runner.check(
      '20 次重连后：消息行数 = 唯一 id 数（无复制行）',
      rows.length === service.messageOrder.length,
      `UI ${rows.length} 行 vs 服务端 ${service.messageOrder.length} 条`,
    );
    runner.check(
      '20 次重连后：每个 part 的文本长度不变（同一条 delta 不翻倍）',
      rowsMatchExpected(rows, expected),
      `UI ${JSON.stringify(rows)} vs 期望 ${JSON.stringify(expected)}`,
    );
    {
      const seq = await seqConverged();
      runner.check('20 次重连后：seq 仍与服务端一致', seq.ok, seq.evidence);
    }

    // Duplicate `file.changed` frames must not re-walk the whole tree per event.
    service.treeFetches = 0;
    for (let index = 0; index < 40; index += 1)
      service.emit('file.changed', { path: 'src/dup.ts', kind: 'modified' });
    await sleep(900);
    runner.check(
      '同路径 40 条 file.changed 只触发 1 次文件树拉取',
      service.treeFetches === 1,
      `实际 ${service.treeFetches} 次`,
    );
    service.treeFetches = 0;
    for (let index = 0; index < 40; index += 1)
      service.emit('file.changed', { path: `src/p${index}.ts`, kind: 'modified' });
    await sleep(900);
    runner.check(
      '40 个不同路径在合并窗口内只触发 1 次文件树拉取',
      service.treeFetches <= 1,
      `实际 ${service.treeFetches} 次`,
    );

    // --- E. soak ----------------------------------------------------------
    log(`· soak ${Math.round(SOAK_MS / 1000)}s（持续 ~10 delta/s + 心跳 + 文件事件，每 30s 采样）`);
    const soakStarted = Date.now();
    const samples = [];
    let soakDelta = BURST_DELTAS + BACKLOG_DELTAS;
    let deltasInMessage = 0;
    const soakEmitter = setInterval(() => {
      if (deltasInMessage >= 300) {
        service.rotateStreaming();
        deltasInMessage = 0;
      }
      service.delta(tokenText(soakDelta));
      soakDelta += 1;
      deltasInMessage += 1;
    }, 100);
    const soakFiles = setInterval(
      () => service.emit('file.changed', { path: 'src/soak.ts', kind: 'modified' }),
      700,
    );
    const soakBeat = setInterval(() => service.heartbeat(), 30000);
    try {
      while (Date.now() - soakStarted < SOAK_MS) {
        await sleep(Math.min(30000, Math.max(1000, SOAK_MS - (Date.now() - soakStarted))));
        const probe = await evaluate(
          `({
            sockets: window.__probe.socketsOpen,
            opened: window.__probe.sockets,
            intervals: window.__probe.intervals,
            seq: Number((document.querySelector('.pill-seq')?.textContent ?? '').replace(/[^0-9]/g, '')),
            rows: document.querySelectorAll('.msg-assistant').length,
          })`,
        );
        const heap = await page.send('Runtime.getHeapUsage').catch(() => null);
        samples.push({ ...probe, heapMb: heap ? Math.round(heap.usedSize / 1024 / 1024) : null });
        log(
          `  · t+${Math.round((Date.now() - soakStarted) / 1000)}s ${JSON.stringify(samples.at(-1))} serverSeq=${service.seq}`,
        );
        if (samples.length >= 2) {
          const first = samples[0];
          const last = samples.at(-1);
          runner.check(
            `soak: 打开的 WebSocket 不增长（${first.sockets} → ${last.sockets}）`,
            last.sockets <= Math.max(first.sockets, 3),
          );
          runner.check(
            `soak: interval 不泄漏（${first.intervals} → ${last.intervals}）`,
            last.intervals <= first.intervals + 1,
          );
          if (first.heapMb !== null && last.heapMb !== null) {
            runner.check(
              `soak: 堆没有线性增长（${first.heapMb}MB → ${last.heapMb}MB）`,
              last.heapMb < Math.max(first.heapMb * 3, first.heapMb + 120),
            );
          }
        }
        runner.check(
          'soak: 仍保持连接',
          (await evaluate(`document.querySelector('.pill-label')?.textContent`)) === '已连接',
        );
      }
    } finally {
      clearInterval(soakEmitter);
      clearInterval(soakFiles);
      clearInterval(soakBeat);
    }
    if (samples.length > 0) {
      const last = samples.at(-1);
      runner.check(
        'soak: seq 追平服务端（事件泵没落后）',
        last.seq >= service.seq - 5,
        `UI ${last.seq} vs 服务端 ${service.seq}`,
      );
      runner.check(
        'soak: 消息行数与服务端一致（流式轮转没有复制/丢行）',
        last.rows === service.messageOrder.length,
        `UI ${last.rows} 行 vs 服务端 ${service.messageOrder.length} 条`,
      );
    }

    // --- error gates -------------------------------------------------------
    const depthErrors = [...consoleErrors, ...exceptions].filter((text) =>
      /185|Maximum update depth|getSnapshot should be cached/i.test(String(text)),
    );
    runner.check(
      '没有 React #185 / getSnapshot 告警',
      depthErrors.length === 0,
      depthErrors.slice(0, 2).join(' | ').slice(0, 400),
    );
    runner.check(
      '没有未捕获异常',
      exceptions.length === 0,
      exceptions.slice(0, 2).join(' | ').slice(0, 400),
    );
    const toastTexts = await evaluate(
      `[...document.querySelectorAll('.toast-text')].map((el) => el.textContent).join(' | ')`,
    );
    runner.check(
      '没有「事件流中断」/ React #185 toast',
      !/185|Maximum update depth|事件流中断/.test(String(toastTexts)),
      String(toastTexts).slice(0, 400),
    );
    runner.check(
      '没有其它 console.error',
      consoleErrors.length === 0,
      consoleErrors.slice(0, 2).join(' | ').slice(0, 400),
    );
  } catch (error) {
    runner.check('场景执行完成', false, error instanceof Error ? error.message : String(error));
    await captureFailure(cdp, page.sessionId);
  }

  const failed = runner.summary('stream stability e2e');
  cdp.close();
  await stopChrome(chrome);
  server.close();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(2);
});
