#!/usr/bin/env node
/**
 * T805 — 「访客权限」 settings block (contract §43 + §43.5.2 / §43.6 / §43.7).
 *
 *   node apps/web/scripts/guest-policy.test.mjs
 *
 * The card's hard criteria, pinned at the module boundary (real compiled TS +
 * `react-dom/server`, no browser):
 *
 *   A. **Capability gate** — a daemon without `guest.policy` (old daemon) or a
 *      non-host caller renders **nothing** (not an empty shell); an unknown
 *      settings deep link falls back to the first section.
 *   B. **Four groups + every bit** — the 35 guest-toggleable capability bits
 *      render under 数据 / 功能 / 主机读写 / 审批, each with its own
 *      「关闭后会关掉什么」 description (never just the switch name), and the
 *      PUT body is `{default, approval}` with ALL values and nothing else
 *      (no `codes`, `effective`, `capabilities`; `guest.policy` is preserved,
 *      not rendered as a guest toggle).
 *   C. **Optimistic save + rollback** — the draft is applied before the PUT,
 *      the server's response is adopted on success, and a failed PUT rolls
 *      BOTH sides back to the last saved policy and yields a readable error.
 *   D. **Host-only approval queue** — `GET /api/permissions` rows are filtered
 *      to `host_only: true`; pending cards show requester, capability and
 *      remaining seconds; approving/denying removes the card immediately
 *      (`POST /api/permissions/{id}` body `{decision, by:'web'}`) with rollback
 *      on failure; a timed-out request disappears from pending and is marked.
 *   E. **Denied audit** — `GET /api/policy/guest/denied` rows are filtered to
 *      `guest.denied`, newest first, and render capability group + method/path
 *      + timestamp.
 *   F. **Honest gaps** — the daemon exposes no relay channel list / per-channel
 *      disconnect (contract §19 layer 3) and no policy-change audit endpoint;
 *      the block says so instead of faking an online list or a disconnect
 *      button, and no fake `/api/relay/channels` call is made.
 *   G. **Wiring** — the section sits directly below the pairing console in
 *      服务 and is gated by `canManageGuestPolicy`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const src = path.join(webDir, 'src');

/* --------------------------------------------------------------- compile */

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-guest-policy-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      lib: ['es2022', 'dom', 'dom.iterable'],
      types: [],
      module: 'commonjs',
      moduleResolution: 'node10',
      jsx: 'react-jsx',
      ignoreDeprecations: '6.0',
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      isolatedModules: true,
      outDir,
      rootDir: repoRoot,
      baseUrl: repoRoot,
    },
    include: [
      path.join(src, 'lib/i18n.ts'),
      path.join(src, 'lib/guestPolicy.ts'),
      path.join(src, 'lib/settingsSections.ts'),
      path.join(src, 'components/GuestPolicyAdmin.tsx'),
    ],
  }),
);

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  ['-p', path.join(outDir, 'tsconfig.json')],
  { stdio: 'inherit' },
);

const nodeModules = path.join(outDir, 'node_modules');
mkdirSync(nodeModules, { recursive: true });
for (const name of ['react', 'react-dom', 'scheduler']) {
  symlinkSync(path.join(repoRoot, 'node_modules', name), path.join(nodeModules, name), 'dir');
}

const require = createRequire(import.meta.url);
const load = (relative) => require(path.join(outDir, relative));

const policy = load('apps/web/src/lib/guestPolicy.js');
const sections = load('apps/web/src/lib/settingsSections.js');
const i18n = load('apps/web/src/lib/i18n.js');
const { GuestPolicyAdmin } = load('apps/web/src/components/GuestPolicyAdmin.js');
const { renderToStaticMarkup } = require('react-dom/server');
const { createElement: h } = require('react');

const { t, setLang, MESSAGES } = i18n;
setLang('zh');

/* --------------------------------------------------------------- fixtures */

/** The 36-bit matrix in contract §43.3 order (service `guest_policy.CAPABILITIES`). */
const CAPABILITIES = [
  'sessions.list',
  'sessions.read',
  'sessions.create',
  'sessions.prompt',
  'sessions.manage',
  'sessions.abort',
  'agents.list',
  'agents.use',
  'agents.select',
  'agents.tools',
  'agents.manage',
  'projects.list',
  'projects.select',
  'projects.add',
  'projects.remove',
  'files.read',
  'files.write',
  'files.upload',
  'pty.open',
  'shell.jobs',
  'git.read',
  'git.write',
  'media.generate',
  'questions.answer',
  'permissions.approve',
  'settings.read',
  'settings.write',
  'providers.manage',
  'mcp.manage',
  'imports.run',
  'pairing.manage',
  'restart',
  'insights.read',
  'workspaces.manage',
  'info.read',
  'guest.policy',
];

