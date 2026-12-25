#!/usr/bin/env node
/**
 * Mid-turn delivery, Web layer (ADR-0007 / design §4.3 + §8), no browser.
 *
 *   node apps/web/scripts/midturn-delivery.test.mjs
 *
 * Two layers are pinned:
 *
 *   1. `lib/steer.ts` — the pure rules: Enter/Stop mapping, the `delivery` body
 *      key, and the exact §8 chip copy. Without `prompt.steer` the body is
 *      byte-identical to the pre-§36 shape (asserted against a literal).
 *   2. `store/useStore.ts` + `store/events.ts` — the send path (steer/queue/
 *      break), the reducer transitions (`turn.steered` / `turn.steer_dropped` /
 *      `turn.broken` / `turn.finished`), and the local withdrawal marker.
 *
 * The store + reducer are compiled with the workspace `tsc` into a temp dir
 * (same approach as `request-hygiene.test.mjs`); `fetch`/`WebSocket` are not
 * needed because the test drives the store directly with a fake transport.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-midturn-web-'));
const buildDir = path.join(outDir, 'build');

const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: WORKSPACE_PATHS,
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/steer.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { applyEvent } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/events.js')).href
);
const steer = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/steer.js')).href);
const { t } = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/i18n.js')).href);

/* -------------------------------------------------------------------------- */
/* fakes + helpers                                                            */
/* -------------------------------------------------------------------------- */

const SESSION = {
  id: 'ses_a',
  title: 'A',
  cwd: '/tmp/a',
  status: 'running',
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:01.000Z',
};

/** What the fake transport answers on the next `POST …/prompt`. */
let promptReply = { status: 200, body: {} };
const requests = [];

const fakeClient = {
  transport: {
    request: async (method, pathName, body) => {
      requests.push({ method, path: pathName, body });
      if (pathName.endsWith('/prompt')) {
        const reply = promptReply;
        if (reply.status >= 400) {
          const error = new Error(reply.body?.message ?? 'error');
          error.status = reply.status;
          error.code = reply.body?.code;
          error.body = reply.body;
          throw error;
        }
        return reply.body;
      }
      return {};
    },
  },
};

function resetStore({ capabilities = [], status = 'running' } = {}) {
  requests.length = 0;
  promptReply = { status: 200, body: {} };
  useStore.setState({
    lastSeq: 0,
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities },
    sessions: { ses_a: { ...SESSION, status } },
    sessionOrder: ['ses_a'],
    activeSessionId: 'ses_a',
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    permissions: [],
    policyNotices: [],
    turnPermissionCount: {},
    turnKey: {},
    historyLoaded: {},
    history: {},
    queues: {},
    sending: {},
    busyNotice: null,
    imageNotice: null,
    fileVersion: 0,
    toasts: [],
    ptyVersion: 0,
    checkpoints: {},
    checkpointExhausted: {},
    steerMeta: {},
    steerRetracted: {},
    breakLines: {},
    evicted: {},
    turnPhase: {},
    draftRefill: null,
    transport: fakeClient,
    status: 'connected',
    sessionHasMore: false,
    sessionCursor: null,
    loadingMoreSessions: false,
    sessionLoadError: null,
  });
}

function lastPromptBody() {
  const hit = [...requests].reverse().find((item) => item.path.endsWith('/prompt'));
  return hit?.body;
}

function applyToStore(events) {
  for (const event of events) {
    const patch = applyEvent(useStore.getState(), event);
    if (patch) useStore.setState(patch);
  }
}

function messageEvent(id, data, seq = 1) {
  return {
    v: 1,
    seq,
    ts: '2026-12-07T00:00:00.000Z',
    type: 'message.created',
    session: 'ses_a',
    data: {
      message: {
        id,
        session: 'ses_a',
        role: 'user',
        created_at: '2026-12-07T00:00:00.000Z',
        parts: [{ id: `${id}_p`, message_id: id, type: 'text', text: 'steer body' }],
        ...(data ? { data } : {}),
      },
    },
  };
}

function event(type, data, seq = 2) {
  return { v: 1, seq, ts: '2026-12-07T00:00:01.000Z', type, session: 'ses_a', data };
}

/** Terminal-free label; the store's `t` defaults to Chinese outside a browser. */
function chipLabel(messageId) {
  const state = useStore.getState();
  const message = state.messageById[messageId];
  const meta = state.steerMeta?.[messageId];
  return steer.steerChipLabel(
    {
      state: message.data.steer_state,
      step: message.data.step,
      confirmedStep: meta?.step,
      position: meta?.position,
      elapsedSeconds: 0,
      phase: state.turnPhase?.ses_a,
    },
    t,
  );
}

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* -------------------------------------------------------------------------- */
/* 1. no capability → today's body byte for byte, no chip                      */
/* -------------------------------------------------------------------------- */

