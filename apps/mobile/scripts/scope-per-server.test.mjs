#!/usr/bin/env node
/**
 * Per-machine filter persistence (T756) — the project pick and the session-list
 * agent filter belong to **one daemon**, not to the phone.
 *
 *   node apps/mobile/scripts/scope-per-server.test.mjs
 *
 * What the old code did (and what is pinned here):
 *
 *   - one global key (`nini.projects.v1`) held the pick for **every** machine,
 *     so a project id from machine A travelled to machine B in `?project=`;
 *   - the agent filter was never persisted at all, so every cold start opened
 *     on the catalogue default (and, before the validation landed, a stale id
 *     from another machine's catalogue could be carried into the request);
 *   - `pg` no key was tied to a `server_id`, so "which machine was this pick
 *     made on" was unanswerable.
 *
 * The four cases the card asks for, one test each:
 *
 *   1. two machines, alternating: each restores its own project **and** agent,
 *      and neither overwrites the other;
 *   2. the legacy key is migrated **exactly once** — the second launch performs
 *      no write at all (not merely "no error");
 *   3. **no server id ⇒ no key**: an unconnected scope (and a blank id) writes
 *      nothing — not an empty-string suffix;
 *   4. a project that is not in this machine's `/api/projects` is dropped with
 *      the existing notice **once**, and a machine's own pick is never sent to
 *      another machine; an agent missing from the catalogue falls back to the
 *      built-in engine.
 *
 * `src/sessions/projects.ts` has only type-only imports, and `src/agents/
 * agents.ts` has none, so node's type stripping loads both directly — the same
 * premise as `scripts/projects.test.mjs`.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');
const readStore = () => readFileSync(path.join(srcDir, 'store', 'StoreProvider.tsx'), 'utf8');

const {
  AGENT_SCOPE_STORAGE_PREFIX,
  LEGACY_PROJECT_SCOPE_STORAGE_KEY,
  MACHINE_SCOPE_META_KEY,
  PROJECT_SCOPE_STORAGE_PREFIX,
  agentScopeStorageKey,
  createProjectScope,
  legacyMigrationTarget,
  machineScopeIdentity,
  migrateLegacyProjectScope,
  projectScopeStorageKey,
  readAgentPick,
  readProjectPick,
  rekeyMachineScope,
  writeAgentPick,
  writeProjectPick,
} = await import(pathToFileURL(path.join(srcDir, 'sessions', 'projects.ts')).href);

const { coreAgentId, parseAgents, restoredAgentFilter } = await import(
  pathToFileURL(path.join(srcDir, 'agents', 'agents.ts')).href
);

const { MESSAGES, setLang, t } = await import(
  pathToFileURL(path.join(srcDir, 'i18n.ts')).href
);

const session = (id, extra = {}) => ({
  id,
  title: id,
  status: 'idle',
  created_at: '2026-12-07T10:00:00Z',
  updated_at: '2026-12-07T10:00:00Z',
  ...extra,
});

const page = (items, nextBefore = null) => ({
  items,
  hasMore: nextBefore !== null,
  nextBefore,
});

/**
 * AsyncStorage stand-in that **records every write**, so "nothing was written"
 * can be asserted (a map diff cannot tell an idempotent re-write from no write
 * at all — and that difference is the whole point of the once-only migration).
 */
function memoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  const writes = [];
  return {
    map,
    writes,
    async getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async setItem(key, value) {
      writes.push({ op: 'set', key, value });
      map.set(key, value);
    },
    async removeItem(key) {
      writes.push({ op: 'remove', key });
      map.delete(key);
    },
  };
}

/**
 * A scope wired the way the store wires it: `server` is the ref the store fills
 * from `/api/info.server_id`, `agent` is its `sessionAgentFilterRef`, and
 * `onAgentSelection` is `setSessionAgentFilterValue` **plus** the store's own
 * per-machine write (`writeAgentPick`) — the agent filter is owned by the
 * store, the project pick by the scope, so the harness composes both halves
 * exactly as production does.
 */
function harness({
  server,
  storage,
  projects = [],
  pages = [],
  capable = true,
  lastServerId = null,
  agent = { current: null },
} = {}) {
  const calls = { pages: [], projects: 0 };
  const events = { selection: [], gone: [], resets: 0, pages: [], projects: [] };
  const upcoming = [...pages];
  const scope = createProjectScope({
    isCapable: () => (typeof capable === 'function' ? capable() : capable),
    serverId: () => server.current,
    lastServerId: () => lastServerId,
    limit: 30,
    loadProjects: async () => {
      calls.projects += 1;
      const next = projects;
      if (next instanceof Error) throw next;
      return { items: next };
    },
    loadPage: async (query) => {
      calls.pages.push({ ...query });
      const next = upcoming.length > 0 ? upcoming.shift() : page([]);
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(query) : next;
    },
    storage,
    agentId: () => agent.current,
    // `setSessionAgentFilterValue`: state + ref only. The *write* happens in the
    // store's `selectSessionAgentFilter` (see `pickAgent` below), exactly like
    // production — the scope never persists the agent filter.
    onAgentSelection: (next) => {
      agent.current = next;
    },
    onProjects: (rows) => events.projects.push(rows),
    onSelection: (id) => events.selection.push(id),
    onReset: () => {
      events.resets += 1;
    },
    onPage: (rows, info) => events.pages.push({ rows, info }),
    onHasMore: () => undefined,
    onMoreError: () => undefined,
    onProjectGone: (project) => events.gone.push(project),
    onError: () => undefined,
  });
  return { scope, calls, events, upcoming };
}

