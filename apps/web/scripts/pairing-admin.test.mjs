#!/usr/bin/env node
/**
 * T800 — the host-side pairing console (contract §49), end to end at the
 * module boundary.
 *
 *   node apps/web/scripts/pairing-admin.test.mjs
 *
 * What must hold (the card's hard criteria):
 *
 *   A. **Gate (§49.5)** — `relay.pairings` **and** actor_role ∈ {host, admin}
 *      render the block; an old daemon (no bit) and a member render **nothing**
 *      (not a disabled button, not an empty list).
 *   B. **No digest** — a pair response that carries `id` / `code_id` /
 *      `code_sha256` reaches screen state as `{code, expiresAt}` only; the
 *      rendered markup cannot contain the digest value or its field names.
 *      (A 50-bit code's sha256 is a login, §44.3 / T866.)
 *   C. **Length is read, not assumed** — `AB12CDE34F` renders as
 *      `AB12C-DE34F`; canonical length is asserted (10), plus the legacy
 *      6-digit shape stays verbatim.
 *   D. **Three degradations (§49.2 / §49.5)** — missing capability ⇒ block
 *      absent; `enabled=false` ⇒ status + one explanation, roster/generate/
 *      rotate not rendered; empty roster ⇒ 「没有待使用的码」.
 *   E. **Revocation copy (T875)** — the armed row says open channels are kept
 *      and a reconnect is refused; it does **not** say "drops every device".
 *   F. **Wiring** — the block lands in 服务 next to the renamed 「远程机器」
 *      address-book row (`settings-pairing-row`, still a single marker).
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

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-pairing-admin-'));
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
      path.join(src, 'lib/clipboard.ts'),
      path.join(src, 'lib/pairingAdmin.ts'),
      path.join(src, 'components/SettingsInfo.tsx'),
      path.join(src, 'components/PairingAdmin.tsx'),
    ],
  }),
);

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  ['-p', path.join(outDir, 'tsconfig.json')],
  {
    stdio: 'inherit',
  },
);

const nodeModules = path.join(outDir, 'node_modules');
mkdirSync(nodeModules, { recursive: true });
for (const name of ['react', 'react-dom', 'scheduler']) {
  symlinkSync(path.join(repoRoot, 'node_modules', name), path.join(nodeModules, name), 'dir');
}

const require = createRequire(import.meta.url);
const load = (relative) => require(path.join(outDir, relative));

const admin = load('apps/web/src/lib/pairingAdmin.js');
const i18n = load('apps/web/src/lib/i18n.js');
const { PairingAdmin } = load('apps/web/src/components/PairingAdmin.js');

const { renderToStaticMarkup } = require('react-dom/server');
const { createElement: h } = require('react');

const { t, setLang, MESSAGES } = i18n;
setLang('zh');

/* --------------------------------------------------------------- fixtures */

const ID_A = '0123456789abcdef0123456789abcdef';
const ID_B = 'fedcba9876543210fedcba9876543210';

function makeRoster(over = {}) {
  return {
    enabled: true,
    connected: true,
    relayUrl: 'wss://relay.example/v1/agent',
    machineId: 'mac-1',
    pairedClients: 2,
    rows: [],
    deviceNames: false,
    ...over,
  };
}

function makeRow(over = {}) {
  return {
    pairingId: ID_A,
    label: 'iPhone',
    createdAt: '2026-12-13T06:09:54Z',
    expiresAt: null,
    revokedAt: null,
    userId: 'u_1',
    userName: 'Jerry',
    ...over,
  };
}

function render(props = {}) {
  return renderToStaticMarkup(
    h(PairingAdmin, {
      visible: true,
      roster: makeRoster(),
      loading: false,
      error: null,
      generated: null,
      busy: false,
      onRefresh() {},
      onGenerate() {},
      onRevoke() {},
      onRotate() {},
      ...props,
    }),
  );
}

/** The text between the `<code data-testid="settings-pairing-admin-code">` tags. */
function codeText(markup) {
  const match = /<code[^>]*data-testid="settings-pairing-admin-code"[^>]*>([^<]*)<\/code>/.exec(
    markup,
  );
  assert.ok(match, 'rendered pairing code not found');
  return match[1].trim();
}

/* ------------------------------------------------------------ A. the gate */