test("without prompt.steer a busy Enter sends today's body (no delivery) and no chip", async () => {
  resetStore({ capabilities: [], status: 'running' });
  promptReply = { status: 200, body: { session: 'ses_a', message_id: 'msg_turn' } };

  const decision = steer.resolveComposerEnter({
    key: 'Enter',
    busy: true,
    supportsSteer: false,
  });
  assert.equal(decision.action, 'submit');
  assert.equal(decision.delivery, undefined);

  const outcome = await useStore.getState().sendPrompt('hello', undefined, {
    delivery: decision.delivery,
  });
  assert.equal(outcome, 'sent');

  const body = lastPromptBody();
  assert.ok(body, 'a prompt request was made');
  assert.equal('delivery' in body, false, 'no delivery key on an incapable runtime');
  // Byte-identical: same keys in the same order as the pre-§36 builder.
  assert.equal(
    JSON.stringify(body),
    JSON.stringify({ text: 'hello', client_request_id: body.client_request_id, queue: true }),
  );
  assert.equal(
    Object.values(useStore.getState().messageById).some((item) => item.data?.steer_of),
    false,
    'no steer chip row was created',
  );
});

/* -------------------------------------------------------------------------- */
/* 2. capability + busy → steer + pending chip                                 */
/* -------------------------------------------------------------------------- */

test('with prompt.steer a busy Enter sends delivery:auto and the server steers → 已受理', async () => {
  resetStore({ capabilities: ['prompt.steer'], status: 'running' });
  promptReply = {
    status: 200,
    body: {
      message_id: 'msg_s1',
      delivered: 'steer',
      delivery_state: 'accepted',
      turn_id: 'turn_1',
    },
  };

  // 2026-12-25 收口：客户端只表达意图（`auto`），steer/queue 由服务端按回合阶段决定。
  const decision = steer.resolveComposerEnter({ key: 'Enter', busy: true, supportsSteer: true });
  assert.equal(decision.delivery, 'auto');
  const outcome = await useStore.getState().sendPrompt('look at the logs', undefined, {
    delivery: decision.delivery,
  });
  assert.equal(outcome, 'sent');
  assert.equal(lastPromptBody().delivery, 'auto');

  const message = useStore.getState().messageById.msg_s1;
  assert.equal(message?.data?.steer_state, 'pending');
  assert.equal(message?.data?.steer_of, 'turn_1');
  assert.match(chipLabel('msg_s1'), /已受理 · 等待投递点/);
});

/* -------------------------------------------------------------------------- */
/* 3–5. reducer-driven chip states                                             */
/* -------------------------------------------------------------------------- */

test('turn.steered{step:7} renders 已插话 without a step counter', () => {
  resetStore({ capabilities: ['prompt.steer'] });
  applyToStore([
    messageEvent('msg_s1', { steer_of: 'turn_1', step: 1, steer_state: 'pending' }),
    event('turn.steered', { message_id: 'msg_s1', step: 7, submitted_step: 1 }, 2),
  ]);
  assert.equal(useStore.getState().messageById.msg_s1.data.steer_state, 'consumed');
  const label = chipLabel('msg_s1');
  assert.match(label, /已插话/);
  // 2026-12-07: no 「第 N 步」 anywhere in the chip copy.
  assert.doesNotMatch(label, /步/);
});

test('turn.steer_dropped{outcome:queued,position:2} renders 已转排队 · 第 2 位', () => {
  resetStore({ capabilities: ['prompt.steer'] });
  applyToStore([
    messageEvent('msg_q1', { steer_of: 'turn_1', step: 1, steer_state: 'pending' }),
    event('turn.steer_dropped', {
      message_id: 'msg_q1',
      reason: 'no_boundary',
      outcome: 'queued',
      position: 2,
    }),
  ]);
  assert.equal(useStore.getState().messageById.msg_q1.data.steer_state, 'queued');
  assert.match(chipLabel('msg_q1'), /已转排队 · 第 2 位/);
});

test('turn.steer_dropped{outcome:discarded} renders 未送达 · 已撤回', () => {
  resetStore({ capabilities: ['prompt.steer'] });
  applyToStore([
    messageEvent('msg_d1', { steer_of: 'turn_1', step: 1, steer_state: 'pending' }),
    event('turn.steer_dropped', {
      message_id: 'msg_d1',
      reason: 'user',
      outcome: 'discarded',
    }),
  ]);
  assert.equal(useStore.getState().messageById.msg_d1.data.steer_state, 'discarded');
  assert.match(chipLabel('msg_d1'), /未送达 · 已撤回/);
});

/* -------------------------------------------------------------------------- */
/* 6. ctrl+Enter → queue (no steer chip)                                       */
/* -------------------------------------------------------------------------- */