/**
 * The two halves of the store's agent filter, in the same order production runs
 * them: `selectSessionAgentFilter` writes the pick for **the machine in force**
 * and then asks the scope to apply it; a cold start reads the machine's own key
 * back through `readAgentPick` (validated by `restoredAgentFilter`).
 */
async function pickAgent(scope, { server, storage }, agentId) {
  await writeAgentPick(storage, server.current, agentId);
  return scope.selectAgent(agentId);
}

/**
 * A cold start's restore: read this machine's record, then apply what
 * `restoredAgentFilter(catalogue, …)` resolves it to.
 */
const restoreAgent = async ({ server, agent, storage }, catalogue = null) => {
  const pick = await readAgentPick(storage, server.current);
  const restored = restoredAgentFilter(catalogue, pick);
  // The store's `loadAgents`: a saved pick wins; with none the catalogue's
  // built-in engine is the default it already adopted (`coreAgentId`).
  agent.current = restored ? restored.agent : catalogue ? coreAgentId(catalogue) : null;
  return { pick, restored, agent: agent.current };
};

const ROWS = [
  { id: 'p1', path: '/Users/jerry/a', name: 'A', sessions: ['s1'] },
  { id: 'p2', path: '/Users/jerry/b', name: 'B', sessions: ['s2'] },
];

/** The stock daemon's catalogue: built-in `nini` + one ACP agent. */
const CATALOGUE = parseAgents({
  items: [
    { id: 'nini', name: 'Nini', transport: 'core', default: true },
    { id: 'opencode', name: 'OpenCode', transport: 'stdio' },
  ],
  default: 'nini',
});

/* ---------------------------------------------------------------- key shape */

test('键名：项目 v2 / agent v1 都带 serverId 后缀，空白 id 没有键', () => {
  assert.equal(PROJECT_SCOPE_STORAGE_PREFIX, 'nini.projects.v2.');
  assert.equal(AGENT_SCOPE_STORAGE_PREFIX, 'nini.agent.v1.');
  assert.equal(LEGACY_PROJECT_SCOPE_STORAGE_KEY, 'nini.projects.v1');

  assert.equal(projectScopeStorageKey('srv-a'), 'nini.projects.v2.srv-a');
  assert.equal(agentScopeStorageKey('srv-a'), 'nini.agent.v1.srv-a');
  // Trimmed: a stray newline from a hand-edited value must not make a new key.
  assert.equal(projectScopeStorageKey(' srv-a '), 'nini.projects.v2.srv-a');
  for (const blank of [null, undefined, '', '   ', 42]) {
    assert.equal(projectScopeStorageKey(blank), null, `no key for ${JSON.stringify(blank)}`);
    assert.equal(agentScopeStorageKey(blank), null, `no key for ${JSON.stringify(blank)}`);
  }
});

/* ----------------------------------------------- 3. no server id ⇒ no writes */

test('未连接（无 serverId）：一个键都不写——不是写了空字符串', async () => {
  const storage = memoryStorage();
  const server = { current: null };
  const { scope, calls } = harness({ server, storage, projects: ROWS });

  await scope.start();
  await scope.select('p1');
  await scope.selectAgent('opencode');

  assert.equal(storage.map.size, 0, 'no key exists at all');
  assert.deepEqual(storage.writes, [], 'and not one write was attempted');
  // The pick still works in memory for this session — it just is not persisted.
  assert.equal(scope.selectedId, 'p1');
  assert.equal(calls.pages.at(-1).project, 'p1');

  // The pure writers have the same rule (the store calls them directly).
  await writeProjectPick(storage, null, 'p1');
  await writeProjectPick(storage, '', 'p1');
  await writeAgentPick(storage, '   ', 'nini');
  assert.deepEqual(storage.writes, [], 'a blank id can never name a key');
  assert.equal(await readProjectPick(storage, null), null);
  assert.deepEqual(await readAgentPick(storage, ''), { saved: false, agent: null });

  // And nothing was migrated either: the legacy global key is not ours to touch
  // without a machine to attribute it to.
  storage.map.set(LEGACY_PROJECT_SCOPE_STORAGE_KEY, JSON.stringify({ project: 'p1' }));
  assert.equal(await migrateLegacyProjectScope(storage, null), 'deferred');
  assert.equal(await migrateLegacyProjectScope(storage, ''), 'deferred');
  assert.deepEqual(storage.writes, [], 'the legacy key is left for the next launch');
  assert.equal(
    storage.map.get(LEGACY_PROJECT_SCOPE_STORAGE_KEY),
    JSON.stringify({ project: 'p1' }),
    'dropping it here would lose the pick',
  );
});

/* ------------------------------------------------ 2. the legacy key, once */