test('A. §49.5 gate: `relay.pairings` AND host/admin', () => {
  assert.equal(admin.canManagePairings(['relay.pairings'], 'host'), true);
  assert.equal(admin.canManagePairings(['relay.pairings'], 'admin'), true);
  assert.equal(admin.canManagePairings(['relay.pairings'], 'member'), false);
  // An old daemon: the bit is what says the routes + admin gate exist.
  assert.equal(admin.canManagePairings(['relay', 'relay.rotate_key'], 'host'), false);
  assert.equal(admin.canManagePairings(undefined, 'host'), false);
  // A role-less `/api/info` cannot be assumed to be the host.
  assert.equal(admin.canManagePairings(['relay.pairings'], undefined), false);

  assert.equal(admin.pairingAdminMode(false, makeRoster()), 'hidden');
  assert.equal(admin.pairingAdminMode(true, null), 'loading');
  assert.equal(admin.pairingAdminMode(true, makeRoster({ enabled: false })), 'disabled');
  assert.equal(admin.pairingAdminMode(true, makeRoster()), 'ready');
});

/* --------------------------------------------------------- B. no digest */

test('B. the pair response reaches state as {code, expiresAt} only', () => {
  const raw = {
    code: 'AB12C-DE34F',
    // §49.1 sends the digest next to the plaintext; it must not survive here.
    id: 'SUMMARY_DIGEST_abc123',
    code_id: 'code-id-alias',
    code_sha256: 'sha256-hex',
    created_at: '2026-12-13T06:09:54Z',
    expires_at: null,
    relay_url: 'wss://relay.example/v1/agent',
    machine_id: 'mac-1',
    single_use: false,
  };
  const parsed = admin.parseGeneratedCode(raw);
  assert.deepEqual(Object.keys(parsed).sort(), ['code', 'expiresAt']);
  assert.equal(parsed.code, 'AB12C-DE34F');
  assert.equal(parsed.expiresAt, null);
  // The serialized object cannot smuggle a digest under any of those names.
  const wire = JSON.stringify(parsed);
  for (const banned of ['SUMMARY_DIGEST', 'code_sha256', 'code_id', 'digest', '"id"']) {
    assert.equal(wire.includes(banned), false, `parsed code still mentions ${banned}`);
  }

  // Nor does it reach the rendered markup when passed as the generated state.
  const markup = render({ generated: parsed });
  for (const banned of ['SUMMARY_DIGEST', 'code_sha256', 'code_id', 'digest']) {
    assert.equal(markup.includes(banned), false, `markup still mentions ${banned}`);
  }

  // Rows are namespaced by uuid; a digest-shaped id is not a row.
  const roster = admin.parseRoster({
    enabled: true,
    connected: true,
    relay_url: 'wss://relay.example/v1/agent',
    machine_id: 'mac-1',
    paired_clients: 1,
    pairings: [
      { ...makeRow(), id: 'SUMMARY_DIGEST_abc123', pairing_id: ID_A },
      { ...makeRow({ pairingId: ID_B }), pairing_id: 'base64url(sha256(code))' },
    ],
    capability: { device_names: false },
  });
  assert.deepEqual(
    roster.rows.map((row) => row.pairingId),
    [ID_A],
    'only uuid-addressed rows may render',
  );
  assert.equal(JSON.stringify(roster).includes('SUMMARY_DIGEST'), false);
  assert.equal(roster.deviceNames, false);
  assert.equal(roster.pairedClients, 1);

  // A response with no code is not a code (never invent one).
  assert.equal(admin.parseGeneratedCode({}), null);
  assert.equal(admin.parseGeneratedCode(null), null);
});

test('B2. the request body carries {ttl?, single_use} and nothing else', () => {
  assert.deepEqual(admin.pairingRequestBody('10m', false), { ttl: 600, single_use: false });
  assert.deepEqual(admin.pairingRequestBody('1h', true), { ttl: 3600, single_use: true });
  const forever = admin.pairingRequestBody('forever', false);
  assert.deepEqual(forever, { single_use: false });
  assert.equal('ttl' in forever, false, '「长期」 omits ttl instead of inventing 0');
});

