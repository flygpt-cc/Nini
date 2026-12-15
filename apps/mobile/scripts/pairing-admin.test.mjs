#!/usr/bin/env node
/**
 * T801 — host-side pairing console (contract §49), no device, no renderer.
 *
 *   node apps/mobile/scripts/pairing-admin.test.mjs
 *
 * What must hold, each one a promise the contract makes:
 *
 *   1. **Entry visibility (§49.5)** — `relay.pairings` in `/api/info.capabilities`
 *      *and* `actor_role ∈ {host, admin}`. A `member` gets no tab key at all.
 *   2. **One addressing key** — a roster row is `pairing_id` (uuid). The pair
 *      response's digest field is never read, never a row key, never state.
 *   3. **A code is a full-access credential**, not read-only — the copy says so.
 *   4. **撤销 ≠ 踢人 / 轮换密钥 = 踢所有人** (§49.3.2/§49.3.3) — the confirm copy
 *      must not blur them.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-pairing-admin-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/pairings/admin.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const admin = await import(pathToFileURL(path.join(outDir, 'pairings', 'admin.js')).href);
const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const {
  PAIRING_FAILURE_COPY,
  PAIRING_RETRY_DELAY_MS,
  PAIRING_RETRY_LIMIT,
  PAIRING_TAB_KEY,
  RELAY_PAIRINGS_CAPABILITY,
  canManagePairings,
  isSuperAdminRole,
  liveCodeCount,
  normalizeActorRole,
  pairingFailure,
  pairingPollDelay,
  parsePairCode,
  parseRevokedCount,
  parseRoster,
  parseRotateResult,
  refreshActorRoleOnForbidden,
  visibleSettingsTabs,
} = admin;

const settings = readFileSync(path.join(appRoot, 'src/screens/SettingsScreen.tsx'), 'utf8');
const adminSource = readFileSync(path.join(appRoot, 'src/pairings/admin.ts'), 'utf8');
const storeSource = readFileSync(path.join(appRoot, 'src/store/StoreProvider.tsx'), 'utf8');

const CAPS = ['sessions', RELAY_PAIRINGS_CAPABILITY];
const PAIRING_ID = '0123456789abcdef0123456789abcdef';
const DIGEST = 'Rk9PLUJBUi1CQVotRElHRVNULVZBTFVF'; // what the pair response carries

// ------------------------------------------------- 1. §49.5 entry visibility
test('T801: host and admin see the pairing tab; member and unknown roles do not', () => {
  assert.equal(RELAY_PAIRINGS_CAPABILITY, 'relay.pairings');
  assert.equal(PAIRING_TAB_KEY, 'pairing');

  assert.equal(canManagePairings(CAPS, 'host'), true);
  assert.equal(canManagePairings(CAPS, 'admin'), true);
  assert.equal(canManagePairings(CAPS, 'member'), false);
  assert.equal(canManagePairings(CAPS, null), false);
  assert.equal(canManagePairings(CAPS, undefined), false);
  assert.equal(canManagePairings(CAPS, 'owner'), false);
  assert.equal(normalizeActorRole('admin'), 'admin');
  assert.equal(normalizeActorRole('root'), null);
});

test('T801: an old daemon without the capability bit hides the entry (even for host)', () => {
  // §49.5: `relay` / `relay.rotate_key` predate the gate and must NOT imply it.
  assert.equal(canManagePairings(['relay', 'relay.rotate_key'], 'host'), false);
  assert.equal(canManagePairings([], 'host'), false);
  assert.equal(canManagePairings(null, 'host'), false);
  assert.equal(canManagePairings(undefined, 'admin'), false);
});

test('T801: a member gets no tab key — the strip filters it out, not disables it', () => {
  const tabs = [
    { key: 'appearance' },
    { key: 'import' },
    { key: 'identity' },
    { key: PAIRING_TAB_KEY },
    { key: 'service' },
  ];
  assert.deepEqual(
    visibleSettingsTabs(tabs, { canManagePairings: false, superAdmin: true }).map((tab) => tab.key),
    ['appearance', 'import', 'identity', 'service'],
  );
  assert.deepEqual(
    visibleSettingsTabs(tabs, { canManagePairings: true, superAdmin: true }).map((tab) => tab.key),
    ['appearance', 'import', 'identity', 'pairing', 'service'],
  );
  // T1301: non-super admin loses import + identity too (all three gated entries).
  assert.deepEqual(
    visibleSettingsTabs(tabs, { canManagePairings: false, superAdmin: false }).map((tab) => tab.key),
    ['appearance', 'service'],
  );
  assert.deepEqual(
    visibleSettingsTabs(tabs, { canManagePairings: true, superAdmin: false }).map((tab) => tab.key),
    ['appearance', 'pairing', 'service'],
  );
  // Order is preserved and the input is not mutated for the allowed case.
  const allowed = tabs;
  assert.equal(
    visibleSettingsTabs(allowed, { canManagePairings: true, superAdmin: true }),
    allowed,
  );
  assert.equal(tabs.length, 5);
});

test('T1301: super-admin role helper is host/admin only; missing role fails closed', () => {
  assert.equal(isSuperAdminRole('host'), true);
  assert.equal(isSuperAdminRole('admin'), true);
  assert.equal(isSuperAdminRole('member'), false);
  assert.equal(isSuperAdminRole(null), false);
  assert.equal(isSuperAdminRole(undefined), false);
  assert.equal(isSuperAdminRole('owner'), false);
});

test('T801: the settings screen gates the real TABS list on capability + actor_role', () => {
  // The tab exists in the literal list…
  assert.match(settings, /\{ key: 'pairing', labelKey: 'settings\.tab\.pairing' \}/);
  // …the strip maps the filtered list (not `TABS`), so a filtered key has no node…
  assert.match(
    settings,
    /const tabs = visibleSettingsTabs\(TABS, \{\s*canManagePairings: pairingAllowed,\s*superAdmin: superAdminAllowed,\s*\}\)/,
  );
  assert.match(settings, /\{tabs\.map\(\(item\) => \{/);
  assert.doesNotMatch(settings, /\{TABS\.map\(/);
  // …and the input is the store's own role from `/api/info.actor_role`.
  assert.match(settings, /const pairingAllowed = canManagePairings\(capabilities, actorRole\)/);
  assert.match(settings, /\{[^}]*actorRole[^}]*\} = useStore\(\)/);
  // A demotion after the page opened falls back instead of painting a 403 tab.
  assert.match(settings, /if \(!pairingAllowed && tab === 'pairing'\) setTab\('appearance'\)/);
  assert.match(settings, /const superAdminAllowed = isSuperAdminRole\(actorRole\)/);
  assert.match(
    settings,
    /if \(!superAdminAllowed && \(tab === 'import' \|\| tab === 'identity'\)\) \{?\s*setTab\('appearance'\)/,
  );
});

// ------------------------------------------------------- 2. roster addressing
test('T801: roster rows are keyed by pairing_id and keep the honest fields', () => {
  const roster = parseRoster({
    enabled: true,
    connected: true,
    relay_url: 'wss://relay.example',
    machine_id: 'machine-1',
    paired_clients: 2,
    capability: { device_names: false },
    pairings: [
      {
        pairing_id: PAIRING_ID,
        label: 'iPhone',
        created_at: '2026-12-13T10:00:00Z',
        expires_at: null,
        revoked_at: null,
        user_id: 'user-1',
        user_name: '访客',
      },
      {
        pairing_id: 'abcdefabcdefabcdefabcdefabcdefab',
        label: '',
        created_at: null,
        expires_at: '2026-12-13T11:00:00Z',
        revoked_at: '2026-12-13T10:30:00Z',
        user_id: null,
        user_name: null,
      },
    ],
  });
  assert.equal(roster.rows.length, 2);
  assert.equal(roster.rows[0].pairingId, PAIRING_ID);
  assert.equal(roster.rows[0].label, 'iPhone');
  assert.equal(roster.rows[0].expiresAt, null, 'no expiry is null, rendered as 永不过期');
  assert.equal(roster.rows[1].revokedAt, '2026-12-13T10:30:00Z');
  assert.equal(roster.rows[1].userName, null);
  assert.equal(roster.enabled, true);
  assert.equal(roster.connected, true);
  assert.equal(roster.pairedClients, 2);
  // §49.3.4 — no device names exist; the client must not look for one.
  assert.equal(roster.deviceNames, false);
  assert.equal(Object.hasOwn(roster.rows[0], 'id'), false);
});

test('T801: a row named only by a digest is dropped, not rendered with a dead button', () => {
  const roster = parseRoster({
    pairings: [
      // No `pairing_id` — anything else (a digest, a label) cannot address it.
      { pairing_id: DIGEST, label: 'ghost', revoked_at: null },
      { id: DIGEST, label: 'digest-keyed', revoked_at: null },
      { pairing_id: 42, label: 'number', revoked_at: null },
      { pairing_id: PAIRING_ID, label: 'real', revoked_at: null },
    ],
  });
  assert.deepEqual(
    roster.rows.map((row) => row.label),
    ['real'],
  );
  assert.equal(roster.rows[0].pairingId, PAIRING_ID);
});

test('T910: live-code count comes from the one roster response', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const roster = parseRoster({
    enabled: true,
    connected: false,
    relay_url: 'wss://relay.example',
    machine_id: 'machine-1',
    paired_clients: 0,
    pairings: [
      { pairing_id: 'a'.repeat(32), label: 'forever', revoked_at: null, expires_at: null },
      {
        pairing_id: 'b'.repeat(32),
        label: 'later',
        revoked_at: null,
        expires_at: '2026-12-15T12:30:00Z',
      },
      {
        pairing_id: 'c'.repeat(32),
        label: 'expired',
        revoked_at: null,
        expires_at: '2026-12-15T11:59:59Z',
      },
      {
        pairing_id: 'd'.repeat(32),
        label: 'revoked',
        revoked_at: '2026-12-15T11:00:00Z',
        expires_at: null,
      },
    ],
  });
  assert.equal(roster.enabled, true);
  assert.equal(roster.connected, false);
  assert.equal(liveCodeCount(roster, now), 2, 'live = unrevoked and unexpired');
  assert.equal(liveCodeCount(null, now), 0);
  assert.equal(liveCodeCount(parseRoster({}), now), 0, 'missing fields never throw');
});

test('T801: revoke-all reads the count it killed', () => {
  assert.equal(parseRevokedCount({ revoked: 4, pairings: [] }), 4);
  assert.equal(parseRevokedCount({ revoked: 0, pairings: [] }), 0);
  assert.equal(parseRevokedCount(null), 0);
});

// ---------------------------------------------- 3. the pair response's digest
test('T801: the pair response yields the code once — its digest is never read', () => {
  const parsed = parsePairCode({
    code: 'AB12C-DE34F',
    // §49.1: the response also carries base64url(sha256(code)); ignore it.
    id: DIGEST,
    created_at: '2026-12-13T10:00:00Z',
    expires_at: '2026-12-13T10:30:00Z',
    relay_url: 'wss://relay.example',
    machine_id: 'machine-1',
    single_use: false,
  });
  assert.ok(parsed);
  assert.deepEqual(Object.keys(parsed).sort(), [
    'code',
    'createdAt',
    'expiresAt',
    'machineId',
    'relayUrl',
    'singleUse',
  ]);
  assert.equal(Object.hasOwn(parsed, 'id'), false);
  assert.equal(JSON.stringify(parsed).includes(DIGEST), false);
  assert.equal(parsed.code, 'AB12C-DE34F');
});

test('T801: a pair response without a code is a failure, not an empty card', () => {
  assert.equal(parsePairCode({ id: DIGEST }), null);
  assert.equal(parsePairCode({ code: '   ' }), null);
  assert.equal(parsePairCode(null), null);
});

test('T801: rotate-key exposes rotated_at and never the new machine key', () => {
  const result = parseRotateResult({
    machine_key: 'mk-super-secret-new-key',
    rotated_at: '2026-12-13T10:00:00Z',
  });
  assert.deepEqual(result, { rotatedAt: '2026-12-13T10:00:00Z' });
  assert.equal(JSON.stringify(result).includes('mk-super-secret-new-key'), false);
});

// ------------------------------------------------------------- 4. failure copy
test('T801: 403 / 502 / 503 / 409 / network map to distinct copy kinds', () => {
  assert.equal(pairingFailure({ status: 403, code: 'admin_required' }), 'admin_required');
  assert.equal(pairingFailure({ status: 403, code: 'http_403' }), 'admin_required');
  assert.equal(pairingFailure({ status: 503, code: 'relay_offline' }), 'relay_offline');
  assert.equal(pairingFailure({ status: 502, code: 'relay_error' }), 'relay_error');
  assert.equal(pairingFailure({ status: 409, code: 'conflict' }), 'conflict');
  assert.equal(pairingFailure({ status: 0, code: 'network_error' }), 'network');
  assert.equal(pairingFailure({ code: 'rpc_offline' }), 'network');
  assert.equal(pairingFailure({ code: 'rpc_timeout' }), 'network');
  assert.equal(pairingFailure(new Error('boom')), 'unknown');
  assert.equal(pairingFailure(null), 'unknown');

  for (const kind of Object.keys(PAIRING_FAILURE_COPY)) {
    const key = PAIRING_FAILURE_COPY[kind];
    assert.ok(MESSAGES[key], `missing copy ${key}`);
    assert.ok(MESSAGES[key].zh, `${key} missing zh`);
    assert.ok(MESSAGES[key].en, `${key} missing en`);
    assert.doesNotMatch(MESSAGES[key].en, /[\u4e00-\u9fff]/, `${key} has Chinese in en`);
  }
  // Every string this tab prints is shipped in both languages, and English
  // never leaks Chinese (the failure copy above is a subset).
  const pairingKeys = Object.keys(MESSAGES).filter(
    (key) => key.startsWith('settings.pairing.') || key === 'settings.tab.pairing',
  );
  assert.ok(pairingKeys.length >= 40, `expected the full tab copy, saw ${pairingKeys.length}`);
  for (const key of pairingKeys) {
    assert.ok(MESSAGES[key].zh.trim(), `${key} missing zh`);
    assert.ok(MESSAGES[key].en.trim(), `${key} missing en`);
    assert.doesNotMatch(MESSAGES[key].en, /[\u4e00-\u9fff]/, `${key} has Chinese in en`);
  }
});

test('T801: the copy says a code is full access, and keeps 撤销 ≠ 断开 apart', () => {
  setLang('zh');
  assert.match(t('settings.pairing.warning'), /不是只读/);
  assert.match(t('settings.pairing.warning'), /完整访问权限/);
  // §49.3 (T875) layer 1 + layer 2: an open channel keeps running, but a
  // reconnect after a drop is refused — the copy must say both, never
  // "already-connected devices are unaffected" (that dies silently later).
  assert.match(t('settings.pairing.revokeMessage'), /不会立刻断开/);
  assert.match(t('settings.pairing.revokeMessage'), /重连/);
  assert.match(t('settings.pairing.revokeMessage'), /重新配对/);
  assert.match(t('settings.pairing.revokeAllMessage'), /重新配对/);
  assert.match(t('settings.pairing.revokeAllMessage'), /轮换密钥/);
  assert.doesNotMatch(t('settings.pairing.revokeMessage'), /不会被断开/);
  // §49.3 layer 3 / §19 — rotation drops every channel and token now.
  assert.match(t('settings.pairing.rotateMessage'), /重新配对/);
  assert.match(t('settings.pairing.rotateMessage'), /令牌/);
  setLang('en');
  assert.match(t('settings.pairing.warning'), /not read-only/);
  assert.match(t('settings.pairing.revokeMessage'), /reconnect/);
  assert.match(t('settings.pairing.revokeMessage'), /pair again/);
  assert.match(t('settings.pairing.rotateMessage'), /pair again/);
  setLang(null);

  // Both failure surfaces (the roster error line and a failed action notice)
  // go through the same mapping, so a 403 reads the same in both places.
  assert.match(settings, /t\(PAIRING_FAILURE_COPY\[kind\]\)/);
  assert.match(settings, /setPairingError\(pairingText\(error\)\)/);
  assert.match(settings, /setNotice\(\{ ok: false, text: pairingText\(error\) \}\)/);
});

// --------------------------------------------------- 5. screen wiring (source)
test('T801: revoke / rename / revoke-all all address the row by pairing_id', () => {
  assert.match(settings, /request\('DELETE', `\/api\/relay\/pairings\/\$\{row\.pairingId\}`\)/);
  assert.match(settings, /request\('PATCH', `\/api\/relay\/pairings\/\$\{row\.pairingId\}`, \{ label \}\)/);
  assert.match(settings, /key=\{row\.pairingId\}/);
  assert.match(settings, /setRenaming\(\{ pairingId: row\.pairingId, draft: row\.label \}\)/);
  assert.match(settings, /parseRevokedCount\(raw\)/);
  assert.match(settings, /request\('POST', '\/api\/relay\/rotate-key'\)/);
});

test('T801: the three destructive actions all ask twice through confirmDanger', () => {
  for (const key of [
    'settings.pairing.revokeTitle',
    'settings.pairing.revokeAllTitle',
    'settings.pairing.rotateTitle',
  ]) {
    assert.ok(settings.includes(key), `missing ${key}`);
    assert.ok(MESSAGES[key], `missing copy ${key}`);
  }
  // One confirm path: revoke single, revoke-all, rotate all go through it.
  assert.ok((settings.match(/confirmDanger\(/g) ?? []).length >= 8);
  assert.match(settings, /const revokeCode = \(row: PairingCodeRow\) =>\s*confirmDanger\(/);
  assert.match(settings, /const confirmRevokeAll = \(\) =>\s*confirmDanger\(/);
  assert.match(settings, /const confirmRotate = \(\) =>\s*confirmDanger\(/);
  assert.match(settings, /testID="settings-pairing-danger"/);
  assert.match(settings, /testID="settings-pairing-revoke-all"/);
  assert.match(settings, /testID="settings-pairing-rotate"/);
});

test('T801: the pairing section never persists the code or a digest field', () => {
  // The module itself does not even name the digest field.
  assert.equal(/\bid\b/.test(adminSource), false, 'admin.ts must not mention a bare id field');
  // No storage at all in the new module — the code lives in screen state only.
  assert.doesNotMatch(adminSource, /AsyncStorage|localStorage|SecureStore|writeFile/);

  const start = settings.indexOf("{tab === 'pairing' ?");
  const end = settings.indexOf("{tab === 'service' ?", start);
  assert.ok(start > 0 && end > start, 'pairing tab section is missing');
  const section = settings.slice(start, end);
  // No bare `id` token anywhere in the pairing UI (rows, keys, state).
  assert.equal(/\bid\b/.test(section), false, 'pairing UI must not mention a bare id field');
  // The generated code is page state, not a stored record, and leaving the tab
  // drops it (a credential is not kept behind another section). T826 moved the
  // drop into a block so the QR card's one-time code is dropped by the same
  // effect; the assertion pins the *rule* (both setters called when the tab is
  // left), not the one-line spelling it happened to have.
  assert.match(settings, /const \[generatedCode, setGeneratedCode\] = useState<PairingCode \| null>\(null\)/);
  const dropEffect = settings.slice(
    settings.indexOf("useEffect(() => {\n    if (tab !== 'pairing')"),
    settings.indexOf('}, [tab]);', settings.indexOf("useEffect(() => {\n    if (tab !== 'pairing')")),
  );
  assert.match(dropEffect, /if \(tab !== 'pairing'\) \{/);
  assert.match(dropEffect, /setGeneratedCode\(null\)/);
  assert.match(dropEffect, /setPairQr\(null\)/, 'the QR card code is dropped too (T826)');
  // Minting is gated on a live relay (`request_pair` refuses otherwise).
  assert.match(settings, /disabled=\{busy \|\| !canCreateCode\}/);
  assert.doesNotMatch(section, /AsyncStorage|localStorage|SecureStore|savePairing/);
});

test('T801: empty / loading / error states each have their own node', () => {
  assert.match(settings, /testID="settings-pairing-loading"/);
  assert.match(settings, /testID="settings-pairing-error"/);
  assert.match(settings, /testID="settings-pairing-empty"/);
  assert.match(settings, /testID="settings-pairing-status"/);
  assert.match(settings, /testID="settings-pairing-count"/);
  assert.match(settings, /testID="settings-pairing-relay"/);
  assert.match(settings, /t\('settings\.pairing\.emptyHint'\)/);
  assert.match(settings, /t\('settings\.pairing\.neverExpires'\)/);
  assert.match(settings, /formatStamp\(row\.expiresAt\)/);
});


/* ------------------------------------------- T1226 named service failures */

