#!/usr/bin/env node
/**
 * 会话列表冷启动：本地 seed 按 agent 取、目录落地不清空、网络页原地合并（T754）。
 *
 *   node apps/mobile/scripts/session-list-cold-start.test.mjs
 *
 * 用户逐帧看到的问题：「空列表 → 内容 → 又空 → 加载最新内容」。
 *
 * 这里钉住的是**修完之后**那条链的每一环，全部可复算：
 *
 *   1. 本地读按 agent 过滤（`api/session-agent.ts` 的规则 = 守护进程 `?agent=`）；
 *   2. seed 效果等目录落地再读（多 agent 才等；单 agent / 离线立刻读，T700）；
 *   3. 目录把 agent 从 `null` 定成 core 时走 `adoptAgentFilter`，不发 reset
 *      （scope 侧的行为在 `projects.test.mjs` 的 T754 组里）；
 *   4. 过滤后的第一页把列表**收窄**（`sessions-agent-scope`），不是整表清空；
 *   5. 平滑更新只对结构性变化触发（`store/smooth.ts` + `layout/smooth.ts`），
 *      首帧不动画，流式 delta 不动画。
 *
 * `src/store/reducer.ts` 有真实依赖（i18n / steers / pin…），所以像 `session-pin`
 * 那样编译一份到临时目录再 require；判据函数本身是纯的，直接 import 也行——
 * 但为了让 reducer 的 `sessions-agent-scope` 真的跑起来，统一走 tsc。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-cold-start-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify(
    {
      compilerOptions: {
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        ignoreDeprecations: '6.0',
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
      },
      files: [
        path.join(appRoot, 'src', 'api', 'session-agent.ts'),
        path.join(appRoot, 'src', 'store', 'reducer.ts'),
        path.join(appRoot, 'src', 'store', 'smooth.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

const buildRoot = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
const sdkShim = path.join(buildRoot, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkShim, { recursive: true });
writeFileSync(
  path.join(sdkShim, 'package.json'),
  JSON.stringify({
    name: '@nini/sdk-ts',
    version: '0.0.0-test',
    main: '../../../packages/nini-sdk-ts/src/index.js',
  }),
);

const require = createRequire(import.meta.url);
const { sessionBelongsToAgent } = require(
  path.join(buildRoot, 'apps/mobile/src/api/session-agent.js'),
);
const { chatReducer, initialChatState } = require(
  path.join(buildRoot, 'apps/mobile/src/store/reducer.js'),
);
const { animatesLayout } = require(path.join(buildRoot, 'apps/mobile/src/store/smooth.js'));

const smoothPure = await import(
  pathToFileURL(path.join(appRoot, 'src', 'layout', 'smooth.ts')).href
);
const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const storeSource = read('src/store/StoreProvider.tsx');
const indexSource = read('index.ts');
const packageJson = JSON.parse(read('package.json'));

const session = (id, agent, updated_at = '2026-12-07T10:00:00Z') => ({
  id,
  title: id,
  status: 'idle',
  created_at: '2026-12-07T09:00:00Z',
  updated_at,
  ...(agent === undefined ? {} : { agent }),
});

/* ----------------------------------------- 1. 一行属于哪个 agent（唯一规则） */

test('agent 判定：写了 agent 要相等，没写的不算（与守护进程 ?agent= 同一条规则）', () => {
  assert.equal(sessionBelongsToAgent({ agent: 'nini' }, 'nini'), true);
  assert.equal(sessionBelongsToAgent({ agent: 'opencode' }, 'nini'), false);
  // 本地文档也可能是列名 agent_id（两个写法都能认）。
  assert.equal(sessionBelongsToAgent({ agent_id: 'nini' }, 'nini'), true);
  // 没写 agent ⇒ 无法证明 ⇒ 不算（守护进程同样不返回它）。
  assert.equal(sessionBelongsToAgent({}, 'nini'), false);
  assert.equal(sessionBelongsToAgent({ agent: '' }, 'nini'), false);
  // 空筛选 = 没有筛选：方向选「宁可多留」，拼错的 scope 不能让列表整片消失。
  assert.equal(sessionBelongsToAgent({ agent: 'opencode' }, ''), true);
});