test('B3. T1331: host=true asks for a host-level code; default stays the member body', () => {
  assert.deepEqual(admin.pairingRequestBody('10m', true, true), {
    ttl: 600,
    single_use: true,
    host: true,
  });
  // 「长期」 still omits ttl — `host: true` is the only added field.
  const foreverHost = admin.pairingRequestBody('forever', false, true);
  assert.deepEqual(foreverHost, { single_use: false, host: true });
  assert.equal('ttl' in foreverHost, false, 'host request must not invent a ttl');
  // Explicit false and the default are byte-identical to the member body.
  for (const body of [
    admin.pairingRequestBody('10m', true, false),
    admin.pairingRequestBody('forever', false, false),
    admin.pairingRequestBody('1h', false),
  ]) {
    assert.equal('host' in body, false, 'member body must not carry a host key');
  }

  // Wiring: SettingsPage passes `actorRole === 'host'` — only the real local
  // host may mint a host-level code (a host-level guest is `actor_role: admin`
  // and the daemon refuses it with 403 guest_forbidden, T1303).
  const page = readFileSync(path.join(src, 'components/SettingsPage.tsx'), 'utf8');
  assert.match(page, /pairingRequestBody\(ttl, singleUse, actorRole === 'host'\)/);
  assert.match(
    page,
    /const actorRole = useStore\(\(state\) => state\.server\?\.actor_role\)/,
    'host is read from /api/info.actor_role',
  );
  assert.equal(page.includes('effective'), false, 'never derive host from effective.source');
});

/* ------------------------------------------------------------ C. length */

test('C. 10 Crockford chars render as XXXXX-XXXXX; legacy 6 digits stay verbatim', () => {
  assert.equal(admin.formatPairingCode('AB12CDE34F'), 'AB12C-DE34F');
  assert.equal(admin.canonicalPairingCode(admin.formatPairingCode('AB12CDE34F')).length, 10);
  // Display is a derived view: the canonical form is what a peer types/copies.
  assert.equal(admin.formatPairingCode('ab12c-de34f'), 'AB12C-DE34F');
  // I/L → 1, O → 0 (same fold as the relay and the App).
  assert.equal(admin.formatPairingCode('AB12CDE34O'), 'AB12C-DE340');
  // Never padded to ten; a legacy v1.2 relay code is 6 digits.
  assert.equal(admin.formatPairingCode('123456'), '123456');
  assert.equal(admin.formatPairingCode('ABCD'), 'ABCD');
  assert.equal(admin.isPairingCode('AB12CDE34F'), true);
  assert.equal(admin.isPairingCode('123456'), true);
  assert.equal(admin.isPairingCode('AB12'), false);
});

/* --------------------------------------------------- D. three degradations */

test('D1. missing capability ⇒ the whole block is absent', () => {
  const markup = render({ visible: false });
  assert.equal(markup, '');
  assert.equal(markup.includes('settings-pairing-admin'), false);
});

test('D2. relay disabled ⇒ status 「未启用」 + one explanation, no list/generate/rotate', () => {
  const markup = render({ roster: makeRoster({ enabled: false }) });
  assert.match(markup, /data-testid="settings-pairing-admin-disabled"/);
  assert.match(markup, /未启用/);
  assert.match(markup, /没有启用中继/);
  for (const absent of [
    'settings-pairing-admin-list',
    'settings-pairing-admin-generate',
    'settings-pairing-admin-rotate',
    'settings-pairing-admin-status',
    'settings-pairing-admin-mint',
  ]) {
    assert.equal(markup.includes(absent), false, `${absent} must not render while disabled`);
  }
});

test('D3. empty roster ⇒ 「没有待使用的码」', () => {
  const markup = render({ roster: makeRoster({ rows: [] }) });
  assert.match(markup, /data-testid="settings-pairing-admin-empty"/);
  assert.match(markup, /没有待使用的码/);
  assert.equal(markup.includes(`settings-pairing-admin-row-${ID_A}`), false);
});

/* --------------------------------------------------------- ready states */