test('T1226: store_busy is not relay_offline; name/code conflicts name the object', () => {
  assert.equal(pairingFailure({ status: 503, code: 'store_busy' }), 'store_busy');
  assert.equal(pairingFailure({ status: 503, code: 'relay_offline' }), 'relay_offline');
  assert.equal(pairingFailure({ status: 503 }), 'relay_offline');
  assert.equal(pairingFailure({ status: 409, code: 'name_taken' }), 'name_taken');
  assert.equal(pairingFailure({ status: 409, code: 'code_taken' }), 'code_taken');
  assert.equal(pairingFailure({ status: 409, code: 'conflict' }), 'conflict');
  assert.equal(pairingFailure({ status: 403, code: 'host_only_approval' }), 'host_only_approval');
  assert.equal(pairingFailure({ status: 403, code: 'http_403' }), 'admin_required');

  setLang('zh');
  assert.match(t(PAIRING_FAILURE_COPY.store_busy), /存储正忙/);
  assert.match(t(PAIRING_FAILURE_COPY.name_taken), /名字已被占用/);
  assert.match(t(PAIRING_FAILURE_COPY.code_taken), /配对码已被占用/);
  assert.match(t(PAIRING_FAILURE_COPY.host_only_approval), /只有主机能批准这个操作/);
  setLang('en');
  assert.equal(t(PAIRING_FAILURE_COPY.host_only_approval), 'Only the host can approve this action');
  setLang('zh');
});


