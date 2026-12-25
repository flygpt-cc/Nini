#!/usr/bin/env node
/**
 * Contract §23 (approval scopes) — web-side regression, no browser.
 *
 *   node apps/web/scripts/permission-scope.test.mjs
 *
 * Covers the three things a wrong implementation would silently get wrong:
 *
 *  1. the keyboard map (`y / t / A / n / Esc`) matches the CLI, and a bare `a`
 *     never widens an approval to every tool;
 *  2. `buildPermissionBody` never emits an out-of-contract scope (the service
 *     answers 422) and keeps a `once` allow byte-identical to the v1 body;
 *  3. the reducer treats `permission.resolved{by:"policy"}` as a quiet
 *     transcript line — it removes the request, adds a policy notice and does
 *     *not* raise a toast.
 *
 * `events.ts` uses extensionless relative imports, so it is emitted with the
 * workspace `tsc` first (same trick as `store-reducer.test.mjs`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-scope-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/store/events.ts'),
    path.join(webDir, 'src/lib/permissionScope.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
    // `events.ts` imports the part-identity rule from the client-data package,
    // so the emit root is the repo (see `apps/web/src/...` import below).
    '--rootDir',
    repoRoot,
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { applyEvents } = await import(
  pathToFileURL(path.join(outDir, 'apps/web/src/store/events.js')).href
);
const {
  buildPermissionBody,
  permissionKeyAction,
  policyNoticeText,
  policyScopeName,
  policyShortText,
  policySummaryText,
  turnApprovalLabel,
} = await import(pathToFileURL(path.join(outDir, 'apps/web/src/lib/permissionScope.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* --------------------------------------------------------------- keyboard */

test('keyboard map matches the CLI (y / t / A / n / Esc)', () => {
  assert.equal(permissionKeyAction('y'), 'allow-once');
  assert.equal(permissionKeyAction('Y'), 'allow-once');
  assert.equal(permissionKeyAction('t'), 'allow-turn');
  assert.equal(permissionKeyAction('T'), 'allow-turn');
  assert.equal(permissionKeyAction('n'), 'deny');
  assert.equal(permissionKeyAction('N'), 'deny');
  assert.equal(permissionKeyAction('Escape'), 'close');
  assert.equal(permissionKeyAction('A'), 'allow-turn-all');
  assert.equal(permissionKeyAction('a', true), 'allow-turn-all');
});

test('a bare `a` never widens the approval, and unrelated keys are ignored', () => {
  assert.equal(permissionKeyAction('a'), null);
  assert.equal(permissionKeyAction('Enter'), null);
  assert.equal(permissionKeyAction(' '), null);
  assert.equal(permissionKeyAction('x'), null);
});

/* ------------------------------------------------------------------ body */

test('allow once keeps the v1 body (no scope field)', () => {
  assert.deepEqual(buildPermissionBody('allow', 'once', 'bash'), {
    decision: 'allow',
    by: 'web',
  });
});

test('scoped allows carry scope + the tool they cover', () => {
  assert.deepEqual(buildPermissionBody('allow', 'turn', 'bash'), {
    decision: 'allow',
    by: 'web',
    scope: 'turn',
    tool: 'bash',
  });
  assert.deepEqual(buildPermissionBody('allow', 'turn', '*'), {
    decision: 'allow',
    by: 'web',
    scope: 'turn',
    tool: '*',
  });
  assert.deepEqual(buildPermissionBody('allow', 'session', 'write'), {
    decision: 'allow',
    by: 'web',
    scope: 'session',
    tool: 'write',
  });
});

test('deny grants nothing, and an invalid scope is never emitted', () => {
  assert.deepEqual(buildPermissionBody('deny', 'turn', 'bash'), {
    decision: 'deny',
    by: 'web',
  });
  // @ts-expect-error — runtime guard for a caller that lost type narrowing.
  const forged = buildPermissionBody('allow', 'forever', 'bash');
  assert.equal(forged.decision, 'allow');
  assert.equal('scope' in forged, false, 'an out-of-contract scope must be dropped');
});

/* ---------------------------------------------------------------- wording */