test('旧键迁移：只能发生一次——第二次启动一个字节都不写', async () => {
  const storage = memoryStorage({
    [LEGACY_PROJECT_SCOPE_STORAGE_KEY]: JSON.stringify({ project: 'p1' }),
  });

  // First launch: the pick moves to the machine we authenticated against last.
  const first = await migrateLegacyProjectScope(storage, 'srv-a');
  assert.equal(first, 'migrated');
  assert.equal(storage.map.get('nini.projects.v2.srv-a'), JSON.stringify({ project: 'p1' }));
  assert.equal(storage.map.has(LEGACY_PROJECT_SCOPE_STORAGE_KEY), false, 'the old key is gone');
  assert.deepEqual(
    storage.writes.map((entry) => `${entry.op}:${entry.key}`),
    ['set:nini.projects.v2.srv-a', `remove:${LEGACY_PROJECT_SCOPE_STORAGE_KEY}`],
  );

  // Every later launch is a **no-op**: no set, no remove. (Not "no throw".)
  storage.writes.length = 0;
  assert.equal(await migrateLegacyProjectScope(storage, 'srv-a'), 'none');
  assert.equal(await migrateLegacyProjectScope(storage, 'srv-b'), 'none');
  assert.deepEqual(storage.writes, [], 'the second migration writes nothing at all');
  assert.equal(storage.map.has('nini.projects.v2.srv-b'), false, 'and invents no other key');
});

test('旧键迁移：目标机器已有自己的选择 ⇒ 不覆盖，只删旧键', async () => {
  const storage = memoryStorage({
    [LEGACY_PROJECT_SCOPE_STORAGE_KEY]: JSON.stringify({ project: 'p1' }),
    'nini.projects.v2.srv-a': JSON.stringify({ project: 'p2' }),
  });
  assert.equal(await migrateLegacyProjectScope(storage, 'srv-a'), 'merged');
  assert.equal(storage.map.get('nini.projects.v2.srv-a'), JSON.stringify({ project: 'p2' }));
  assert.equal(storage.map.has(LEGACY_PROJECT_SCOPE_STORAGE_KEY), false);
});

test('旧键迁移：空 / 损坏的值只删旧键，不写新键', async () => {
  // `{project:null}` and a corrupt record are both "nothing to carry over" —
  // the old key is deleted, no per-machine key is invented.
  for (const raw of [JSON.stringify({ project: null }), 'not json']) {
    const storage = memoryStorage({ [LEGACY_PROJECT_SCOPE_STORAGE_KEY]: raw });
    assert.equal(await migrateLegacyProjectScope(storage, 'srv-a'), 'dropped');
    assert.equal(storage.map.has(LEGACY_PROJECT_SCOPE_STORAGE_KEY), false);
    assert.equal(storage.map.has('nini.projects.v2.srv-a'), false);
    assert.deepEqual(
      storage.writes.map((entry) => entry.op),
      ['remove'],
    );
  }
  // An empty stored string is "no legacy key": not even read as a record.
  const blank = memoryStorage({ [LEGACY_PROJECT_SCOPE_STORAGE_KEY]: '' });
  assert.equal(await migrateLegacyProjectScope(blank, 'srv-a'), 'none');
  assert.deepEqual(blank.writes, []);
});

test('一次启动的完整顺序：迁移 → 读到该机器的选择 → 首页就带上它', async () => {
  const storage = memoryStorage({
    [LEGACY_PROJECT_SCOPE_STORAGE_KEY]: JSON.stringify({ project: 'p1' }),
  });
  const server = { current: 'srv-a' };
  const first = harness({ server, storage, projects: ROWS, pages: [page([session('s1')])] });
  await first.scope.start();
  assert.equal(first.scope.selectedId, 'p1');
  assert.deepEqual(first.calls.pages.at(-1), {
    limit: 30,
    before: null,
    project: 'p1',
    fresh: false,
  });
  assert.equal(first.events.resets, 0, 'restoring a pick on the first page is not a reset');

  // Second launch, same machine: the legacy key is gone ⇒ zero writes.
  storage.writes.length = 0;
  const second = harness({
    server,
    storage,
    projects: ROWS,
    pages: [page([session('s1')])],
  });
  await second.scope.start();
  assert.equal(second.scope.selectedId, 'p1');
  assert.deepEqual(storage.writes, [], 'nothing is migrated (or rewritten) a second time');
});

/* ------------------------------------------------- 1. two machines, A → B → A */