/* ---------------------------------------------------------------- T909 */

test('T909: a 403 admin_required re-reads /api/info and the pairing tab disappears', async () => {
  const tabs = [{ key: 'appearance' }, { key: 'pairing' }, { key: 'service' }];
  let role = 'admin';
  let infoReads = 0;
  const visible = () =>
    visibleSettingsTabs(tabs, {
      canManagePairings: canManagePairings(CAPS, role),
      superAdmin: isSuperAdminRole(role),
    });
  assert.equal(
    visible().some((tab) => tab.key === 'pairing'),
    true,
    'admin starts with the pairing tab',
  );

  // The mock `/api/info` read the store's refresh callback performs.
  const reloadInfo = async () => {
    infoReads += 1;
    role = 'member';
  };
  const triggered = refreshActorRoleOnForbidden({ status: 403, code: 'admin_required' }, () => {
    void reloadInfo();
  });
  assert.equal(triggered, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(infoReads, 1, 'the role was re-read exactly once');
  assert.equal(role, 'member');
  assert.equal(
    visible().some((tab) => tab.key === 'pairing'),
    false,
    'the pairing tab is gone after the refresh',
  );

  // Any other failure must not hit /api/info at all.
  let otherReads = 0;
  const notForbidden = refreshActorRoleOnForbidden({ status: 503, code: 'relay_offline' }, () => {
    otherReads += 1;
  });
  assert.equal(notForbidden, false);
  assert.equal(otherReads, 0);
});

test('T909: SettingsScreen wires the 403 refresh and the store re-reads /api/info', () => {
  assert.match(settings, /refreshActorRoleOnForbidden\(error/);
  assert.match(settings, /refreshActorRoleOnForbidden\(error, \(\) => void refreshActorRole\(\)\)/);
  assert.match(settings, /refreshActorRole[^}]*\}\s*=\s*useStore\(\)/);

  assert.match(storeSource, /refreshActorRole\s*[:=]/);
  const start = storeSource.indexOf('const refreshActorRole = useCallback');
  assert.ok(start >= 0, 'the store must define refreshActorRole');
  const end = storeSource.indexOf('}, []);', start);
  assert.ok(end > start, 'refreshActorRole must be a useCallback');
  const refreshFn = storeSource.slice(start, end);
  assert.match(refreshFn, /\.info\(\{ cache: false \}\)/);
  assert.match(refreshFn, /setActorRole\(/);
  // T909: no polling timer was added for this refresh.
  assert.doesNotMatch(storeSource, /setInterval\([^)]*refreshActorRole/);
  assert.doesNotMatch(settings, /setInterval\([^)]*refreshActorRole/);
});


/* ---------------------------------------------------------------- T910 */

test('T910: pairing tab reads one GET; disconnected relay re-polls at most 3 × 5s', () => {
  // 计数与列表来自同一个 `GET /api/relay/pairings`；不再单独请求 /api/relay/status。
  assert.equal(settings.includes('/api/relay/status'), false, 'no second status request');
  assert.equal(
    (settings.match(/request\('GET', '\/api\/relay\/pairings'\)/g) ?? []).length,
    1,
    'exactly one pairings read',
  );
  assert.match(settings, /parseRoster\(await request\('GET', '\/api\/relay\/pairings'\)\)/);

  assert.equal(PAIRING_RETRY_DELAY_MS, 5000);
  assert.equal(PAIRING_RETRY_LIMIT, 3);
  const disconnected = {
    enabled: true,
    connected: false,
    relayUrl: null,
    machineId: null,
    pairedClients: 0,
    rows: [],
    deviceNames: false,
  };
  assert.equal(pairingPollDelay(disconnected, 0), 5000);
  assert.equal(pairingPollDelay(disconnected, 1), 5000);
  assert.equal(pairingPollDelay(disconnected, 2), 5000);
  assert.equal(pairingPollDelay(disconnected, 3), null, 'stops after 3 retries');
  assert.equal(pairingPollDelay({ ...disconnected, connected: true }, 0), null);
  assert.equal(pairingPollDelay({ ...disconnected, enabled: false }, 0), null);
  assert.equal(pairingPollDelay(null, 0), null);
  assert.match(settings, /pairingPollDelay\(roster, pairingPollRetries\)/);
  assert.match(settings, /setPairingPollRetries\(0\)/, 'manual refresh resets the budget');
  assert.match(settings, /PAIRING_RETRY_DELAY_MS/);
});

/* ---------------------------------------------------------------- T1301 */

test('T1301: SettingsScreen hides import/identity tabs and the restart button for members', () => {
  // Hidden tabs are filtered from the real strip, not disabled.
  assert.match(settings, /const superAdminAllowed = isSuperAdminRole\(actorRole\)/);
  assert.match(settings, /visibleSettingsTabs\(TABS, \{[\s\S]*?superAdmin: superAdminAllowed/);
  assert.match(settings, /\{tabs\.map\(\(item\) => \{/);
  assert.doesNotMatch(settings, /\{TABS\.map\(/);
  // Hidden current tab (deep link / initial intent / demotion) falls back.
  assert.match(
    settings,
    /if \(!superAdminAllowed && \(tab === 'import' \|\| tab === 'identity'\)\) \{?\s*setTab\('appearance'\)/,
  );
  // The two hidden sections are never rendered for a non-super admin.
  assert.match(settings, /tab === 'import' && superAdminAllowed \?/);
  assert.match(settings, /tab === 'identity' && superAdminAllowed \?/);
  // The service tab's restart button sits behind the same role gate.
  assert.match(settings, /\{superAdminAllowed \? \(\s*<Pressable[\s\S]*?testID="settings-service-restart"/);
  // The role survives: import/identity loaders are never called when hidden.
  assert.match(settings, /if \(!superAdminAllowed\) return;/);
  // Store: member role also hides the DetailsSheet restart row and blocks start.
  assert.match(storeSource, /canRestart: hasRestartCapability\(capabilities\) && isSuperAdminRole\(actorRole\)/);
  assert.match(storeSource, /isSuperAdminRole\(actorRoleRef\.current\)/);
});
