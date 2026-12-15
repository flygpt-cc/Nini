#!/usr/bin/env node
/**
 * T688 / R-2 — 多主机注册表（`apps/web/src/lib/hosts.ts`）的真跑单测。
 *
 *   node apps/web/scripts/hosts.test.mjs
 *
 * ADR：`docs/nini/search/20261212-t685-multi-host-registry-adr.md` v3。
 * 这里逐条对上 §10.2 的 R2-1..R2-16（不联网：`probe` 是注入的假 `/api/info`，
 * `Storage` 是两表 spy）。**冻结向量**来自独立实现（python hashlib）：
 * 算法被「优化」一次，这里就红。
 *
 *   R2-1  hostId 冻结向量 + 无 user_id 被拒且不写键
 *   R2-2  hostsForFederation 真值表（§4.4 七行 + 第 8 行）
 *   R2-3  重复添加同一 userId ⇒ 一条、hostId 不变
 *   R2-4  第 9 台被拒且带文案
 *   R2-4b 同 hostId 不同 userId ⇒ 拒绝（数组不变）
 *   R2-4c 同 userId 不同 target ⇒ 不静默覆盖（要确认）
 *   R2-5  坏 JSON / v:2 / 非数组 ⇒ [] + corrupt，原字节不动；写入前有单槽 .bak
 *   R2-6  注册表从不写 nini.web.connection[.client]
 *   R2-9  relay 建出 NiniClient.kind==='relay'，同 hostId 复用同一实例，换指纹关一次
 *   R2-8d 老 daemon（无 user_id）⇒ 不构造 current；isFederated([B], null) 为真
 *   R2-11 session 条目删除：条目 + sessionStorage 秘密 + .bak 都不再有它
 *   R2-12 清空：hosts* + 两张秘密表 + .bak 全消失，connection 一字不变
 *   R2-13 当前连接引用相等（client === T），删除/清理后 T.close 恒为 0
 *   R2-14 非当前 client close 恰好一次（重复删除仍是 1）
 *   R2-16 ServerInfo.user_id 可读；没有 user_id 的 stub 走 G-ADD #3 被拒
 *   S5    序列化条目里没有 token / code / clientToken
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-hosts-web-'));
const buildDir = path.join(outDir, 'build');
const tsconfig = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfig,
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
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/lib/hosts.ts'),
        path.join(webDir, 'src/lib/federatedSearch.ts'),
        path.join(webDir, 'src/lib/i18n.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

// 编译后的兄弟包仍保留裸 `@nini/sdk-ts` 说明符；指到同一程序编出的 index（同其它套件）。
const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
const rewrite = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewrite(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewrite(path.join(buildDir, 'apps'));

const hosts = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/hosts.js')).href);
const federated = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/federatedSearch.js')).href
);
const i18n = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/i18n.js')).href);

const {
  HOST_LIMIT,
  HOSTS_STORAGE_KEY,
  HOSTS_CLIENT_STORAGE_KEY,
  HOSTS_BACKUP_SUFFIX,
  HOST_SECRETS_KEY,
  addHost,
  clearHosts,
  clientFor,
  closeRegistryClients,
  fingerprintOf,
  hostIdFor,
  hostsStorageKey,
  loadHosts,
  parseHostEnvelope,
  removeHost,
  serializeEntry,
  sha256Hex,
  targetKey,
  userIdOf,
  withRegistryClients,
} = hosts;
const { hostsForFederation, buildFederatedHosts, isFederated } = federated;
const { setLang } = i18n;

process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/* ------------------------------------------------------------------ 夹具 */

class SpyStorage {
  constructor() {
    this.map = new Map();
    this.writes = [];
    this.removes = [];
  }
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    this.writes.push(key);
    this.map.set(key, String(value));
  }
  removeItem(key) {
    this.removes.push(key);
    this.map.delete(key);
  }
  raw(key) {
    return this.map.get(key) ?? null;
  }
}

const AT = '2026-12-12T03:00:00.000Z';