test('两台机器交替：各恢复各的项目与 agent，互不覆盖', async () => {
  const storage = memoryStorage();
  const server = { current: 'srv-a' };
  const agent = { current: null };

  // --- machine A: a user picks project p1 + agent opencode.
  const a1 = harness({
    server,
    agent,
    storage,
    projects: ROWS,
    pages: [page([]), page([session('s1')])],
  });
  await a1.scope.start();
  await a1.scope.select('p1');
  await pickAgent(a1.scope, { server, agent, storage }, 'opencode');
  assert.equal(a1.scope.selectedId, 'p1');
  assert.equal(agent.current, 'opencode');
  assert.equal(storage.map.get('nini.projects.v2.srv-a'), JSON.stringify({ project: 'p1' }));
  assert.equal(storage.map.get('nini.agent.v1.srv-a'), JSON.stringify({ agent: 'opencode' }));

  // --- switch to machine B (disconnect + connect): only p2 exists there, and
  // its saved agent is 所有 agent (`null`).
  server.current = 'srv-b';
  await restoreAgent({ server, agent, storage }, CATALOGUE);
  const b1 = harness({
    server,
    agent,
    storage,
    projects: ROWS,
    pages: [page([]), page([session('s2')])],
  });
  await b1.scope.start();
  assert.equal(b1.scope.selectedId, null, "machine A's pick is not in force on B");
  // B has saved nothing, so it opens on its own default (the built-in engine) —
  // A's agent is nowhere in the request either.
  assert.deepEqual(b1.calls.pages[0], {
    limit: 30,
    before: null,
    project: null,
    agent: 'nini',
    fresh: false,
  });
  await b1.scope.select('p2');
  await pickAgent(b1.scope, { server, agent, storage }, null);
  assert.equal(storage.map.get('nini.projects.v2.srv-b'), JSON.stringify({ project: 'p2' }));
  assert.equal(storage.map.get('nini.agent.v1.srv-b'), JSON.stringify({ agent: null }));
  assert.equal(
    storage.map.get('nini.projects.v2.srv-a'),
    JSON.stringify({ project: 'p1' }),
    "B's switch did not touch A's row",
  );
  assert.equal(storage.map.get('nini.agent.v1.srv-a'), JSON.stringify({ agent: 'opencode' }));

  // --- back to A: exactly p1 + opencode, restored, first page already scoped.
  server.current = 'srv-a';
  assert.equal((await restoreAgent({ server, agent, storage }, CATALOGUE)).agent, 'opencode');
  const a2 = harness({
    server,
    agent,
    storage,
    projects: ROWS,
    pages: [page([session('s1')])],
  });
  await a2.scope.start();
  assert.equal(a2.scope.selectedId, 'p1');
  assert.equal(agent.current, 'opencode');
  assert.deepEqual(a2.calls.pages.at(-1), {
    limit: 30,
    before: null,
    project: 'p1',
    agent: 'opencode',
    fresh: false,
  });
  assert.equal(a2.events.resets, 0, 'the cold start paints one scoped page, no reset');

  // --- and back to B once more: still its own pair, not A's.
  server.current = 'srv-b';
  {
    const { pick, restored, agent: restoredAgent } = await restoreAgent(
      { server, agent, storage },
      CATALOGUE,
    );
    assert.deepEqual(pick, { saved: true, agent: null }, 'B did save a choice — 所有 agent');
    assert.deepEqual(restored, { agent: null, fallenBack: false });
    assert.equal(restoredAgent, null, 'and 所有 agent is what comes back, not the core default');
  }
  assert.deepEqual(
    restoredAgentFilter(CATALOGUE, { saved: true, agent: null }),
    { agent: null, fallenBack: false },
    'a saved 所有 agent is never "fixed" to the core engine',
  );
  const b2 = harness({ server, agent, storage, projects: ROWS, pages: [page([session('s2')])] });
  await b2.scope.start();
  assert.equal(b2.scope.selectedId, 'p2');
  assert.deepEqual(b2.calls.pages.at(-1), {
    limit: 30,
    before: null,
    project: 'p2',
    fresh: false,
  });
});

/* ------------------------------- 4a. the pick is not in this machine's list */

test("项目不在这台机器的目录里：丢弃、提示一次、请求不带它（也不带别台机器的）", async () => {
  const storage = memoryStorage();
  // A pick that was made on machine A…
  await writeProjectPick(storage, 'srv-a', 'p1');
  // …must never reach machine B, which does not list it.
  const server = { current: 'srv-b' };
  const harnessB = harness({
    server,
    storage,
    projects: [{ id: 'p9', path: '/Users/jerry/b', name: 'B', sessions: [] }],
    pages: [page([]), page([])],
  });
  await harnessB.scope.start();
  assert.equal(harnessB.scope.selectedId, null, 'no cross-machine id in force');
  assert.equal(harnessB.calls.pages.at(-1).project, null, 'and none on the wire');
  assert.deepEqual(harnessB.events.gone, [], "machine A's row is not gone on B — it is absent");

  // Now the same machine, a pick whose project was deleted elsewhere.
  await writeProjectPick(storage, 'srv-b', 'p1');
  const harnessB2 = harness({
    server,
    storage,
    projects: [{ id: 'p9', path: '/Users/jerry/b', name: 'B', sessions: [] }],
    pages: [page([]), page([])],
  });
  const { scope, events, calls } = harnessB2;
  await scope.start();
  assert.equal(scope.selectedId, null, 'the pick is dropped on restore');
  assert.deepEqual(events.gone, [{ id: 'p1', name: 'p1' }], 'told once');
  assert.equal(calls.pages.at(-1).project, null, 'the first page is 全部项目');
  assert.equal(
    JSON.parse(storage.map.get('nini.projects.v2.srv-b')).project,
    null,
    'and the dead id is erased from this machine',
  );

  // Restarting with the erased pick does not toast again.
  const third = harness({
    server,
    storage,
    projects: [{ id: 'p9', path: '/Users/jerry/b', name: 'B', sessions: [] }],
    pages: [page([])],
  });
  await third.scope.start();
  assert.deepEqual(third.events.gone, [], 'the notice is not re-shown on the next launch');
});

test('目录读取失败 ≠ 项目不存在：网络抖动不能悄悄清掉用户的选择', async () => {
  const storage = memoryStorage();
  await writeProjectPick(storage, 'srv-a', 'p1');
  const { scope, events, calls } = harness({
    server: { current: 'srv-a' },
    storage,
    projects: new Error('boom'),
    pages: [page([])],
  });
  await scope.start();
  assert.equal(scope.selectedId, 'p1', 'the pick survives an unreadable catalogue');
  assert.deepEqual(events.gone, [], 'and no "gone" notice for a failed read');
  assert.equal(calls.pages.at(-1).project, 'p1');
  assert.equal(storage.map.get('nini.projects.v2.srv-a'), JSON.stringify({ project: 'p1' }));
});