const DEFAULT_ALLOW = new Set([
  'sessions.list',
  'sessions.read',
  'sessions.prompt',
  'agents.list',
  'agents.use',
  'projects.list',
  'files.read',
  'git.read',
  'questions.answer',
  'info.read',
]);

function defaultMap() {
  const map = {};
  for (const cap of CAPABILITIES) map[cap] = DEFAULT_ALLOW.has(cap) ? 'allow' : 'deny';
  return map;
}

function makePolicy(over = {}) {
  return {
    default: defaultMap(),
    codes: {},
    effective: {},
    capabilities: [...CAPABILITIES],
    approval: { mode: 'ask-host', timeout_s: 120 },
    ...over,
  };
}

function parsedPolicy(over = {}) {
  const parsed = policy.parseGuestPolicy(makePolicy(over));
  assert.ok(parsed, 'fixture must parse');
  return parsed;
}

function makeApproval(over = {}) {
  return {
    id: 'apv_0123456789abcdef',
    session: 'ses_1',
    capability: 'pty.open',
    tool: 'pty.open',
    title: 'Jerry 的 iPhone 请求：pty.open',
    payload: {},
    host_only: true,
    status: 'pending',
    decision: null,
    by: null,
    reason: null,
    requested_by: { id: 'pair_1', label: 'Jerry 的 iPhone', channel: 'ch_000123' },
    created_at: '2026-12-14T10:00:00Z',
    expires_at: '2026-12-14T10:02:00Z',
    resolved_at: null,
    ...over,
  };
}

const NOW = Date.parse('2026-12-14T10:00:30Z'); // 30 s in: 90 s remaining

function auditItem(over = {}) {
  return {
    type: 'guest.denied',
    code_id: 'DIGEST_MUST_NOT_RENDER',
    channel: 'ch_000123',
    capability: 'pty.open',
    method: 'POST',
    path: '/api/files/content',
    at: '2026-12-14T09:59:00Z',
    ...over,
  };
}

function render(props = {}) {
  const state = parsedPolicy();
  return renderToStaticMarkup(
    h(GuestPolicyAdmin, {
      visible: true,
      loading: false,
      error: null,
      notice: null,
      saved: state,
      draft: state,
      busy: false,
      timeoutText: '120',
      timeoutInvalid: false,
      approvals: [],
      approvalsError: null,
      denied: [],
      deniedError: null,
      now: NOW,
      onRefresh() {},
      onChangeBit() {},
      onChangeApprovalMode() {},
      onTimeoutTextChange() {},
      onDiscard() {},
      onSave() {},
      onDecideApproval() {},
      ...props,
    }),
  );
}

/* ------------------------------------------------------------ A. the gate */

test('A1. capability gate: missing guest.policy ⇒ nothing at all (not an empty shell)', () => {
  assert.equal(policy.canManageGuestPolicy(['relay.pairings'], 'host'), false);
  assert.equal(policy.canManageGuestPolicy(undefined, 'host'), false);
  assert.equal(policy.canManageGuestPolicy(['guest.policy'], 'member'), false);
  assert.equal(policy.canManageGuestPolicy(['guest.policy'], 'admin'), false);
  assert.equal(policy.canManageGuestPolicy(['guest.policy'], 'host'), true);
  // A pre-T824 daemon has the policy route but no `actor_role`; the route is
  // host-only regardless, so a missing role is not a demotion signal here.
  assert.equal(policy.canManageGuestPolicy(['guest.policy'], undefined), true);

  assert.equal(render({ visible: false }), '');
  const markup = render({ visible: false });
  assert.equal(markup.includes('settings-guest-policy'), false);
  assert.equal(markup.includes('访客权限'), false);
});

test('A2. deep link to a non-existent settings subpage falls back to the first section', () => {
  assert.equal(sections.sectionFrom('service'), 'service');
  assert.equal(sections.sectionFrom('guest-policy'), 'appearance');
  assert.equal(sections.sectionFrom('policy'), 'appearance');
  assert.equal(sections.sectionFrom('nope'), 'appearance');
  assert.equal(sections.sectionFrom(null), 'appearance');
});