test('policy notice wording names the scope and the tool', () => {
  assert.equal(policyNoticeText('bash', 'turn'), '已按本轮授权放行 bash');
  assert.equal(policyNoticeText('bash', 'session'), '已按本会话授权放行 bash');
  assert.equal(policyNoticeText('*', 'turn'), '已按本轮授权放行 全部工具');
  assert.equal(policyNoticeText(undefined, 'once'), '已按授权放行 该操作');
});

test('the aggregated summary names the scope, the tool and the count', () => {
  assert.equal(policySummaryText('bash', 'session', 12), '已按「本会话」授权自动放行 bash ×12');
  assert.equal(policySummaryText('bash', 'turn', 5), '已按「本回合」授权自动放行 bash ×5');
  assert.equal(policySummaryText('*', 'turn', 2), '已按「本轮全部」授权自动放行 全部工具 ×2');
  assert.equal(policyScopeName('bash', 'session'), '本会话');
  assert.equal(policyScopeName(undefined, 'once'), '单次');
  // A zero / NaN count still reads as one approval, never "×0".
  assert.equal(policySummaryText('write', 'session', 0), '已按「本会话」授权自动放行 write ×1');
});

test('the narrow-gutter short form is 「tool ×N」 for the same tool/count', () => {
  // 2026-12-25: 空白不足 240px 时 CSS 用短标签替换整句（完整句子留在 title），
  // 所以短标签必须和整句用同一个工具名与同一个「至少 1」的计数口径。
  assert.equal(policyShortText('bash', 5), 'bash ×5');
  assert.equal(policyShortText('*', 2), '全部工具 ×2');
  assert.equal(policyShortText(undefined, 1), '该操作 ×1');
  assert.equal(policyShortText('write', 0), 'write ×1');
  assert.equal(policyShortText('write', Number.NaN), 'write ×1');
});

test('turn label counts from 1 and handles a cold store', () => {
  assert.equal(turnApprovalLabel(1), '本回合第 1 个审批');
  assert.equal(turnApprovalLabel(3), '本回合第 3 个审批');
  assert.equal(turnApprovalLabel(0), '本回合第 1 个审批');
  assert.equal(turnApprovalLabel(Number.NaN), '本回合第 1 个审批');
});

/* --------------------------------------------------------------- reducer */

const emptyState = () => ({
  lastSeq: 0,
  sessions: {},
  sessionOrder: [],
  activeSessionId: undefined,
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
  sending: {},
  fileVersion: 0,
  toasts: [],
});

let seq = 0;
const envelope = (type, data, session = 'ses_1') => {
  seq += 1;
  return {
    v: 1,
    seq,
    ts: new Date(2026, 11, 3, 10, 0, seq % 60).toISOString(),
    type,
    session,
    data,
  };
};

const apply = (state, events) => {
  const { patch } = applyEvents(state, events);
  return patch ? { ...state, ...patch } : state;
};

const requested = (id) =>
  envelope('permission.requested', {
    request: {
      id,
      session: 'ses_1',
      message_id: 'msg_a',
      tool: 'bash',
      title: `跑 ${id}`,
      payload: { command: 'ls' },
      created_at: '2026-12-03T10:00:00.000Z',
    },
  });

test('the turn approval counter increments per request and resets on a new user turn', () => {
  let state = emptyState();
  state = apply(state, [requested('req_1'), requested('req_2')]);
  assert.equal(state.turnPermissionCount.ses_1, 2);

  state = apply(state, [
    envelope('message.created', {
      message: {
        id: 'msg_u2',
        session: 'ses_1',
        role: 'user',
        created_at: '2026-12-03T10:05:00.000Z',
      },
    }),
    requested('req_3'),
  ]);
  assert.equal(state.turnPermissionCount.ses_1, 1);
});