test('ready roster: status row, expiry wording, revoke + rotate + honest note', () => {
  const markup = render({
    roster: makeRoster({
      rows: [
        makeRow(), // expiresAt: null ⇒ 本机未记录（T1014: 不是「长期有效」）
        makeRow({ pairingId: ID_B, label: '', expiresAt: '2026-12-13T08:00:00Z' }),
        makeRow({
          pairingId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          revokedAt: '2026-12-13T07:00:00Z',
        }),
      ],
    }),
  });
  // a) status row
  assert.match(markup, /data-testid="settings-pairing-admin-status"/);
  assert.match(markup, /已连接/);
  assert.match(markup, /wss:\/\/relay\.example\/v1\/agent/);
  assert.match(markup, /mac-1/);
  assert.match(markup, /data-testid="settings-pairing-admin-clients"[^>]*>2</);
  // b) list (T1014): a null local expiry is NOT 「长期有效」— the relay decides
  //    (default 300 s, ceiling 3600 s); a recorded stamp says it is local only.
  assert.match(markup, /本机未记录到期 · 实际由中继决定/);
  assert.match(markup, /到期（本机记录，实际由中继决定）/);
  assert.equal(markup.includes('长期有效'), false, 'T1014: no false “never expires” promise');
  assert.match(markup, /到期/);
  assert.match(markup, /已撤销/);
  assert.match(markup, new RegExp(`data-testid="settings-pairing-admin-revoke-${ID_A}"`));
  // d) rotate is a two-step DangerAction (first paint only arms nothing)
  assert.match(markup, /data-testid="settings-pairing-admin-rotate"/);
  assert.match(markup, /data-testid="settings-pairing-admin-rotate-action"/);
  assert.equal(markup.includes('data-testid="settings-pairing-admin-rotate-confirm"'), false);
  // e) honest note: no device names because the daemon cannot know them
  assert.match(markup, /data-testid="settings-pairing-admin-note"/);
  assert.match(markup, /不知道每个配对码是哪台设备用的/);
  // No invented device names / model names anywhere in the rows.
  for (const invented of ['device_name', '设备名：', 'iPhone 15', 'Pixel']) {
    assert.equal(markup.includes(invented), false, `invented device info: ${invented}`);
  }
});

test('E. revocation copy (T875): open channels kept, reconnect refused', () => {
  // The armed confirm is a local state; render the row component's copy directly
  // from the catalog and assert the two halves are both present, and that the
  // "drops every device" sentence belongs only to rotate.
  const revoke = t('settings.pairing.revokeMessage');
  assert.match(revoke, /不能再用于新连接/);
  assert.match(revoke, /已经连上的设备不会被断开/);
  assert.match(revoke, /断线后重连会被拒绝/);
  assert.match(revoke, /需要重新配对/);
  assert.equal(
    /所有已连接设备都会断开/.test(revoke),
    false,
    'revoke must not claim to drop devices',
  );

  const rotate = t('settings.pairing.rotateHint');
  assert.match(rotate, /所有已连接设备都会断开/);
  assert.match(rotate, /需要重新配对/);
});

/* ------------------------------------------------------ generated output */

test('generated: big 10-char code + copy + the "type it over there" hint', () => {
  const markup = render({
    generated: { code: 'AB12CDE34F', expiresAt: null },
  });
  const rendered = codeText(markup);
  assert.equal(rendered, 'AB12C-DE34F');
  // The actual length assertion the card asks for (not eyeballing):
  assert.equal(admin.canonicalPairingCode(rendered).length, 10);
  assert.equal(rendered.replace('-', '').length, 10);
  assert.match(markup, /data-testid="settings-pairing-admin-copy"/);
  assert.match(markup, /在另一台设备的 Nini 里输入这个码/);
  assert.match(markup, /本机未记录到期 · 实际由中继决定/);
  assert.equal(markup.includes('长期有效'), false, 'T1014: generated null is not “长期有效”');
  // Copy button copies the display form a person would paste.
  assert.equal(rendered, admin.formatPairingCode('AB12CDE34F'));

  // An expiry, when the daemon reports one, is rendered — and never invented.
  const expiring = render({
    generated: { code: 'AB12CDE34F', expiresAt: '2026-12-13T08:00:00Z' },
  });
  assert.match(expiring, /到期/);
  assert.equal(expiring.includes('长期有效'), false);
});

/* --------------------------------------------------------------- F. wiring */