/* ------------------------- 2. 过滤后的第一页收窄列表（不是 sessions-reset） */

test('sessions-agent-scope：只丢掉别的 agent 的行，命中的行原地留下', () => {
  const state = {
    ...initialChatState,
    sessions: {
      'core-1': session('core-1', 'nini'),
      'acp-1': session('acp-1', 'opencode'),
      legacy: session('legacy'), // 没有 agent：无法证明，收窄时同样丢掉
    },
  };
  const next = chatReducer(state, { type: 'sessions-agent-scope', agentId: 'nini' });
  assert.deepEqual(Object.keys(next.sessions), ['core-1']);
  assert.equal(next.sessions['core-1'].agent, 'nini');

  // 没有可丢的行 ⇒ 返回同一个 state（不做无意义的重渲染）。
  const already = chatReducer(
    { ...initialChatState, sessions: { 'core-1': session('core-1', 'nini') } },
    { type: 'sessions-agent-scope', agentId: 'nini' },
  );
  assert.equal(already.sessions['core-1']?.id, 'core-1');
  const untouched = chatReducer(next, { type: 'sessions-agent-scope', agentId: 'nini' });
  assert.equal(untouched, next, 'nothing to drop ⇒ same object');

  // 合并一页仍然按 id 原地更新（不是整表替换）：A3 的「网络页按 id merge」。
  const merged = chatReducer(next, {
    type: 'sessions',
    sessions: [session('core-1', 'nini', '2026-12-08T00:00:00Z'), session('core-2', 'nini')],
  });
  assert.deepEqual(Object.keys(merged.sessions).sort(), ['core-1', 'core-2']);
  assert.equal(merged.sessions['core-1'].updated_at, '2026-12-08T00:00:00Z');
});

/* --------------------------------------------- 3. 平滑更新：只对结构变化 */

test('shouldAnimateLayout：首帧 / 空帧不动画，结构变了才动画', () => {
  assert.equal(smoothPure.shouldAnimateLayout(null, 'a'), false, '首帧直接画');
  assert.equal(smoothPure.shouldAnimateLayout('', 'a'), false, '上一帧为空 ⇒ 从无到有');
  assert.equal(smoothPure.shouldAnimateLayout('a', 'a'), false, '没变');
  assert.equal(smoothPure.shouldAnimateLayout('a', 'a\u0000b'), true, '多了一行');
  assert.equal(smoothPure.shouldAnimateLayout('a\u0000b', 'a'), true, '少了一行');
  assert.equal(smoothPure.layoutSignature(['b', 'a']), 'b\u0000a', '顺序也是结构');
});