/** 假 `/api/info`：按 baseUrl 里的别名给不同的 user_id（含「老 daemon」档）。 */
function makeDeps({ alias = 'alpha', withUserId = true } = {}) {
  const storage = new SpyStorage();
  const session = new SpyStorage();
  const calls = [];
  const deps = {
    storage,
    session,
    now: () => new Date(AT),
    probe: async (config) => {
      calls.push(config);
      const info = {
        server_id: 'srv_alpha',
        name: 'nini',
        version: '0.6.1',
        protocol: 1,
        workspace: '/work/nini',
        capabilities: ['search.recent', 'search.cursor'],
      };
      if (withUserId) {
        // 直连 = alpha、中继 = beta：一台 relay 主机必须与已有直连主机是**另一台**。
        info.user_id = alias === 'beta' || config?.mode === 'relay' ? 'u_sut_beta' : 'u_sut_alpha';
      }
      return info;
    },
    calls,
  };
  return deps;
}

const direct = (url, token = 'tok') => ({ mode: 'direct', baseUrl: url, token });
const HOST_MODE = 'host';

const add = (deps, config, extra = {}) => addHost({ config, mode: HOST_MODE, ...extra }, deps);

/* ------------------------------------------------- 0. sha256 / 冻结向量 */

test('sha256Hex matches a reference implementation (UTF-8)', () => {
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(
    sha256Hex('nini-host-v1\u0000u_sut_alpha'),
    '348b37a4468e75ffaeb1775dc746803ae12c706f32964ca869e1ccfed9c462f6',
  );
});

// 独立实现（python3 hashlib.sha256(b"nini-host-v1\0"+userId).hexdigest()[:8]）算出的向量。
// 这不是本模块的输出快照：算法一改，这里必然红（I2：cursor 里的 hostId 不能变）。
const FROZEN = [
  ['u_7f3a1c02b9e84d6a8c5f1e2d4b', 'h_13fcee31'],
  ['u_9e2b7d41c0a35f8e6b1d2c4a9e', 'h_97fac46d'],
  ['u_sut_alpha', 'h_348b37a4'],
  ['u_sut_beta', 'h_61a453ef'],
  ['u_mock_demo_0001', 'h_5527eb65'],
];

/* -------------------------------------------- R2-1 hostId + 无 user_id */

test('R2-1 hostIdFor: frozen vectors, 只由 userId 决定（S1/S2）', () => {
  for (const [userId, expected] of FROZEN) {
    assert.equal(hostIdFor(userId), expected, `frozen vector for ${userId}`);
    assert.match(hostIdFor(userId), /^h_[0-9a-f]{8}$/);
  }
  // 同一 userId 反复算：恒定；改 label/config 不影响 hostId（S1）
  const first = hostIdFor('u_sut_alpha');
  assert.equal(hostIdFor('u_sut_alpha'), first);
  assert.equal(hostIdFor('u_sut_alpha ') === first, false, '空白是另一个身份，不做 trim');
});

test('R2-1 无 user_id（缺失 / 空串 / 非字符串）⇒ 拒绝入册，且不写任何键', async () => {
  for (const bad of [undefined, '', 42, null]) {
    const deps = makeDeps();
    deps.probe = async () => ({
      server_id: 'srv_old',
      name: 'nini',
      version: '0.5.9',
      protocol: 1,
      workspace: '/w',
      capabilities: [],
      ...(bad === undefined ? {} : { user_id: bad }),
    });
    const result = await add(deps, direct('http://old.local:4096'));
    assert.equal(result.ok, false, `user_id=${String(bad)} must be refused`);
    assert.equal(result.code, 'missing_user_id');
    assert.match(result.message, /版本过旧|too old/, '版本提示必须写清');
    assert.deepEqual(deps.storage.writes, [], 'no key may be written');
    assert.deepEqual(deps.session.writes, []);
  }
});

test('userIdOf: 只有非空字符串算数（没有 machine_id 回退）', () => {
  assert.equal(userIdOf({ user_id: 'u_x' }), 'u_x');
  assert.equal(userIdOf({ user_id: '' }), null);
  assert.equal(userIdOf({}), null);
  assert.equal(userIdOf(null), null);
  assert.equal(userIdOf({ user_id: 7 }), null);
});