test('T910: pairing page reads one consistent response and polls a disconnected relay only 3 times', () => {
  // 计数与列表来自同一个 `GET /api/relay/pairings`；不再单独请求 /api/relay/status
  // （T801 起顶层已同时给 enabled / connected / paired_clients / pairings[]）。
  const page = readFileSync(path.join(src, 'components/SettingsPage.tsx'), 'utf8');
  assert.equal(page.includes('/api/relay/status'), false, 'no second status request');
  assert.equal(
    (page.match(/request\('GET', '\/api\/relay\/pairings'\)/g) ?? []).length,
    1,
    'exactly one pairings read',
  );
  assert.match(page, /parseRoster\(await request\('GET', '\/api\/relay\/pairings'\)\)/);
  // 有限重试：只在中继 connected=false 时，每次 5s，最多 3 次。
  assert.equal(admin.PAIRING_RETRY_DELAY_MS, 5000);
  const disconnected = {
    enabled: true,
    connected: false,
    relayUrl: null,
    machineId: null,
    pairedClients: 0,
    rows: [],
    deviceNames: false,
  };
  assert.equal(admin.pairingPollDelay(disconnected, 0), 5000);
  assert.equal(admin.pairingPollDelay(disconnected, 1), 5000);
  assert.equal(admin.pairingPollDelay(disconnected, 2), 5000);
  assert.equal(admin.pairingPollDelay(disconnected, 3), null, 'stops after 3 retries');
  assert.equal(admin.pairingPollDelay({ ...disconnected, connected: true }, 0), null);
  assert.equal(admin.pairingPollDelay({ ...disconnected, enabled: false }, 0), null);
  assert.equal(admin.pairingPollDelay(null, 0), null);
  assert.match(page, /pairingPollDelay\(pairingRoster, pairingPollRetries\)/);
  assert.match(page, /PAIRING_RETRY_DELAY_MS/);
});

test('F. copy exists in both languages for every pairing key', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('settings.pairing.'));
  assert.ok(keys.length >= 40, `expected the pairing copy catalog, found ${keys.length}`);
  for (const key of keys) {
    const entry = MESSAGES[key];
    assert.equal(typeof entry?.zh, 'string', `${key} needs zh`);
    assert.equal(typeof entry?.en, 'string', `${key} needs en`);
  }
  assert.equal(MESSAGES['settings.pairing.forever'].zh, '本机未记录到期 · 实际由中继决定');
  assert.equal(
    MESSAGES['settings.pairing.expiresRelay'].zh,
    '{when} 到期（本机记录，实际由中继决定）',
  );
  assert.equal(MESSAGES['settings.pairing.empty'].zh, '没有待使用的码');
  // T1014: no pairing copy may promise 长期 / No expiry / Long-lived.
  for (const [key, entry] of Object.entries(MESSAGES)) {
    if (!key.startsWith('settings.pairing.')) continue;
    assert.equal(
      /长期|永不过期|No expiry|Long-lived/.test(`${entry.zh} ${entry.en}`),
      false,
      `${key} must not promise “forever”`,
    );
  }
  // The hint names the relay's real default and ceiling, and says the list is
  // only this machine's record.
  assert.match(MESSAGES['settings.pairing.ttlHint'].zh, /默认.*5 分钟/);
  assert.match(MESSAGES['settings.pairing.ttlHint'].zh, /1 小时/);
  assert.match(MESSAGES['settings.pairing.ttlHint'].zh, /以中继为准/);
  assert.match(MESSAGES['settings.pairing.ttl.forever'].zh, /由中继决定/);
  assert.equal(MESSAGES['settings.pairing.ttl.forever'].zh.includes('长期'), false);
});