/* ------------------------------------------------ B. four groups + PUT body */

test('B1. four groups render every one of the 35 toggleable capability bits', () => {
  const markup = render();
  const groups = [];
  for (const key of ['data', 'function', 'host', 'approval']) {
    assert.match(
      markup,
      new RegExp(`data-testid="guest-policy-group-${key}"`),
      `missing group ${key}`,
    );
    groups.push(key);
  }
  assert.equal(groups.length, 4);
  // Every guest-toggleable bit has a row + a tri-state control (allow/ask/deny).
  for (const cap of CAPABILITIES) {
    if (cap === 'guest.policy') continue;
    assert.match(
      markup,
      new RegExp(`data-testid="guest-policy-bit-${cap.replace(/\./g, '\\.')}"`),
      `missing switch for ${cap}`,
    );
    assert.match(
      markup,
      new RegExp(`data-testid="guest-policy-desc-${cap.replace(/\./g, '\\.')}"`),
      `missing description for ${cap}`,
    );
  }
  // `guest.policy` is the host-only policy API itself: preserved in the map, never a toggle.
  assert.equal(markup.includes('data-testid="guest-policy-bit-guest.policy"'), false);
  // Three states, not a boolean switch: real policy is allow/ask/deny.
  for (const key of [
    'settings.guestPolicy.state.allow',
    'settings.guestPolicy.state.ask',
    'settings.guestPolicy.state.deny',
  ]) {
    assert.ok(i18n.MESSAGES[key]?.zh && i18n.MESSAGES[key]?.en, `missing ${key}`);
  }
  assert.match(markup, /<option value="allow"/);
  assert.match(markup, /<option value="ask"/);
  assert.match(markup, /<option value="deny"/);
});

test('B2. every switch has a concrete 「关闭后会关掉什么」 line, not just its name', () => {
  const markup = render();
  for (const cap of CAPABILITIES) {
    if (cap === 'guest.policy') continue;
    for (const suffix of ['label', 'desc']) {
      const key = `settings.guestPolicy.bit.${cap}.${suffix}`;
      assert.ok(MESSAGES[key]?.zh?.trim(), `missing zh ${key}`);
      assert.ok(MESSAGES[key]?.en?.trim(), `missing en ${key}`);
    }
    const safe = cap.replace(/\./g, '\\.');
    const desc = new RegExp(`data-testid="guest-policy-desc-${safe}"[^>]*>([^<]+)<`).exec(markup);
    assert.ok(desc, `no description line for ${cap}`);
    const text = desc[1].trim();
    const labelKey = `settings.guestPolicy.bit.${cap}.label`;
    assert.notEqual(text, t(labelKey), `${cap}: description repeats the label`);
    assert.ok(text.length >= 8, `${cap}: description too vague: ${JSON.stringify(text)}`);
    assert.match(text, /关闭后|关闭|不允许|不能|只能/, `${cap}: no concrete effect: ${text}`);
  }
  // Spot-check the card's own example wording.
  const pty = /data-testid="guest-policy-desc-pty\.open"[^>]*>([^<]+)</.exec(markup);
  assert.ok(pty && pty[1].includes('shell'), 'pty.open description must name what it turns off');
  // Both languages exist for every referenced key.
  const zhMissing = Object.keys(MESSAGES).filter(
    (key) => !MESSAGES[key].zh?.trim() || !MESSAGES[key].en?.trim(),
  );
  assert.deepEqual(zhMissing, []);
});

test('B3. approval group renders mode (deny / ask-host) and timeout seconds with copy', () => {
  const markup = render();
  assert.match(markup, /data-testid="guest-policy-approval-mode"/);
  assert.match(markup, /<option value="ask-host"/);
  assert.match(markup, /<option value="deny"/);
  assert.match(markup, /data-testid="guest-policy-approval-timeout"/);
  assert.match(markup, /value="120"/);
  assert.match(markup, /data-testid="guest-policy-desc-approval\.mode"/);
  assert.match(markup, /data-testid="guest-policy-desc-approval\.timeout"/);
  // Timeout invalid state is surfaced and disables save.
  const invalid = render({ timeoutText: '0', timeoutInvalid: true });
  assert.match(invalid, /data-testid="guest-policy-timeout-error"/);
  assert.match(invalid, /data-testid="guest-policy-save"[^>]*disabled/);
});