/* ------------------------------ 4b. an agent that left the catalogue */


test('agent 不在目录里：回退内置引擎（core），别的机器的 id 不进请求', () => {
  assert.equal(coreAgentId(CATALOGUE), 'nini');
  // A saved id from this machine's own catalogue is restored as is.
  assert.deepEqual(restoredAgentFilter(CATALOGUE, { saved: true, agent: 'opencode' }), {
    agent: 'opencode',
    fallenBack: false,
  });
  // An id that is not in it (another machine's agent, or a removed one) never
  // survives: the built-in engine is the fallback the card names.
  assert.deepEqual(restoredAgentFilter(CATALOGUE, { saved: true, agent: 'ghost' }), {
    agent: 'nini',
    fallenBack: true,
  });
  // Nothing saved ⇒ nothing restored (the catalogue default is not a "pick")…
  assert.equal(restoredAgentFilter(CATALOGUE, null), null);
  assert.equal(restoredAgentFilter(CATALOGUE, { saved: false, agent: null }), null);
  // …but a **saved** 所有 agent is a real choice and stays null.
  assert.deepEqual(restoredAgentFilter(CATALOGUE, { saved: true, agent: null }), {
    agent: null,
    fallenBack: false,
  });
  // A catalogue with no core row falls back to 所有 agent, never to a ghost id.
  const noCore = parseAgents({ items: [{ id: 'opencode', transport: 'stdio' }] });
  assert.deepEqual(restoredAgentFilter(noCore, { saved: true, agent: 'ghost' }), {
    agent: null,
    fallenBack: true,
  });
  // No catalogue at all (single-agent daemon) ⇒ nothing to restore against.
  assert.deepEqual(restoredAgentFilter(null, { saved: true, agent: 'ghost' }), {
    agent: null,
    fallenBack: true,
  });
});

test('agent 缓存按机器：A 的 opencode 不会被当成 B 的选择读出来', async () => {
  const storage = memoryStorage();
  await writeAgentPick(storage, 'srv-a', 'opencode');
  assert.deepEqual(await readAgentPick(storage, 'srv-a'), { saved: true, agent: 'opencode' });
  assert.deepEqual(
    await readAgentPick(storage, 'srv-b'),
    { saved: false, agent: null },
    'B has no record of its own — that is not "B chose 所有 agent"',
  );
  await writeAgentPick(storage, 'srv-b', 'nini');
  assert.deepEqual(
    await readAgentPick(storage, 'srv-a'),
    { saved: true, agent: 'opencode' },
    "B's pick did not overwrite A's",
  );
});

/* ------------------------------------------------ T996: server_id changes */

test('T996: machine identity comes from /api/info (server_id + user_id + workspace), blank id is null', () => {
  assert.equal(
    typeof MACHINE_SCOPE_META_KEY === 'string' && MACHINE_SCOPE_META_KEY.length > 0,
    true,
    'the meta key must exist',
  );
  const full = machineScopeIdentity({
    server_id: '  srv-a  ',
    user_id: ' u_123 ',
    workspace: ' /Users/jerry/work ',
  });
  assert.deepEqual(full, {
    serverId: 'srv-a',
    userId: 'u_123',
    workspace: '/Users/jerry/work',
  });
  // No server_id ⇒ no machine identity at all (never a key with an empty suffix).
  assert.equal(machineScopeIdentity({ server_id: '   ', user_id: 'u_1', workspace: '/w' }), null);
  assert.equal(machineScopeIdentity({ user_id: 'u_1', workspace: '/w' }), null);
  assert.equal(machineScopeIdentity(null), null);
  // A daemon too old to report user_id still has a server_id; the identity is
  // recorded (the signature is just not strong enough to re-key on).
  assert.deepEqual(machineScopeIdentity({ server_id: 'srv-a' }), {
    serverId: 'srv-a',
    userId: '',
    workspace: '',
  });
});

test('T996: the same daemon with a new server_id re-keys its picks ONCE, the next launch writes nothing', async () => {
  const OLD = 'srv-old';
  const NEW = 'srv-new';
  const signature = { userId: 'u_123', workspace: '/Users/jerry/work' };
  const storage = memoryStorage({
    [MACHINE_SCOPE_META_KEY]: JSON.stringify({ serverId: OLD, ...signature }),
    [`nini.projects.v2.${OLD}`]: JSON.stringify({ project: 'p1' }),
    [`nini.agent.v1.${OLD}`]: JSON.stringify({ agent: 'opencode' }),
    // A different machine's key must survive untouched.
    'nini.projects.v2.srv-other': JSON.stringify({ project: 'p9' }),
  });
  const current = { serverId: NEW, ...signature };

  assert.equal(await rekeyMachineScope(storage, current), 'rekeyed');
  assert.equal(storage.map.get(`nini.projects.v2.${NEW}`), JSON.stringify({ project: 'p1' }));
  assert.equal(storage.map.get(`nini.agent.v1.${NEW}`), JSON.stringify({ agent: 'opencode' }));
  assert.equal(storage.map.has(`nini.projects.v2.${OLD}`), false, 'the old key is gone');
  assert.equal(storage.map.has(`nini.agent.v1.${OLD}`), false, 'the old agent key is gone');
  assert.equal(
    storage.map.get('nini.projects.v2.srv-other'),
    JSON.stringify({ project: 'p9' }),
    "another machine's pick is not ours to touch",
  );
  assert.deepEqual(JSON.parse(storage.map.get(MACHINE_SCOPE_META_KEY)), current);

  // Second launch on the same new id: no writes at all (not merely "no throw").
  storage.writes.length = 0;
  assert.equal(await rekeyMachineScope(storage, current), 'none');
  assert.equal(await rekeyMachineScope(storage, current), 'none');
  assert.deepEqual(storage.writes, [], 're-key can happen only once');
  assert.equal(storage.map.has(`nini.projects.v2.${OLD}`), false, 'the old key is not resurrected');
});