test('animatesLayout：新行 / 新消息 = 结构变化；流式 delta 永远不是', () => {
  const state = {
    ...initialChatState,
    sessions: { s1: session('s1', 'nini') },
    messages: {
      s1: [{ id: 'm1', session: 's1', role: 'user', created_at: 'x', parts: [] }],
    },
  };
  // 列表：只有不认识的 id 才算增量。
  assert.equal(animatesLayout(state, { type: 'sessions', sessions: [session('s2', 'nini')] }), true);
  assert.equal(animatesLayout(state, { type: 'sessions', sessions: [session('s1', 'nini')] }), false);
  // 对话：一条新消息算；同一条消息再来一次不算。
  assert.equal(
    animatesLayout(state, {
      type: 'messages',
      sessionId: 's1',
      messages: [{ id: 'm2', session: 's1', role: 'assistant', created_at: 'y', parts: [] }],
    }),
    true,
  );
  assert.equal(
    animatesLayout(state, {
      type: 'messages',
      sessionId: 's1',
      messages: [{ id: 'm1', session: 's1', role: 'user', created_at: 'x', parts: [] }],
    }),
    false,
  );
  // 事件：message.created 新 id 算，已存在不算；part.delta 一定不算。
  const event = (type, data) => ({ type: 'event', event: { type, data } });
  assert.equal(
    animatesLayout(state, event('message.created', { message: { id: 'm3', session: 's1' } })),
    true,
  );
  assert.equal(
    animatesLayout(state, event('message.created', { message: { id: 'm1', session: 's1' } })),
    false,
  );
  assert.equal(
    animatesLayout(state, event('part.delta', { part_id: 'p1', message_id: 'm1', delta: 'x' })),
    false,
    '每个 token 一次 delta —— 绝不能动画',
  );
  assert.equal(animatesLayout(state, { type: 'sessions-reset' }), false);
  assert.equal(animatesLayout(state, event('turn.finished', {})), false);

  // 首帧不动画（用户最怕的那一下「闪」）：空列表 / 空正文都不淡入。
  assert.equal(
    animatesLayout(initialChatState, { type: 'sessions', sessions: [session('s1', 'nini')] }),
    false,
    'the local seed / first page paints without a fade',
  );
  assert.equal(
    animatesLayout(initialChatState, event('message.created', { message: { id: 'm1', session: 's1' } })),
    false,
    'the first message of a transcript is a first paint, not a smooth update',
  );
  assert.equal(
    animatesLayout(initialChatState, {
      type: 'snapshot',
      snapshot: { session: session('s1', 'nini'), messages: [], last_seq: 0 },
    }),
    false,
  );
});

/* ------------------------------------- 4. 接线：seed / adopt / prune / 动画 */

test('seed 效果：按当前 agent 读本地行，多 agent 目录未落地时先等', () => {
  const start = storeSource.indexOf('T754: the seed now paints');
  assert.ok(start > 0, 'the seed effect must carry the T754 note');
  const block = storeSource.slice(start, storeSource.indexOf('}, [', start));
  assert.match(
    block,
    /readLocalSessionRows\(\s*\{ layer: local\.layer, warn: localWarn \},\s*\{ agentId \},?\s*\)/,
    'the local read must carry the agent filter',
  );
  assert.match(block, /const agentId = sessionAgentFilter;/, 'the filter is the list scope other than null-free');
  assert.match(
    block,
    /if \(isMultiAgent\(capabilities\) && !catalogueSettled\) return;/,
    'a multi-agent daemon waits for /api/agents; a single-agent one (and offline) does not',
  );
  // T1409: 项目筛选原先无条件跳过本地 seed；现在只在「服务端还可能回答」
  // 时跳过（在线 / 拨号中），离线（`offline` / `error`）改用本地行填列表。
  assert.match(
    block,
    /if \(!projectFilterAllowsLocalSeed\(\{ phase, selectedProjectId \}\)\) return;/,
    'a project-filtered list seeds locally only while the connection is down (T1409)',
  );
  assert.doesNotMatch(
    block,
    /if \(selectedProjectId !== null\) return;/,
    'the unconditional project gate is gone (T1409)',
  );
  assert.match(
    block,
    /Object\.keys\(state\.sessions\)\.length > 0\) return;/,
    'one seed per scope: the network page merges over it, it is not re-seeded',
  );
});