/* ------------------------------------------- 添加、去重、上限、冲突 */

test('G-ADD #1 形状不合法 ⇒ 就地报错：不探测、不写任何键', async () => {
  const deps = makeDeps();
  const badUrl = await add(deps, { mode: 'direct', baseUrl: 'mac-mini:4096', token: 't' });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, 'invalid_config');
  assert.match(badUrl.message, /http/);

  const badCode = await add(deps, {
    mode: 'relay',
    relayUrl: 'wss://relay.example.com',
    code: 'SHORT',
  });
  assert.equal(badCode.ok, false);
  assert.equal(badCode.code, 'invalid_config');

  assert.equal(deps.calls.length, 0, 'the shape gate runs before the probe (G-ADD #1 → #2)');
  assert.deepEqual(deps.storage.writes, []);
});

test('R2-3 重复添加同一 userId ⇒ 一条，hostId 不变（S3）', async () => {
  const deps = makeDeps();
  for (let index = 0; index < 3; index += 1) {
    const result = await add(deps, direct('http://mac-mini.local:4096'));
    assert.equal(result.ok, true);
    assert.equal(result.entry.hostId, FROZEN[2][1]);
  }
  const loaded = loadHosts(deps, HOST_MODE);
  assert.equal(loaded.entries.length, 1, 'upsert, not push');
  assert.equal(loaded.entries[0].hostId, FROZEN[2][1]);
});

test('R2-3b 重新添加同一台机且未选 persist ⇒ 沿用原 persist（会话级不被悄悄升级）', async () => {
  const deps = makeDeps();
  await add(deps, direct('http://mac-mini.local:4096'), { persist: 'session' });
  assert.match(deps.session.raw(HOST_SECRETS_KEY), /tok/);
  await add(deps, direct('http://mac-mini.local:4096'));
  const entry = loadHosts(deps, HOST_MODE).entries[0];
  assert.equal(entry.persist, 'session');
  assert.match(deps.session.raw(HOST_SECRETS_KEY) ?? '', /tok/);
  assert.doesNotMatch(deps.storage.raw(HOST_SECRETS_KEY) ?? '', /tok/);
});

test('R2-4 第 9 台被显式拒绝并给文案（S4）', async () => {
  setLang('zh');
  const deps = makeDeps();
  let alias = 0;
  deps.probe = async () => {
    alias += 1;
    return {
      server_id: 'srv',
      name: 'nini',
      version: '0.6.1',
      protocol: 1,
      workspace: '/w',
      capabilities: ['search.recent'],
      user_id: `u_lab_${alias}`,
    };
  };
  for (let index = 1; index <= HOST_LIMIT; index += 1) {
    const result = await add(deps, direct(`http://lab-${index}.local:4096`));
    assert.equal(result.ok, true, `host #${index}`);
  }
  const ninth = await add(deps, direct('http://lab-9.local:4096'));
  assert.equal(ninth.ok, false);
  assert.equal(ninth.code, 'limit_reached');
  assert.match(ninth.message, /8/);
  assert.equal(loadHosts(deps, HOST_MODE).entries.length, HOST_LIMIT, 'not silently truncated');
});