test('B4. PUT body shape: {default (all values incl guest.policy), approval} and nothing else', () => {
  const state = parsedPolicy();
  const body = policy.buildPolicyPutBody(state);
  assert.deepEqual(Object.keys(body).sort(), ['approval', 'default']);
  assert.deepEqual(body.approval, { mode: 'ask-host', timeout_s: 120 });
  assert.deepEqual(Object.keys(body.default).sort(), [...CAPABILITIES].sort());
  assert.equal(body.default['pty.open'], 'deny');
  assert.equal(body.default['guest.policy'], 'deny');
  assert.equal(body.default['sessions.list'], 'allow');
  for (const forbidden of ['codes', 'effective', 'capabilities']) {
    assert.equal(forbidden in body, false, `PUT body must not carry ${forbidden}`);
  }
  // Changing one bit keeps the rest of the map intact and is reflected in the body.
  const next = policy.withPolicyBit(state, 'pty.open', 'allow');
  assert.notEqual(next, state);
  assert.equal(next.default['pty.open'], 'allow');
  assert.equal(state.default['pty.open'], 'deny', 'state must be immutable');
  assert.equal(policy.buildPolicyPutBody(next).default['pty.open'], 'allow');
  // Approval knobs merge into the same body.
  const mode = policy.withApprovalMode(next, 'deny');
  const timeout = policy.withApprovalTimeout(mode, 45);
  assert.deepEqual(policy.buildPolicyPutBody(timeout).approval, { mode: 'deny', timeout_s: 45 });
  assert.equal(policy.parseTimeoutSeconds('45'), 45);
  assert.equal(policy.parseTimeoutSeconds('0'), null);
  assert.equal(policy.parseTimeoutSeconds('-3'), null);
  assert.equal(policy.parseTimeoutSeconds('abc'), null);
  // A policy without approval (pre-T804 response) omits the key instead of inventing it.
  const noApproval = policy.parseGuestPolicy(makePolicy({ approval: null }));
  assert.deepEqual(Object.keys(policy.buildPolicyPutBody(noApproval)), ['default']);
});

/* -------------------------------------------- C. optimistic save + rollback */