test('T996: a DIFFERENT machine (different user_id or workspace) is never re-keyed onto the current id', async () => {
  for (const changed of [
    { userId: 'u_other', workspace: '/Users/jerry/work' },
    { userId: 'u_123', workspace: '/Users/other/work' },
  ]) {
    const storage = memoryStorage({
      [MACHINE_SCOPE_META_KEY]: JSON.stringify({
        serverId: 'srv-old',
        userId: 'u_123',
        workspace: '/Users/jerry/work',
      }),
      'nini.projects.v2.srv-old': JSON.stringify({ project: 'p-old' }),
      'nini.agent.v1.srv-old': JSON.stringify({ agent: 'opencode' }),
    });
    const current = { serverId: 'srv-new', ...changed };
    assert.equal(await rekeyMachineScope(storage, current), 'meta-written');
    assert.equal(
      storage.map.get('nini.projects.v2.srv-new'),
      undefined,
      'no project pick was copied from another machine',
    );
    assert.equal(storage.map.get('nini.agent.v1.srv-new'), undefined);
    assert.equal(
      storage.map.get('nini.projects.v2.srv-old'),
      JSON.stringify({ project: 'p-old' }),
      "the other machine's pick is kept for when it reconnects",
    );
    assert.deepEqual(JSON.parse(storage.map.get(MACHINE_SCOPE_META_KEY)), current);

    // The next launch is a no-op again.
    storage.writes.length = 0;
    assert.equal(await rekeyMachineScope(storage, current), 'none');
    assert.deepEqual(storage.writes, []);
  }
});

test('T996: an old daemon without user_id/workspace never re-keys (no proof it is the same machine)', async () => {
  const storage = memoryStorage({
    [MACHINE_SCOPE_META_KEY]: JSON.stringify({ serverId: 'srv-old', userId: '', workspace: '' }),
    'nini.projects.v2.srv-old': JSON.stringify({ project: 'p1' }),
  });
  const current = machineScopeIdentity({ server_id: 'srv-new' });
  assert.equal(await rekeyMachineScope(storage, current), 'meta-written');
  assert.equal(storage.map.has('nini.projects.v2.srv-new'), false);
  assert.equal(storage.map.get('nini.projects.v2.srv-old'), JSON.stringify({ project: 'p1' }));
});

test('T996: no server id writes nothing; a first connect only records the meta once', async () => {
  const storage = memoryStorage({ 'nini.projects.v2.srv-other': JSON.stringify({ project: 'p9' }) });
  assert.equal(await rekeyMachineScope(storage, null), 'deferred');
  assert.equal(await rekeyMachineScope(storage, { serverId: '   ', userId: 'u', workspace: '/w' }), 'deferred');
  assert.deepEqual(storage.writes, [], 'blank id: zero writes');

  const current = { serverId: 'srv-a', userId: 'u_1', workspace: '/w' };
  assert.equal(await rekeyMachineScope(storage, current), 'meta-written');
  assert.deepEqual(JSON.parse(storage.map.get(MACHINE_SCOPE_META_KEY)), current);
  assert.equal(
    storage.map.get('nini.projects.v2.srv-other'),
    JSON.stringify({ project: 'p9' }),
    'first connect did not clear another machine',
  );
  storage.writes.length = 0;
  assert.equal(await rekeyMachineScope(storage, current), 'none');
  assert.deepEqual(storage.writes, []);
});