test('F2. SettingsPage: block in 服务, old exit renamed 「远程机器」, one marker', () => {
  const page = readFileSync(path.join(src, 'components/SettingsPage.tsx'), 'utf8');
  const serviceStart = page.indexOf("section === 'service'");
  assert.ok(serviceStart > 0, 'service section missing');
  const adminAt = page.indexOf('<PairingAdmin');
  assert.ok(adminAt > serviceStart, 'PairingAdmin must live in 服务');
  assert.match(page, /onGenerate=\{\(ttlChoice, singleUse\) => void mintPairing/);
  assert.match(page, /request\('GET', '\/api\/relay\/pairings'\)/);
  assert.match(page, /request\('POST', '\/api\/relay\/pair'/);
  assert.match(page, /request\('POST', '\/api\/relay\/rotate-key'\)/);
  assert.match(page, /request\('DELETE', `\/api\/relay\/pairings\/\$\{row\.pairingId\}`\)/);
  // The old address-book exit stays, relabelled — and remains the single
  // `settings-pairing-row` marker the parity guard/T762 e2e look for.
  assert.match(page, /t\('settings\.service\.remoteMachines'\)/);
  assert.equal((page.match(/data-testid="settings-pairing-row"/g) ?? []).length, 1);
  // Nothing here routes the *new* roster through the address-book flow.
  assert.equal(page.includes('settings-quick-pairing'), false);
});

/* ------------------------------------------- T1226 named service failures */

test('T1226: store_busy is not relay_offline; name/code conflicts name the object', () => {
  const { pairingFailureKind, PAIRING_FAILURE_COPY } = admin;
  assert.equal(pairingFailureKind({ status: 503, code: 'store_busy' }), 'store_busy');
  assert.equal(pairingFailureKind({ status: 503, code: 'relay_offline' }), 'relay_offline');
  assert.equal(pairingFailureKind({ status: 503 }), 'relay_offline');
  assert.equal(pairingFailureKind({ status: 409, code: 'name_taken' }), 'name_taken');
  assert.equal(pairingFailureKind({ status: 409, code: 'code_taken' }), 'code_taken');
  assert.equal(pairingFailureKind({ status: 409, code: 'conflict' }), 'conflict');
  assert.equal(
    pairingFailureKind({ status: 403, code: 'host_only_approval' }),
    'host_only_approval',
  );
  assert.equal(pairingFailureKind({ status: 403, code: 'http_403' }), 'admin_required');

  for (const [kind, expect] of [
    ['store_busy', /存储正忙/],
    ['name_taken', /名字已被占用/],
    ['code_taken', /配对码已被占用/],
    ['host_only_approval', /只有主机能批准这个操作/],
  ]) {
    const key = PAIRING_FAILURE_COPY[kind];
    assert.ok(MESSAGES[key], `missing copy ${key}`);
    assert.match(t(key), expect);
  }
  setLang('en');
  assert.equal(t(PAIRING_FAILURE_COPY.host_only_approval), 'Only the host can approve this action');
  setLang('zh');
});

/* ------------------------------------------- T1015 rename + revoke-all */

test('T1015: rename + revoke-all exist in the Web roster and keep T875 semantics', () => {
  const roster = makeRoster({
    rows: [makeRow(), makeRow({ pairingId: ID_B, label: '' })],
  });
  const markup = render({ roster });
  // Each live row can be renamed (the App's row action) and there is one
  // revoke-all, armed by the first press like every danger action.
  assert.match(markup, new RegExp(`data-testid="settings-pairing-admin-rename-${ID_A}"`));
  assert.match(markup, new RegExp(`data-testid="settings-pairing-admin-rename-${ID_B}"`));
  assert.match(markup, /data-testid="settings-pairing-admin-revoke-all"/);
  assert.match(markup, /data-testid="settings-pairing-admin-revoke-all-action"/);
  assert.equal(
    markup.includes('data-testid="settings-pairing-admin-revoke-all-go"'),
    false,
    'revoke-all is two-step: first paint only arms nothing',
  );
  // A revoked row has nothing left to rename/revoke.
  const revoked = render({
    roster: makeRoster({ rows: [makeRow({ revokedAt: '2026-12-13T07:00:00Z' })] }),
  });
  assert.equal(revoked.includes(`settings-pairing-admin-rename-${ID_A}`), false);
  assert.equal(revoked.includes(`settings-pairing-admin-revoke-${ID_A}`), false);

  // The revoke-all response is `{revoked: n, ...}`; parse only the count.
  assert.equal(admin.parseRevokedCount({ revoked: 3, pairings: [] }), 3);
  assert.equal(admin.parseRevokedCount({}), 0);
  assert.equal(admin.parseRevokedCount(null), 0);

  // Copy keeps T875: open channels are not dropped; reconnect must pair again;
  // only rotate-key drops devices right now.
  const revokeAll = t('settings.pairing.revokeAllMessage');
  assert.match(revokeAll, /不会立刻断开/);
  assert.match(revokeAll, /重连/);
  assert.match(revokeAll, /需要重新配对/);
  assert.match(revokeAll, /轮换密钥/);
  assert.equal(/长期|永不过期/.test(revokeAll), false);
  assert.match(t('settings.pairing.renamed'), /已改名/);

  // Wiring: PATCH by pairing_id + POST revoke-all + count parsed; props passed.
  const page = readFileSync(path.join(src, 'components/SettingsPage.tsx'), 'utf8');
  assert.match(
    page,
    /request\('PATCH', `\/api\/relay\/pairings\/\$\{row\.pairingId\}`, \{ label \}\)/,
  );
  assert.match(page, /request\('POST', '\/api\/relay\/pairings\/revoke-all'\)/);
  assert.match(page, /parseRevokedCount/);
  assert.match(page, /onRevokeAll=\{/);
  assert.match(page, /onRename=\{/);
});