test('R2-4b 同 hostId 不同 userId ⇒ 拒绝（S7 / G-ADD #5），数组不变', async () => {
  const deps = makeDeps();
  const ok = await add(deps, direct('http://mac-mini.local:4096'));
  assert.equal(ok.ok, true);
  const before = loadHosts(deps, HOST_MODE).entries;

  // 手工把条目改成「hostId=hostIdFor(X) 但 userId=Y」的碰撞条目。
  const envelope = {
    v: 1,
    hosts: [
      {
        hostId: hostIdFor('u_sut_alpha'),
        userId: 'u_impostor',
        label: 'impostor',
        config: { mode: 'direct', baseUrl: 'http://impostor.local:4096' },
        credential: { owner: 'registry' },
        persist: 'local',
        probe: null,
        addedAt: AT,
      },
    ],
  };
  deps.storage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(envelope));
  deps.storage.setItem(
    HOST_SECRETS_KEY,
    JSON.stringify({ [hostIdFor('u_sut_alpha')]: { mode: 'direct', token: 'tok' } }),
  );

  const conflicted = await add(deps, direct('http://mac-mini.local:4096'));
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.code, 'host_id_conflict');
  assert.match(conflicted.message, new RegExp(hostIdFor('u_sut_alpha')));
  const after = parseHostEnvelope(deps.storage.raw(HOSTS_STORAGE_KEY)).hosts;
  assert.deepEqual(
    after.map((entry) => entry.userId),
    ['u_impostor'],
    'neither overwritten nor coexisting',
  );
  assert.equal(before.length, 1);
});

test('R2-4c 同 userId 不同 target ⇒ 不静默覆盖，先要确认（G-ADD #4b / §4.5 规则 6）', async () => {
  setLang('zh');
  const deps = makeDeps();
  const first = await add(deps, direct('http://127.0.0.1:5101'));
  assert.equal(first.ok, true);
  const targetBefore = targetKey(loadHosts(deps, HOST_MODE).entries[0].config);

  const second = await add(deps, direct('http://127.0.0.1:5102'));
  assert.equal(second.ok, false, 'silent overwrite is the failing outcome');
  assert.equal(second.code, 'target_changed');
  assert.match(second.message, /5101/);
  assert.match(second.message, /5102/);

  const stored = loadHosts(deps, HOST_MODE).entries;
  assert.equal(stored.length, 1);
  assert.equal(targetKey(stored[0].config), targetBefore, 'address unchanged until confirmed');
  assert.equal(
    stored[0].config.mode === 'direct' && stored[0].config.baseUrl.endsWith('5101'),
    true,
  );

  // 用户确认后才替换地址（hostId / label 不变，换 target 不改身份）
  const confirmed = await add(deps, direct('http://127.0.0.1:5102'), { confirmTargetChange: true });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.replaced, true);
  assert.equal(confirmed.entry.hostId, FROZEN[2][1]);
  const replaced = loadHosts(deps, HOST_MODE).entries;
  assert.equal(replaced.length, 1);
  assert.equal(
    targetKey(replaced[0].config),
    targetKey({ mode: 'direct', baseUrl: 'http://127.0.0.1:5102' }),
  );
});

test('S5 序列化条目里没有 token / code / clientToken（任何 persist）', async () => {
  const deps = makeDeps();
  await add(deps, direct('http://mac-mini.local:4096', 'super-secret-token'));
  await add(
    deps,
    { mode: 'relay', relayUrl: 'wss://relay.example.com', code: 'ABCDEFGHJK', clientToken: 'ct_1' },
    { persist: 'session', label: 'studio' },
  );
  const raw = deps.storage.raw(HOSTS_STORAGE_KEY);
  assert.doesNotMatch(raw, /super-secret-token/);
  assert.doesNotMatch(raw, /ABCDEFGHJK/);
  assert.doesNotMatch(raw, /ct_1/);
  assert.doesNotMatch(raw, /••••/, '占位只在渲染层（S6）');
  const parsed = parseHostEnvelope(raw);
  assert.equal(parsed.hosts.length, 2);
  for (const entry of parsed.hosts) {
    assert.equal('token' in entry.config, false);
    assert.equal('code' in entry.config, false);
  }
  // 秘密进的是对应表：local 在 localStorage，session 在 sessionStorage。
  assert.match(deps.storage.raw(HOST_SECRETS_KEY), /super-secret-token/);
  assert.doesNotMatch(deps.storage.raw(HOST_SECRETS_KEY), /ct_1/);
  assert.match(deps.session.raw(HOST_SECRETS_KEY), /ct_1/);
});

/* ----------------------------------------- R2-5 坏数据 / 备份 / 不反写 */