test('C1. optimistic save applies the draft, PUTs the body, then adopts the response', async () => {
  const prev = parsedPolicy();
  const next = policy.withPolicyBit(prev, 'pty.open', 'allow');
  const applied = [];
  const requests = [];
  const server = parseLike(makePolicy({ default: { ...defaultMap(), 'pty.open': 'allow' } }));
  const result = await policy.persistGuestPolicy(prev, next, {
    apply(state) {
      applied.push(state);
    },
    async put(body) {
      requests.push(body);
      return makePolicy({ default: { ...defaultMap(), 'pty.open': 'allow' } });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  // Optimistic first: the draft is visible before the response lands.
  assert.equal(applied[0].default['pty.open'], 'allow');
  assert.equal(requests[0].default['pty.open'], 'allow');
  assert.deepEqual(requests[0].approval, { mode: 'ask-host', timeout_s: 120 });
  assert.equal(result.state.default['pty.open'], 'allow');
  assert.deepEqual(result.state, server);
});

function parseLike(raw) {
  return policy.parseGuestPolicy(raw);
}

test('C2. failed PUT rolls back to the last saved policy and yields readable copy', async () => {
  const prev = parsedPolicy();
  const next = policy.withPolicyBit(prev, 'pty.open', 'allow');
  const applied = [];
  const failure = Object.assign(new Error('unknown capability nope'), {
    status: 422,
    code: 'invalid_policy',
    body: { code: 'invalid_policy', message: 'unknown capability nope' },
  });
  const result = await policy.persistGuestPolicy(prev, next, {
    apply(state) {
      applied.push(state);
    },
    async put() {
      throw failure;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.state, prev);
  assert.equal(result.state.default['pty.open'], 'deny');
  // Applied optimistically, then rolled back: final applied state is `prev`.
  assert.equal(applied.length, 2);
  assert.equal(applied[0].default['pty.open'], 'allow');
  assert.equal(applied[1], prev);
  const copy = policy.policyErrorText(failure);
  assert.match(copy, /策略无效/);
  assert.match(copy, /unknown capability nope/);
  // 403 host-only and generic network errors also get readable, localised copy.
  const forbidden = Object.assign(new Error('forbidden'), { status: 403, code: 'host_only' });
  assert.match(policy.policyErrorText(forbidden), /主机/);
  assert.match(policy.policyErrorText(new Error('offline')), /offline/);
});

/* ------------------------------------------- D. host-only approval queue */

test('D1. GET /api/permissions rows filter to host_only and parse requester/times', () => {
  const raw = {
    items: [
      makeApproval(),
      makeApproval({ id: 'apv_other', host_only: false, requested_by: null }),
      makeApproval({
        id: 'apv_timeout',
        status: 'resolved',
        decision: 'deny',
        by: 'system',
        reason: 'timeout',
        expires_at: '2026-12-14T09:59:00Z',
        resolved_at: '2026-12-14T09:59:01Z',
      }),
    ],
    total: 3,
  };
  const rows = policy.parseHostOnlyApprovals(raw);
  assert.deepEqual(
    rows.map((row) => row.id),
    ['apv_0123456789abcdef', 'apv_timeout'],
  );
  assert.equal(rows[0].requestedBy.label, 'Jerry 的 iPhone');
  assert.equal(rows[0].requestedBy.channel, 'ch_000123');
  assert.equal(rows[0].expiresAt, '2026-12-14T10:02:00Z');
  assert.equal(rows[0].payload, undefined);
});

test('D2. pending queue: requester/what/remaining; approve/deny removes immediately', async () => {
  const items = policy.parseHostOnlyApprovals({ items: [makeApproval()] });
  const split = policy.splitApprovalQueue(items, NOW);
  assert.equal(split.pending.length, 1);
  assert.equal(split.timedOut.length, 0);
  assert.equal(split.pending[0].remainingSeconds, 90);
  assert.equal(policy.approvalRemainingSeconds(items[0], NOW), 90);
  assert.equal(policy.approvalRemainingSeconds(items[0], NOW + 200_000), 0);

  const markup = render({ approvals: items });
  assert.match(markup, /data-testid="guest-policy-approval-apv_0123456789abcdef"/);
  assert.match(markup, /Jerry 的 iPhone/);
  assert.match(markup, /pty\.open/);
  assert.match(markup, /剩余 90 秒/);
  assert.match(markup, /data-testid="guest-policy-approve-apv_0123456789abcdef"/);
  assert.match(markup, /data-testid="guest-policy-deny-apv_0123456789abcdef"/);

  // Approve: card disappears before the POST resolves; body is {decision, by:'web'}.
  const applied = [];
  const posts = [];
  const result = await policy.submitHostOnlyDecision(items, items[0].id, 'allow', {
    apply(next) {
      applied.push(next);
    },
    async post(id, body) {
      posts.push({ id, body });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(posts, [{ id: 'apv_0123456789abcdef', body: { decision: 'allow', by: 'web' } }]);
  assert.equal(applied[0].length, 0, 'removed optimistically');
  assert.equal(result.items.length, 0);
  const gone = render({ approvals: result.items });
  assert.equal(gone.includes('data-testid="guest-policy-approval-apv_0123456789abcdef"'), false);
  assert.match(gone, /data-testid="guest-policy-approvals-empty"/);
  assert.match(gone, /当前没有待批准的请求/);

  // Deny failure rolls the card back and shows a readable error.
  const failedApplied = [];
  const failed = await policy.submitHostOnlyDecision(items, items[0].id, 'deny', {
    apply(next) {
      failedApplied.push(next);
    },
    async post() {
      throw Object.assign(new Error('only host'), { status: 403, code: 'host_only_approval' });
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failedApplied[0].length, 0);
  assert.equal(failedApplied[1], items);
  assert.equal(failed.items.length, 1);
  assert.match(policy.policyErrorText(failed.error), /主机/);
});

test('D3. a timed-out request leaves the pending queue and is marked, not silently dropped', () => {
  const future = makeApproval({ id: 'apv_pending' });
  const late = makeApproval({
    id: 'apv_late',
    expires_at: '2026-12-14T09:59:50Z', // past NOW, server has not swept yet
  });
  const resolvedTimeout = makeApproval({
    id: 'apv_timeout',
    status: 'resolved',
    decision: 'deny',
    by: 'system',
    reason: 'timeout',
    expires_at: '2026-12-14T09:59:00Z',
    resolved_at: '2026-12-14T09:59:01Z',
  });
  const decided = makeApproval({
    id: 'apv_allow',
    status: 'resolved',
    decision: 'allow',
    by: 'host',
  });
  const rows = policy.parseHostOnlyApprovals({
    items: [future, late, resolvedTimeout, decided],
  });
  const split = policy.splitApprovalQueue(rows, NOW);
  assert.deepEqual(
    split.pending.map((item) => item.item.id),
    ['apv_pending'],
  );
  assert.deepEqual(split.timedOut.map((item) => item.id).sort(), ['apv_late', 'apv_timeout']);

  const markup = render({ approvals: rows });
  assert.match(markup, /data-testid="guest-policy-approval-apv_pending"/);
  assert.equal(markup.includes('data-testid="guest-policy-approval-apv_late"'), false);
  assert.equal(markup.includes('data-testid="guest-policy-approval-apv_timeout"'), false);
  assert.equal(markup.includes('data-testid="guest-policy-approval-apv_allow"'), false);
  assert.match(markup, /data-testid="guest-policy-timeout-apv_late"/);
  assert.match(markup, /data-testid="guest-policy-timeout-apv_timeout"/);
  assert.match(markup, /已超时自动拒绝/);
  // The card's wording: timeout is marked as a timeout, not as a host denial.
  assert.match(markup, /超时/);
});

/* ------------------------------------------------- E. denied audit render */

test('E1. recent guest.denied rows render group + method/path + time, newest first', () => {
  const raw = {
    items: [
      auditItem({
        at: '2026-12-14T09:58:00Z',
        capability: 'files.write',
        path: '/api/files/content',
      }),
      auditItem({
        type: 'guest.ask',
        at: '2026-12-14T09:58:30Z',
        capability: 'pty.open',
        path: '/api/pty',
      }),
      auditItem({
        at: '2026-12-14T09:59:00Z',
        capability: 'pty.open',
        method: 'WS',
        path: 'pty.open',
      }),
    ],
    total: 3,
  };
  const rows = policy.parseDeniedAudit(raw, 10);
  assert.equal(rows.length, 2, 'only guest.denied rows are part of this list');
  assert.equal(rows[0].capability, 'pty.open', 'newest first');
  assert.equal(rows[1].capability, 'files.write');
  // Never render the pairing digest even though the server payload carries it.
  const markup = render({ denied: rows });
  assert.equal(markup.includes('DIGEST_MUST_NOT_RENDER'), false);
  assert.match(markup, /data-testid="guest-policy-denied-0"/);
  assert.match(markup, /data-testid="guest-policy-denied-1"/);
  assert.match(markup, /pty\.open/);
  assert.match(markup, /files\.write/);
  assert.match(markup, /WS pty\.open/);
  assert.match(markup, /POST \/api\/files\/content/);
  // Group label + formatted timestamp come from the audit row, not invented.
  assert.match(markup, /主机读写/);
  assert.match(markup, /2026-12-14/);
  // Empty state instead of an empty list.
  const empty = render({ denied: [] });
  assert.match(empty, /data-testid="guest-policy-denied-empty"/);
  assert.match(empty, /暂无被拦记录/);
});

/* --------------------------------------------------------- F. honest gaps */

test('F1. no fake online list / disconnect: the block states the service gap', () => {
  const markup = render();
  assert.match(markup, /data-testid="guest-policy-online-gap"/);
  assert.match(markup, /没有提供中继通道列表|未提供中继通道列表/);
  assert.match(markup, /轮换机器密钥/);
  // No invented rows or disconnect confirmation that could never call a route.
  assert.equal(markup.includes('guest-policy-disconnect'), false);
  assert.equal(markup.includes('当前没有访客在线'), false);
  // And no policy-change audit endpoint is pretended to exist.
  assert.match(markup, /data-testid="guest-policy-audit-gap"/);
  assert.match(markup, /改前改后/);
});

/* ------------------------------------------------------------- G. wiring */

test('G1. SettingsPage places 访客权限 below the pairing console, gated by guest.policy', () => {
  const page = readFileSync(path.join(src, 'components/SettingsPage.tsx'), 'utf8');
  assert.match(page, /canManageGuestPolicy\(server\?\.capabilities, server\?\.actor_role\)/);
  assert.match(page, /import \{ GuestPolicyAdmin \} from '\.\/GuestPolicyAdmin'/);
  const pairingAt = page.indexOf('<PairingAdmin');
  const guestAt = page.indexOf('<GuestPolicyAdmin');
  assert.ok(pairingAt >= 0 && guestAt > pairingAt, '访客权限 must sit below 配对管理');
  assert.match(page, /request\('PUT', '\/api\/policy\/guest'/);
  assert.ok(page.includes('/api/policy/guest/denied?limit='), 'denied audit limit path');
  assert.match(page, /request\('GET', '\/api\/permissions'\)/);
});