test('ctrl+Enter on a busy steer runtime sends delivery:queue and creates no chip', async () => {
  resetStore({ capabilities: ['prompt.steer'], status: 'running' });
  promptReply = { status: 202, body: { queued: true, queue_id: 'q_1', position: 1 } };

  const decision = steer.resolveComposerEnter({
    key: 'Enter',
    ctrlKey: true,
    busy: true,
    supportsSteer: true,
  });
  assert.equal(decision.delivery, 'queue');
  const outcome = await useStore.getState().sendPrompt('afterwards', undefined, {
    delivery: decision.delivery,
  });
  assert.equal(outcome, 'queued');
  assert.equal(lastPromptBody().delivery, 'queue');
  assert.equal(
    Object.values(useStore.getState().messageById).some((item) => item.data?.steer_of),
    false,
  );
  assert.equal(useStore.getState().queues.ses_a?.[0]?.queue_id, 'q_1');
});

/* -------------------------------------------------------------------------- */
/* 7. Stop → break: both copies, and 202 never starts a turn locally            */
/* -------------------------------------------------------------------------- */

test('Stop sends delivery:break; 200 keeps work, 202 waits and starts nothing', async () => {
  // 200 exit: the old turn retired, the break message is the new turn.
  resetStore({ capabilities: ['prompt.steer'], status: 'running' });
  assert.equal(steer.resolveComposerStop(true), 'break');
  promptReply = {
    status: 200,
    body: { aborted: true, queued_next: false, message_id: 'msg_b1', kept_partial: true },
  };
  await useStore.getState().sendPrompt('stop, do this instead', undefined, { delivery: 'break' });
  assert.equal(lastPromptBody().delivery, 'break');
  assert.match(
    steer.breakLineLabel(useStore.getState().breakLines.msg_b1, t),
    /已打断 · 保留已完成的工作/,
  );

  // 202 exit: the message waits at the head; no local turn may start.
  resetStore({ capabilities: ['prompt.steer'], status: 'running' });
  promptReply = {
    status: 202,
    body: {
      aborted: true,
      queued_next: true,
      message_id: 'msg_b2',
      position: 1,
      kept_partial: true,
    },
  };
  useStore.setState({ sessions: { ses_a: { ...SESSION, status: 'idle' } } });
  await useStore.getState().sendPrompt('take over', undefined, { delivery: 'break' });
  assert.equal(lastPromptBody().delivery, 'break');
  const state = useStore.getState();
  assert.match(
    steer.breakLineLabel(state.breakLines.msg_b2, t),
    /已打断 · 回合退场后立即发送（第 1 位）/,
  );
  // No premature `turn.started`: the status stays idle and no phase was set.
  assert.equal(state.sessions.ses_a.status, 'idle');
  assert.equal(state.turnPhase.ses_a, undefined);
});

/* -------------------------------------------------------------------------- */
/* 8. turn.finished.steers_evicted → tail line                                 */
/* -------------------------------------------------------------------------- */

test('turn.finished{steers_evicted:5} records the eviction tail line', () => {
  resetStore({ capabilities: ['prompt.steer'] });
  applyToStore([
    event('turn.started', {}, 1),
    event('turn.finished', { reason: 'completed', steers_evicted: 5 }, 9),
  ]);
  assert.equal(useStore.getState().evicted.ses_a, 5);
  assert.equal(steer.evictedLineLabel(5, t), '▸ 5 条插话已滑出上下文');
});

/* -------------------------------------------------------------------------- */
/* 9. local withdrawal: hide + refill + no resurrection                        */
/* -------------------------------------------------------------------------- */

test('withdraw hides the chip, refills the draft and survives message.updated', () => {
  resetStore({ capabilities: ['prompt.steer'] });
  applyToStore([
    messageEvent('msg_w1', { steer_of: 'turn_1', step: 2, steer_state: 'pending' }, 1),
    event(
      'part.updated',
      {
        message_id: 'msg_w1',
        part: { id: 'msg_w1_p', message_id: 'msg_w1', type: 'text', text: 'steer body' },
      },
      2,
    ),
  ]);
  assert.match(chipLabel('msg_w1'), /已受理 · 等待投递点/);

  const body = useStore.getState().retractSteer('msg_w1', 'withdraw');
  assert.equal(body, 'steer body');
  assert.equal(useStore.getState().steerRetracted.msg_w1, true);
  assert.equal(useStore.getState().draftRefill.sessionId, 'ses_a');
  assert.equal(useStore.getState().draftRefill.text, 'steer body');

  // A late `message.updated` must not resurrect it: the reducer refuses it.
  const resurrect = applyEvent(
    useStore.getState(),
    event('message.updated', {
      message: {
        id: 'msg_w1',
        session: 'ses_a',
        role: 'user',
        created_at: '2026-12-07T00:00:02.000Z',
        parts: [],
        data: { steer_of: 'turn_1', step: 2, steer_state: 'pending' },
      },
    }),
  );
  assert.equal(resurrect, null);
  assert.equal(useStore.getState().steerRetracted.msg_w1, true);
});