test('R2-5 坏 JSON / v:2 / 非数组 ⇒ [] + corrupt，原字节不动', () => {
  const deps = makeDeps();
  for (const bad of ['{not json', '{"v":2,"hosts":[]}', '{"v":1,"hosts":{}}']) {
    deps.storage.setItem(HOSTS_STORAGE_KEY, bad);
    const loaded = loadHosts(deps, HOST_MODE);
    assert.deepEqual(loaded.entries, [], `${bad} → empty list`);
    assert.equal(loaded.corrupt, true);
    assert.equal(deps.storage.raw(HOSTS_STORAGE_KEY), bad, 'load never rewrites the bytes');
  }
});

test('R2-5 坏数据下成功写入：先留单槽 .bak，旧字节仍在', async () => {
  const deps = makeDeps();
  const broken = '{"v":1,"hosts":[{"hostId":"h_deadbeef","broken":true}]}';
  deps.storage.setItem(HOSTS_STORAGE_KEY, broken);
  await add(deps, direct('http://mac-mini.local:4096'));
  assert.equal(deps.storage.raw(`${HOSTS_STORAGE_KEY}${HOSTS_BACKUP_SUFFIX}`), broken);
  assert.equal(parseHostEnvelope(deps.storage.raw(HOSTS_STORAGE_KEY)).hosts.length, 1);
});

test('单条坏字段只丢这一条，保留其余（I5）', () => {
  const good = serializeEntry({
    hostId: hostIdFor('u_sut_alpha'),
    userId: 'u_sut_alpha',
    label: 'a',
    config: direct('http://a.local:4096'),
    credential: { owner: 'registry' },
    persist: 'local',
    probe: null,
    addedAt: AT,
  });
  const raw = JSON.stringify({
    v: 1,
    hosts: [good, { hostId: 'h_00000000' }, { userId: 'u_x' }],
  });
  const parsed = parseHostEnvelope(raw);
  assert.equal(parsed.hosts.length, 1);
  assert.equal(parsed.rejected, 2, 'the dropped rows are counted, not hidden');
  assert.equal(parsed.corrupt, false, 'a bad row is not an unreadable envelope');
});

test('缺秘密 ⇒ 整条丢弃（不留半条），并计数（§4.6 第 4 步）', () => {
  const deps = makeDeps();
  const envelope = {
    v: 1,
    hosts: [
      {
        hostId: hostIdFor('u_sut_alpha'),
        userId: 'u_sut_alpha',
        label: 'a',
        config: { mode: 'direct', baseUrl: 'http://a.local:4096' },
        credential: { owner: 'registry' },
        persist: 'session',
        probe: null,
        addedAt: AT,
      },
    ],
  };
  deps.storage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(envelope));
  const loaded = loadHosts(deps, HOST_MODE);
  assert.deepEqual(loaded.entries, []);
  assert.equal(loaded.droppedForMissingSecret, 1);
  assert.equal(loadHosts(deps, HOST_MODE).raw, JSON.stringify(envelope), 'not written back');
});

/* --------------------------------------------- R2-6 不碰当前连接键 */

test('R2-6 注册表从不写 nini.web.connection[.client]', async () => {
  const deps = makeDeps();
  deps.storage.setItem('nini.web.connection', '{"mode":"direct","baseUrl":"http://x","token":"t"}');
  // 种子写不算「注册表写的」：从这里开始记录。
  deps.storage.writes = [];
  deps.storage.removes = [];
  await add(deps, direct('http://mac-mini.local:4096'));
  removeHost(FROZEN[2][1], deps, HOST_MODE);
  clearHosts(deps);
  const touched = [...deps.storage.writes, ...deps.storage.removes];
  assert.equal(
    touched.some((key) => key === 'nini.web.connection' || key === 'nini.web.connection.client'),
    false,
    `connection keys were touched: ${JSON.stringify(touched)}`,
  );
  assert.equal(
    deps.storage.raw('nini.web.connection'),
    '{"mode":"direct","baseUrl":"http://x","token":"t"}',
  );
});

/* ------------------------------------------ R2-2 / R2-8d 真值表 */