test('T996: the store wires the re-key before the catalogue/project reads', () => {
  const store = readStore();
  assert.match(store, /rekeyMachineScope\(projectScopeStorage,/);
  assert.match(store, /machineScopeIdentity\(info\)/);
  const info = store.slice(store.indexOf('const loadModelInfo = useCallback('));
  const rekeyAt = info.indexOf('rekeyMachineScope(projectScopeStorage');
  const agentsRead = info.indexOf('await loadAgents()');
  const scopeStart = info.indexOf('projectScopeRef.current?.start()');
  assert.ok(rekeyAt > 0, 'loadModelInfo must call rekeyMachineScope');
  assert.ok(rekeyAt < agentsRead, 're-key before the agent pick is read');
  assert.ok(rekeyAt < scopeStart, 're-key before the project scope restores its pick');
  // `machine_id` (the relay address-book key) is not the carrier for these
  // per-daemon picks: it is absent in direct mode and names the relay route.
  const scopeBlock = store.slice(
    store.indexOf('projectScopeRef.current = createProjectScope({'),
    store.indexOf('onProjectGone:', store.indexOf('projectScopeRef.current = createProjectScope({')),
  );
  assert.doesNotMatch(scopeBlock, /machine_id|machineId/);
});

test('T999: a restored pick gone by id says it was a removed project, not 「p_xxx 已不存在」', () => {
  // `dropUnknownPicked` only knows the id (the name lived in a catalogue the
  // machine no longer lists), so the payload keeps `name === id`. The store
  // must pick the id-fallback copy for that case instead of printing the raw
  // id inside the friendly 「项目「{name}」」 sentence — and the name path keeps
  // its existing copy.
  const store = readStore();
  const block = store.slice(
    store.indexOf('onProjectGone: (project) =>'),
    store.indexOf('onError: (error) =>', store.indexOf('onProjectGone: (project) =>')),
  );
  assert.ok(block.length > 0, 'onProjectGone wiring must be found');
  assert.match(block, /project\.name === project\.id/);
  assert.match(block, /mobile\.projects\.goneUnknown/);
  assert.match(block, /mobile\.projects\.gone'/);
  // The new copy exists in both languages, interpolates the id, and tells the
  // user this was a stale saved pick (not something they just tapped).
  const cjk = /[\u4e00-\u9fff]/;
  const entry = MESSAGES['mobile.projects.goneUnknown'];
  assert.ok(entry, 'missing mobile.projects.goneUnknown');
  assert.ok(entry.zh.trim().length > 0 && entry.en.trim().length > 0);
  assert.equal(cjk.test(entry.en), false, `en has CJK: ${entry.en}`);
  setLang('zh');
  const zh = t('mobile.projects.goneUnknown', { id: 'p_abc123' });
  assert.match(zh, /p_abc123/);
  assert.match(zh, /已移除|移除/);
  assert.match(zh, /全部项目/);
  setLang('en');
  const en = t('mobile.projects.goneUnknown', { id: 'p_abc123' });
  assert.match(en, /p_abc123/);
  assert.match(en, /removed/i);
  assert.match(en, /all projects/i);
  setLang(null);

  // The known-name copy still exists and keeps its meaning.
  setLang('zh');
  assert.match(t('mobile.projects.gone', { name: 'Nini' }), /Nini/);
  setLang(null);
});

/* ------------------------------------------------------------------ T999 */

test('T999: the scope still hands back only id+name (storage schema unchanged)', async () => {
  // Option B chosen: no `{project, name}` storage migration. The event shape
  // and the stored key value are the same as T756.
  const storage = memoryStorage();
  await writeProjectPick(storage, 'srv-a', 'p1');
  assert.equal(storage.map.get('nini.projects.v2.srv-a'), JSON.stringify({ project: 'p1' }));
  const harnessA = harness({
    server: { current: 'srv-a' },
    storage,
    projects: [{ id: 'p9', path: '/Users/jerry/b', name: 'B', sessions: [] }],
    pages: [page([])],
  });
  await harnessA.scope.start();
  assert.deepEqual(harnessA.events.gone, [{ id: 'p1', name: 'p1' }]);
});

/* -------------------------------------- 5. the wiring (source-level facts) */

/**
 * The pure module cannot prove *when* the store keys a write, and the two
 * mistakes this card is about are timing/attribution mistakes. These assertions
 * pin the four lines that make it hold.
 */
test('接线：server_id 在目录与项目读取之前落定，断开即清空', () => {
  const store = readStore();
  const info = store.slice(store.indexOf('const loadModelInfo = useCallback('));
  const stamp = info.indexOf('serverIdRef.current =');
  const agentsRead = info.indexOf('await loadAgents()');
  const scopeStart = info.indexOf('projectScopeRef.current?.start()');
  assert.ok(stamp > 0, 'loadModelInfo stamps the machine id');
  assert.match(
    info.slice(stamp, stamp + 160),
    /info\.server_id[\s\S]*trim\(\)/,
    'from `/api/info.server_id` (the frame may still be in flight)',
  );
  assert.ok(stamp < agentsRead, 'stamped before the agent catalogue is read');
  assert.ok(stamp < scopeStart, 'and before the project scope restores its pick');

  // A disconnect is "no machine": the next write must not be attributed to the
  // daemon that just went away.
  const teardown = store.slice(
    store.indexOf('const tearDown = useCallback('),
    store.indexOf('const loadAgents = useCallback('),
  );
  assert.match(teardown, /serverIdRef\.current = null;/);

  // The scope reads it per call (a machine switch reuses the same object) and
  // the legacy migration reads the **launch snapshot** of the persisted anchor
  // (T997: never the live ref, which `server.hello` moves during this launch).
  assert.match(store, /serverId: \(\) => serverIdRef\.current,/);
  assert.match(store, /lastServerId: \(\) => launchAnchorRef\.current \?\? null,/);

  // A user pick is written for the machine in force at that moment.
  const pick = store.slice(
    store.indexOf('const selectSessionAgentFilter = useCallback('),
    store.indexOf('[agents],', store.indexOf('const selectSessionAgentFilter = useCallback(')),
  );
  assert.match(pick, /writeAgentPick\(projectScopeStorage, serverIdRef\.current, next\)/);
});

test('接线：agent 的恢复走目录校验，回退值写回磁盘（下次不再试死 id）', () => {
  const store = readStore();
  const block = store.slice(
    store.indexOf('const loadAgents = useCallback('),
    store.indexOf('}, [setSessionAgentFilterValue]);', store.indexOf('const loadAgents')),
  );
  assert.match(block, /readAgentPick\(projectScopeStorage, serverIdRef\.current\)/);
  assert.match(block, /restoredAgentFilter\(catalogue, saved\)/);
  // T840: the self-heal only applies where the pick can go on the wire — a
  // single-profile daemon lands on 所有 agent (no `?agent=`), so there is no
  // fallback to record.
  assert.match(block, /if \(multi && restored\?\.fallenBack\)/);
  assert.match(block, /writeAgentPick\(projectScopeStorage, serverIdRef\.current, next\)/);
  // The adopted value is the validated one — never the raw saved id.
  assert.match(block, /adoptAgentFilter\(next\)/);
  assert.doesNotMatch(block, /adoptAgentFilter\(saved/);
});

/* -------------------------------------------------------------------------- *
 * T997 — the legacy migration must be pinned to the **launch** anchor.
 *
 * The race: the global pick belonged to machine A (the persisted boot anchor
 * `nini.local.boot.v1`). This launch immediately connects to machine B, and
 * `server.hello` moves the live anchor to B. If the migration reads the live
 * anchor (or the currently connected `server_id`) it writes A's choice under
 * B's key — the wrong machine. The target is the anchor as it was at launch.
 * ------------------------------------------------------------------------- */

test('T997: 迁移目标是启动时的 anchor 快照，而不是本次 hello 后的当前机器', () => {
  // Pure precedence: launch anchor first, current daemon only as a fallback.
  assert.equal(
    legacyMigrationTarget({ launchAnchorServerId: 'srv-a', currentServerId: 'srv-b' }),
    'srv-a',
  );
  assert.equal(legacyMigrationTarget({ launchAnchorServerId: '  ', currentServerId: 'srv-b' }), 'srv-b');
  assert.equal(legacyMigrationTarget({ launchAnchorServerId: null, currentServerId: '  ' }), null);
  assert.equal(legacyMigrationTarget({}), null);
});

test('T997: 启动 anchor=A、随后 hello=B → 旧键落在 A，B 一个字节都没有', async () => {
  const storage = memoryStorage({
    [LEGACY_PROJECT_SCOPE_STORAGE_KEY]: JSON.stringify({ project: 'p1' }),
  });
  // The store's `lastServerId` is the launch snapshot (A) while `serverId` is
  // the daemon that just answered `/api/info` (B) — the exact race shape.
  const scope = harness({
    server: { current: 'srv-b' },
    lastServerId: 'srv-a',
    storage,
    projects: ROWS,
    pages: [page([session('s1')])],
  });
  await scope.scope.start();
  assert.equal(storage.map.get('nini.projects.v2.srv-a'), JSON.stringify({ project: 'p1' }));
  assert.equal(storage.map.has('nini.projects.v2.srv-b'), false, "A's pick is not attributed to B");
  assert.equal(storage.map.has(LEGACY_PROJECT_SCOPE_STORAGE_KEY), false, 'the legacy key is gone');
  // The list on B is not filtered by A's project id.
  assert.equal(scope.scope.selectedId, null);
  assert.deepEqual(scope.calls.pages.at(-1), { limit: 30, before: null, project: null, fresh: false });
});

test('T997: 接线——launchAnchorRef 在 hello 能改写之前固化，且与 live anchor 分开', () => {
  const store = readStore();
  // The ref exists and is captured from the persisted anchor once at launch.
  assert.match(store, /const launchAnchorRef = useRef<string \| null \| undefined>\(undefined\);/);
  assert.match(store, /launchAnchorRef\.current = stored/);
  // The early-return that protects the live anchor from a late read must not
  // skip the launch snapshot: the assignment sits before that return.
  const readEffect = store.slice(
    store.indexOf('T700 — read the persisted anchor once'),
    store.indexOf('T700 — persist the anchor whenever hello'),
  );
  const snapshotAt = readEffect.indexOf('launchAnchorRef.current = stored');
  const helloGuardAt = readEffect.indexOf('if (bootAnchorRef.current) return;');
  assert.ok(snapshotAt > 0, 'the launch snapshot is captured in the boot read effect');
  assert.ok(helloGuardAt > snapshotAt, 'captured before the hello-won-race early return');
  // The boot connection effect waits for the persisted anchor itself before
  // dialling, so a fast `/api/info` cannot reach the migration without it.
  const bootEffect = store.slice(
    store.indexOf('/* boot: restore the last connection and reconnect */'),
  );
  const bootSnapshot = bootEffect.indexOf('launchAnchorRef.current = stored');
  const bootConnect = bootEffect.indexOf('await connect(bootPlan.config');
  assert.ok(bootSnapshot > 0, 'the boot effect snapshots the persisted anchor before dialling');
  assert.ok(bootSnapshot < bootConnect, 'snapshot precedes connect');
  // The live anchor is still what hello moves (`bootAnchorRef`), never the snapshot.
  assert.match(store, /const next = nextPersistedAnchor\(bootAnchorRef\.current, helloServerId\);/);
  // And the scope's migration target reads the snapshot (`lastMachine`) first,
  // falling back to the connected daemon only through the pure helper.
  const projectsSource = readFileSync(path.join(srcDir, 'sessions', 'projects.ts'), 'utf8');
  assert.match(
    projectsSource,
    /migrateLegacyProjectScope\(\s*deps\.storage,\s*legacyMigrationTarget\(\{\s*launchAnchorServerId: lastMachine\(\),\s*currentServerId: machine\(\) \}\),\s*\)/,
  );
});