/* -------------------------------------------------------------------------- */
/* 7. chip anchoring (ADR-0007 §4.1 fallback)                                  */
/* -------------------------------------------------------------------------- */

test('steerAnchors: a contract-conformant steer hangs under its opener message', () => {
  const rows = [
    { id: 'msg_u1', role: 'user', data: {} },
    { id: 'msg_a1', role: 'assistant', data: {} },
    { id: 'msg_s1', role: 'user', data: { steer_of: 'msg_u1', steer_state: 'consumed' } },
  ];
  const out = steer.steerAnchors(rows, new Set(['msg_u1', 'msg_a1']));
  assert.deepEqual([...out.children.entries()], [['msg_u1', ['msg_s1']]]);
  assert.deepEqual(out.orphan, []);
});

test('steerAnchors: a legacy turn_… anchor falls back to the preceding user opener', () => {
  // Rows written before the fix carry the turn id, which no message owns.
  const rows = [
    { id: 'msg_u0', role: 'user', data: {} },
    { id: 'msg_s0', role: 'user', data: { steer_of: 'turn_0', steer_state: 'consumed' } },
    { id: 'msg_u1', role: 'user', data: {} },
    { id: 'msg_a1', role: 'assistant', data: {} },
    { id: 'msg_s1', role: 'user', data: { steer_of: 'turn_1', steer_state: 'consumed' } },
  ];
  const out = steer.steerAnchors(rows, new Set(['msg_u0', 'msg_u1', 'msg_a1']));
  assert.deepEqual(out.children.get('msg_u0'), ['msg_s0']);
  assert.deepEqual(out.children.get('msg_u1'), ['msg_s1']);
  assert.deepEqual(out.orphan, []);
});

test('steerAnchors: a paged-out opener falls back; no user row at all → orphan', () => {
  const rows = [
    // window starts mid-turn: the opener msg_u0 is not loaded
    { id: 'msg_a0', role: 'assistant', data: {} },
    { id: 'msg_s0', role: 'user', data: { steer_of: 'msg_u0', steer_state: 'pending' } },
  ];
  // no anchorable user message → orphan, never dropped
  assert.deepEqual(steer.steerAnchors(rows, new Set(['msg_a0'])), {
    children: new Map(),
    orphan: ['msg_s0'],
  });
  // once the opener is loaded it anchors there
  const withOpener = [{ id: 'msg_u0', role: 'user', data: {} }, ...rows];
  const out = steer.steerAnchors(withOpener, new Set(['msg_u0', 'msg_a0']));
  assert.deepEqual(out.children.get('msg_u0'), ['msg_s0']);
  assert.deepEqual(out.orphan, []);
});

test('steerAnchors: steer rows never become openers themselves, order is preserved', () => {
  const rows = [
    { id: 'msg_u1', role: 'user', data: {} },
    { id: 'msg_a1', role: 'assistant', data: {} },
    { id: 'msg_s1', role: 'user', data: { steer_of: 'turn_x', steer_state: 'consumed' } },
    { id: 'msg_a2', role: 'assistant', data: {} },
    { id: 'msg_s2', role: 'user', data: { steer_of: 'msg_s1', steer_state: 'consumed' } },
  ];
  const out = steer.steerAnchors(rows, new Set(['msg_u1', 'msg_a1', 'msg_a2']));
  // msg_s2 points at a steer row (not anchorable) → same opener fallback
  assert.deepEqual(out.children.get('msg_u1'), ['msg_s1', 'msg_s2']);
  assert.deepEqual(out.orphan, []);
});

test('steerAnchors: a steer_of pointing at an assistant message hangs on it when shown', () => {
  const rows = [
    { id: 'msg_u1', role: 'user', data: {} },
    { id: 'msg_a1', role: 'assistant', data: {} },
    { id: 'msg_s1', role: 'user', data: { steer_of: 'msg_a1', steer_state: 'consumed' } },
  ];
  const out = steer.steerAnchors(rows, new Set(['msg_u1', 'msg_a1']));
  assert.deepEqual(out.children.get('msg_a1'), ['msg_s1']);
  // folded into a tool run (no message block) → falls back to the opener
  const folded = steer.steerAnchors(rows, new Set(['msg_u1']));
  assert.deepEqual(folded.children.get('msg_u1'), ['msg_s1']);
  assert.deepEqual(folded.orphan, []);
});