const entryOf = (userId, overrides = {}) => ({
  hostId: hostIdFor(userId),
  userId,
  label: userId,
  config: direct(`http://${userId}.local:4096`),
  probe: { searchRecent: true, pageable: true },
  ...overrides,
});

test('R2-2 hostsForFederation 真值表（§4.4 七行）', () => {
  const A = { hostId: hostIdFor('u_a'), client: { searchRecent: async () => null } };
  const B = entryOf('u_b');
  const rows = [
    { name: '1 空清单 ⇒ []（不是 [current]）', registry: [], current: A, expected: [] },
    { name: '2 坏/读不出 ⇒ []', registry: [], current: A, expected: [] },
  ];
  for (const row of rows) {
    const specs = hostsForFederation({ registry: row.registry, current: row.current });
    assert.deepEqual(specs, row.expected, row.name);
    assert.equal(isFederated(specs, A.hostId), false);
  }

  // 3) [B] + A ⇒ [A, B]，isFederated true（当前连接打头）
  const three = hostsForFederation({ registry: [B], current: A });
  assert.deepEqual(
    three.map((spec) => spec.hostId),
    [A.hostId, B.hostId],
  );
  assert.equal(three[0].client, A.client, 'current 用活体 client');
  assert.equal(isFederated(three, A.hostId), true);

  // 4) [A] + A ⇒ [A]，false（把自己加进清单 ≠ 多机）
  const four = hostsForFederation({ registry: [entryOf('u_a')], current: A });
  assert.deepEqual(
    four.map((spec) => spec.hostId),
    [A.hostId],
  );
  assert.equal(four[0].client, A.client, 'registry 不覆盖当前凭据（I9）');
  assert.equal(isFederated(four, A.hostId), false);

  // 5) [B] + 未连接 ⇒ [B]，false（/search 在未连接时不可达，§7.5）
  const five = hostsForFederation({ registry: [B], current: null });
  assert.deepEqual(
    five.map((spec) => spec.hostId),
    [B.hostId],
  );
  assert.equal(
    isFederated(five, null),
    true,
    'P2-9：判据是「≥1 台非当前」，当前为空时它就是非当前',
  );

  // 6) [B, B'] 同 userId ⇒ 一条（S3）
  const six = hostsForFederation({ registry: [B, { ...B, label: 'dup' }], current: A });
  assert.equal(six.length, 2);

  // 7) session 秘密在会话内 ⇒ 正常参与
  const seven = hostsForFederation({
    registry: [entryOf('u_c', { persist: 'session' })],
    current: A,
  });
  assert.equal(seven.length, 2);
  assert.equal(seven[1].hostId, hostIdFor('u_c'));
});

test('R2-8d 老 daemon（无 user_id）⇒ [B] 且 isFederated([B], null) 为真', () => {
  const B = entryOf('u_b');
  const specs = hostsForFederation({ registry: [B], current: null });
  assert.deepEqual(
    specs.map((spec) => spec.hostId),
    [B.hostId],
  );
  assert.equal(isFederated(specs, null), true, '当前连接无从表达时，一台其它主机也算联邦');
  assert.equal(isFederated(specs, B.hostId), false, '若那台其实就是当前连接，则不是联邦');
  assert.equal(isFederated([], null), false, 'I1 的根');
});

/* ---------------------------------------- R2-13 当前连接引用相等 */

test('R2-13 当前连接：buildFederatedHosts 的 client === T，且 T.close 恒为 0', () => {
  const calls = { close: 0, info: 0 };
  const T = {
    searchRecent: async () => ({ order: 'recent', items: [], hasMore: false, next: null }),
    close: () => {
      calls.close += 1;
    },
    info: async () => {
      calls.info += 1;
      return { user_id: 'u_sut_alpha' };
    },
  };
  const current = { hostId: hostIdFor('u_sut_alpha'), client: T, label: 'this machine' };
  const registry = [entryOf('u_sut_alpha')];
  const specs = hostsForFederation({ registry, current });
  const built = buildFederatedHosts(specs);
  assert.equal(built[0].client, T, '同一个对象（不是 .transport，也不包一层）');

  // 删除该条 / 离开页面：当前连接不进缓存，不会被 close。
  const deps = makeDeps();
  removeHost(current.hostId, deps, HOST_MODE);
  closeRegistryClients();
  assert.equal(calls.close, 0);
});