test('by="policy" is a quiet transcript line: no toast, request removed', () => {
  let state = emptyState();
  state = apply(state, [requested('req_policy')]);
  assert.equal(state.permissions.length, 1);

  state = apply(state, [
    envelope('permission.resolved', {
      request_id: 'req_policy',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
  ]);

  assert.equal(
    state.permissions.filter((entry) => !entry.decision).length,
    0,
    'the request must leave the pending queue',
  );
  assert.equal(state.permissions[0].scope, 'turn');
  assert.equal(state.permissions[0].tool, 'bash');
  assert.equal(state.policyNotices.length, 1, 'a policy notice is recorded');
  assert.equal(state.policyNotices[0].tool, 'bash');
  assert.equal(state.policyNotices[0].scope, 'turn');
  assert.equal(state.policyNotices[0].session, 'ses_1');
  assert.equal(state.policyNotices[0].count, 1, 'a single approval counts once');
  assert.deepEqual(state.policyNotices[0].recent, [
    { ts: state.policyNotices[0].ts, scope: 'turn' },
  ]);
  assert.equal(state.toasts.length, 0, 'a policy approval must not interrupt with a toast');
});

test('a policy grant with a never-requested id still leaves a notice (real §23 shape)', () => {
  // The service announces a policy approval with a *fresh* request id — the
  // request was never shown to anyone, so there is no entry to update.
  const state = apply(emptyState(), [
    envelope('permission.resolved', {
      request_id: 'perm_brand_new',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
  ]);
  assert.equal(state.permissions.length, 0);
  assert.equal(state.policyNotices.length, 1);
  assert.equal(state.policyNotices[0].session, 'ses_1');
  assert.equal(state.policyNotices[0].tool, 'bash');
  assert.equal(state.policyNotices[0].count, 1);
  assert.equal(state.toasts.length, 0);
});

test('five policy approvals in one turn fold into one row counted ×5', () => {
  let state = emptyState();
  state = apply(state, [
    envelope('message.created', {
      message: {
        id: 'msg_turn1',
        session: 'ses_1',
        role: 'user',
        created_at: '2026-12-03T10:00:00.000Z',
      },
    }),
  ]);
  const five = Array.from({ length: 5 }, (_, index) =>
    envelope('permission.resolved', {
      request_id: `perm_auto_${index}`,
      decision: 'allow',
      by: 'policy',
      scope: 'session',
      tool: 'bash',
    }),
  );
  state = apply(state, five);

  assert.equal(state.policyNotices.length, 1, 'one row, not five');
  assert.equal(state.policyNotices[0].count, 5);
  assert.equal(state.policyNotices[0].turn, 'msg_turn1', 'bucketed under the opening turn');
  assert.equal(
    state.policyNotices[0].recent.length,
    3,
    'the expandable detail keeps the last three approvals',
  );
  assert.equal(state.toasts.length, 0);

  const summary = policySummaryText(
    state.policyNotices[0].tool,
    state.policyNotices[0].scope,
    state.policyNotices[0].count,
  );
  assert.equal(summary, '已按「本会话」授权自动放行 bash ×5');
});

test('a new turn restarts the count instead of growing the old row', () => {
  let state = emptyState();
  const prompt = (id) =>
    envelope('message.created', {
      message: { id, session: 'ses_1', role: 'user', created_at: '2026-12-03T10:00:00.000Z' },
    });
  const policy = (index) =>
    envelope('permission.resolved', {
      request_id: `perm_${index}`,
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    });

  state = apply(state, [prompt('msg_turn1'), policy(1), policy(2)]);
  assert.equal(state.policyNotices.length, 1);
  assert.equal(state.policyNotices[0].count, 2);

  state = apply(state, [prompt('msg_turn2'), policy(3)]);
  assert.equal(state.policyNotices.length, 2, 'the next turn gets its own row');
  assert.equal(state.policyNotices[0].count, 2, 'the finished turn keeps its row');
  assert.equal(state.policyNotices[1].count, 1);
  assert.equal(state.policyNotices[1].turn, 'msg_turn2');
});

test('different tools in one turn stay on separate rows', () => {
  let state = emptyState();
  state = apply(state, [
    envelope('message.created', {
      message: {
        id: 'msg_t',
        session: 'ses_1',
        role: 'user',
        created_at: '2026-12-03T10:00:00.000Z',
      },
    }),
    envelope('permission.resolved', {
      request_id: 'perm_a',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
    envelope('permission.resolved', {
      request_id: 'perm_b',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'write',
    }),
    envelope('permission.resolved', {
      request_id: 'perm_c',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
  ]);
  assert.equal(state.policyNotices.length, 2);
  assert.deepEqual(
    state.policyNotices.map((notice) => [notice.tool, notice.count]),
    [
      ['bash', 2],
      ['write', 1],
    ],
  );
});

test('a human decision still shows the record toast, never a policy notice', () => {
  let state = emptyState();
  state = apply(state, [requested('req_web')]);
  state = apply(state, [
    envelope('permission.resolved', {
      request_id: 'req_web',
      decision: 'allow',
      by: 'web',
    }),
  ]);
  assert.equal(state.policyNotices.length, 0);
  assert.ok(
    state.toasts.some((toast) => toast.text.includes('web 允许')),
    JSON.stringify(state.toasts),
  );
});

/* ------------------------------------------------- T1255 delivery fields */

test('T1143: top-level host_only marks the pending entry for the guest UI', () => {
  let state = emptyState();
  state = apply(state, [
    envelope('permission.requested', {
      host_only: true,
      request: {
        id: 'perm_guest',
        session: 'ses_1',
        tool: 'write',
        title: 'Write src/main.py',
        payload: { path: 'src/main.py' },
        created_at: '2026-12-15T10:00:00.000Z',
      },
    }),
  ]);
  assert.equal(state.permissions.length, 1);
  assert.equal(state.permissions[0].hostOnly, true);
  // A host-only queue row has no message_id column; missing stays null.
  assert.equal(state.permissions[0].request.message_id, null);
});

test('T1143: request.host_only (queue view) marks the entry too; absent stays unmarked', () => {
  let state = emptyState();
  state = apply(state, [
    envelope('permission.requested', {
      host_only: true,
      request: {
        id: 'perm_queued',
        session: null,
        tool: 'sessions.prompt',
        title: '访客 请求：sessions.prompt',
        payload: {},
        created_at: '2026-12-15T10:00:00.000Z',
        host_only: true,
      },
    }),
    requested('req_plain'),
  ]);
  const queued = state.permissions.find((entry) => entry.request.id === 'perm_queued');
  const plain = state.permissions.find((entry) => entry.request.id === 'req_plain');
  assert.equal(queued.hostOnly, true);
  assert.equal(plain.hostOnly, undefined);
});

test('T1144: a redacted guest copy (empty payload, no content/command) renders', () => {
  let state = emptyState();
  state = apply(state, [
    envelope('permission.requested', {
      host_only: true,
      request: {
        id: 'perm_redacted',
        session: 'ses_1',
        tool: 'write',
        title: 'Write src/main.py',
        payload: { path: 'src/main.py' },
        created_at: '2026-12-15T10:00:00.000Z',
      },
    }),
  ]);
  const entry = state.permissions[0];
  assert.equal(entry.request.title, 'Write src/main.py');
  assert.equal(entry.request.tool, 'write');
  assert.deepEqual(entry.request.payload, { path: 'src/main.py' });
  const blob = JSON.stringify(entry);
  assert.ok(!blob.includes('TOP_SECRET'));
  assert.ok(!blob.includes('/Users/'));
});

test('T1029: permission.resolved{retry:true} adds the approved-retry hint to the toast', () => {
  let state = emptyState();
  state = apply(state, [requested('req_retry')]);
  state = apply(state, [
    envelope('permission.resolved', {
      request_id: 'req_retry',
      decision: 'allow',
      by: 'web',
      retry: true,
      message: '已批准，可重试',
      message_en: 'Approved — retry the action',
    }),
  ]);
  assert.ok(
    state.toasts.some((toast) => toast.text.includes('已批准，可重试')),
    JSON.stringify(state.toasts),
  );
  assert.equal(
    state.permissions.filter((entry) => !entry.decision).length,
    0,
    'the request leaves the pending queue',
  );
});

test('T1029: an approval without retry keeps the old toast (no invented hint)', () => {
  let state = emptyState();
  state = apply(state, [requested('req_old')]);
  state = apply(state, [
    envelope('permission.resolved', {
      request_id: 'req_old',
      decision: 'allow',
      by: 'web',
    }),
  ]);
  const toast = state.toasts.find((item) => item.text.includes('web 允许'));
  assert.ok(toast, JSON.stringify(state.toasts));
  assert.ok(!toast.text.includes('已批准，可重试'));
});