test('目录发布默认 agent 走 adopt（不是 reset），过滤页只收窄不整表清空', () => {
  const adopt = storeSource.indexOf('projectScopeRef.current?.adoptAgentFilter');
  assert.ok(adopt > 0, 'loadAgents must adopt the catalogue default');
  const agentsBlock = storeSource.slice(
    storeSource.indexOf('const loadAgents = useCallback('),
    storeSource.indexOf('}, [setSessionAgentFilterValue]'),
  );
  assert.doesNotMatch(
    agentsBlock,
    /setSessionAgentFilterValue\(keepFilter \? current : coreAgentId\(catalogue\)\);/,
    'the default must not be published as a plain state change (that reset the list)',
  );
  // T756 kept this rule and made the fallback explicit: the value validated
  // against the catalogue (`keepFilter ? current : …`) is what gets adopted.
  // T840 added one gate on top: only a router (`agents.multi`) may default the
  // list filter — on a single-profile daemon `?agent=<core>` is a 404, so the
  // adopted value is 所有 agent (`null`).
  assert.match(
    agentsBlock,
    /const validated = keepFilter/,
    'keep the live filter while the catalogue still has it',
  );
  assert.match(
    agentsBlock,
    /const next = multi \? validated : null;/,
    'T840: only a router lands on the built-in engine; elsewhere 所有 agent',
  );
  assert.match(
    agentsBlock,
    /adoptAgentFilter\(next\)/,
    'the same value, through the scope, so the key re-bases without clearing',
  );
  assert.doesNotMatch(
    agentsBlock,
    /adoptAgentFilter\(saved/,
    'never the raw saved id — it is validated against the catalogue first',
  );

  const pageBlock = storeSource.slice(
    storeSource.indexOf('if (info.first) {'),
    storeSource.indexOf('setSessionLoadMoreError(null);', storeSource.indexOf('if (info.first) {')),
  );
  assert.match(
    pageBlock,
    /dispatch\(\{ type: 'sessions-agent-scope', agentId: agentFilter \}\)/,
    'a filtered first page narrows the rows that came from the wider page',
  );
  assert.match(pageBlock, /stateRef\.current\.sessions,/, 'the merge still starts from what is on screen');
  assert.doesNotMatch(pageBlock, /sessions-reset/, 'never a reset here');
});

test('结构性变化才调 LayoutAnimation：判据只有一处，调用点贴着 dispatch', () => {
  assert.match(
    storeSource,
    /function animateLayoutFor\(state: ChatState, action: ChatAction\): void \{\s*if \(animatesLayout\(state, action\)\) animateNextLayout\(\);/,
    'one decision function, composed from the pure `store/smooth.ts` rule',
  );
  // 每个结构性 dispatch 之前都要先告诉 LayoutAnimation（**下次**布局才过渡）。
  const sites = [...storeSource.matchAll(/dispatch\(\{ type: '(sessions|messages|snapshot|event)'/g)];
  assert.ok(sites.length >= 6, `expected the structural dispatch sites, found ${sites.length}`);
  for (const site of sites) {
    const before = storeSource.slice(Math.max(0, site.index - 320), site.index);
    assert.match(
      before,
      /animateLayoutFor\(/,
      `the dispatch at offset ${site.index} (${site[1]}) must be preceded by animateLayoutFor`,
    );
  }
  assert.match(
    storeSource,
    /import \{ animateNextLayout \} from '\.\.\/layout\/smooth-native';/,
    'the RN helper is the only LayoutAnimation call site',
  );
  assert.match(indexSource, /enableSmoothLayout\(\);/, 'iOS needs the switch before the first frame');
  assert.ok(
    indexSource.indexOf('enableSmoothLayout();') < indexSource.indexOf('registerRootComponent(App)'),
    'enable it before the app mounts',
  );
  const native = read('src/layout/smooth-native.ts');
  assert.match(native, /LayoutAnimation\.configureNext\(/, 'the platform call lives here');
  assert.match(native, /setLayoutAnimationEnabledExperimental/, 'iOS old architecture needs the flag');
  assert.match(native, /nativeFabricUIManager/, 'the New Architecture implements it natively (the flag is a no-op)');
  // 不允许为此加依赖（用户约束）：没有 reanimated / gesture-handler。
  const deps = { ...packageJson.dependencies, ...packageJson.devDependencies };
  assert.equal('react-native-reanimated' in deps, false, 'no reanimated');
  assert.equal('react-native-gesture-handler' in deps, false, 'no gesture-handler');
});