test('R2-13 反向：清单里的同 userId 条目不会替换当前 client（I9）', () => {
  const T = { searchRecent: async () => null };
  const registry = [entryOf('u_sut_alpha', { config: direct('http://127.0.0.1:9') })];
  const specs = hostsForFederation({
    registry,
    current: { hostId: hostIdFor('u_sut_alpha'), client: T },
  });
  const built = buildFederatedHosts(specs);
  assert.equal(built.length, 1);
  assert.equal(built[0].client, T);
});

/* ------------------------------------------ R2-9 / R2-14 client 生命周期 */

test('R2-9 relay 建出 NiniClient.kind === "relay"，同 hostId 两次调用同一实例', () => {
  closeRegistryClients();
  const relayConfig = {
    mode: 'relay',
    relayUrl: 'wss://relay.example.com',
    code: 'ABCDEFGHJK',
  };
  const hostId = hostIdFor('u_sut_beta');
  const first = clientFor(hostId, relayConfig);
  assert.equal(first.kind, 'relay');
  const second = clientFor(hostId, relayConfig);
  assert.equal(second, first, 'reuse by hostId + fingerprint');

  // fingerprint 变化 ⇒ 旧实例 close 恰好一次，Map 里换新实例
  let closes = 0;
  const original = first.close.bind(first);
  first.close = () => {
    closes += 1;
    original();
  };
  const rotated = clientFor(hostId, { ...relayConfig, code: 'KLMNPQRSTV' });
  assert.notEqual(rotated, first);
  assert.equal(closes, 1);
  assert.equal(
    fingerprintOf(relayConfig) === fingerprintOf({ ...relayConfig, code: 'KLMNPQRSTV' }),
    false,
  );
  closeRegistryClients();
});

test('R2-14 删除一条 ⇒ 该条 client close 恰好一次（重复删除/卸载仍是 1）', async () => {
  closeRegistryClients();
  const deps = makeDeps();
  const added = await add(deps, direct('http://mac-mini.local:4096'));
  assert.equal(added.ok, true);
  const loaded = loadHosts(deps, HOST_MODE);
  const specs = withRegistryClients(
    hostsForFederation({ registry: loaded.entries, current: null }),
  );
  const client = specs[0].client;
  assert.equal(typeof client.close, 'function');
  let closes = 0;
  const original = client.close.bind(client);
  client.close = () => {
    closes += 1;
    original();
  };

  assert.equal(removeHost(added.entry.hostId, deps, HOST_MODE).ok, true);
  assert.equal(closes, 1);
  assert.equal(removeHost(added.entry.hostId, deps, HOST_MODE).ok, false, 'already gone');
  closeRegistryClients();
  assert.equal(closes, 1, 'close is idempotent from the registry side');
});

/* --------------------------------------- R2-11 / R2-12 删除与清空 */

test('R2-11 session 条目删除：条目 + sessionStorage 秘密 + .bak 都不再有它', async () => {
  const deps = makeDeps();
  await add(deps, direct('http://mac-mini.local:4096')); // host A（本地级）
  const sessionAdd = await add(
    deps,
    { mode: 'relay', relayUrl: 'wss://relay.example.com', code: 'ABCDEFGHJK' },
    { persist: 'session', label: 'studio' },
  );
  assert.equal(sessionAdd.ok, true);
  // 让 .bak 里确实有这一条（§8.5 要求删除时把它也清掉）
  deps.storage.setItem(
    `${HOSTS_STORAGE_KEY}${HOSTS_BACKUP_SUFFIX}`,
    deps.storage.raw(HOSTS_STORAGE_KEY),
  );
  const bak = deps.storage.raw(`${HOSTS_STORAGE_KEY}${HOSTS_BACKUP_SUFFIX}`);
  assert.ok(bak && bak.includes(sessionAdd.entry.hostId), 'precondition: .bak holds the entry');

  const result = removeHost(sessionAdd.entry.hostId, deps, HOST_MODE);
  assert.equal(result.ok, true);
  assert.equal(loadHosts(deps, HOST_MODE).entries.length, 1);
  assert.doesNotMatch(
    deps.session.raw(HOST_SECRETS_KEY) ?? '',
    new RegExp(sessionAdd.entry.hostId),
  );
  assert.doesNotMatch(
    deps.storage.raw(`${HOSTS_STORAGE_KEY}${HOSTS_BACKUP_SUFFIX}`) ?? '',
    new RegExp(sessionAdd.entry.hostId),
    '.bak must not keep the removed entry',
  );
});

test('R2-12 清空：hosts* + 两张秘密表 + .bak 全消失，connection 一字不变', async () => {
  const deps = makeDeps();
  deps.storage.setItem('nini.web.connection', 'CURRENT');
  deps.storage.setItem('nini.web.connection.client', 'CURRENT_CLIENT');
  await add(deps, direct('http://mac-mini.local:4096'));
  await add(
    deps,
    { mode: 'relay', relayUrl: 'wss://relay.example.com', code: 'ABCDEFGHJK' },
    { persist: 'session' },
  );
  // 两个窗口的键都清（「本机所有远程凭据」的语义）
  deps.storage.setItem(HOSTS_CLIENT_STORAGE_KEY, '{"v":1,"hosts":[]}');

  clearHosts(deps);
  for (const key of [
    HOSTS_STORAGE_KEY,
    HOSTS_CLIENT_STORAGE_KEY,
    `${HOSTS_STORAGE_KEY}${HOSTS_BACKUP_SUFFIX}`,
    `${HOSTS_CLIENT_STORAGE_KEY}${HOSTS_BACKUP_SUFFIX}`,
  ]) {
    assert.equal(deps.storage.raw(key), null, `${key} must be gone`);
  }
  assert.equal(deps.storage.raw(HOST_SECRETS_KEY), null);
  assert.equal(deps.session.raw(HOST_SECRETS_KEY), null);
  assert.equal(deps.storage.raw('nini.web.connection'), 'CURRENT');
  assert.equal(deps.storage.raw('nini.web.connection.client'), 'CURRENT_CLIENT');
});

/* ------------------------------------- R2-16 类型 + 运行时 user_id */

test('R2-16 运行时能读到 stub 的 user_id；没有 user_id 的 stub 被 G-ADD #3 拒', async () => {
  const withId = makeDeps();
  const ok = await add(withId, direct('http://a.local:4096'));
  assert.equal(ok.ok, true);
  assert.equal(ok.entry.userId, 'u_sut_alpha');
  assert.equal(ok.entry.hostId, FROZEN[2][1]);
  assert.equal(ok.entry.probe?.searchRecent, true);
  assert.equal(ok.entry.probe?.pageable, true);

  const old = makeDeps({ withUserId: false });
  const refused = await add(old, direct('http://old.local:4096'));
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'missing_user_id');
});

/* ---------------------------------------------------- targetKey 归一化 */

test('targetKey：小写 scheme+host，去默认端口与路径', () => {
  assert.equal(targetKey(direct('HTTP://Mac-Mini.LOCAL:80/api/')), 'http://mac-mini.local');
  assert.equal(targetKey(direct('http://mac-mini.local:4096')), 'http://mac-mini.local:4096');
  assert.equal(
    targetKey({ mode: 'relay', relayUrl: 'wss://Relay.Example.com:443/x', code: 'ABCDEFGHJK' }),
    'wss://relay.example.com',
  );
});

test('hostsStorageKey：按窗口角色分键（mode.ts 的安全切分）', () => {
  assert.equal(hostsStorageKey('client'), HOSTS_CLIENT_STORAGE_KEY);
  assert.equal(hostsStorageKey('host'), HOSTS_STORAGE_KEY);
  assert.equal(hostsStorageKey(null), HOSTS_STORAGE_KEY);
});
