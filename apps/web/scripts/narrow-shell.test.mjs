#!/usr/bin/env node
/**
 * 窄屏外壳（T661）—— 整屏 screen 栈 + 与 App 一致的顶栏。
 *
 *   node apps/web/scripts/narrow-shell.test.mjs
 *
 * 用户口径（0.5 定的，T661 落地）：
 *
 *   1. 窄屏（≤900px）从「会话列表」进「对话」是**整屏切换**，不是并排两栏；
 *      返回列表时列表的滚动位置还在（隐藏而非卸载）；
 *   2. 窄屏顶栏只有「在线状态点 + 连接名 + ⋯ + ⚙」，进入对话页多一个 `‹ 会话`；
 *      主题 / 语言 / 模型 / 品牌**不许**再回到顶栏；
 *   3. 底部三 tab（T659）在对话页仍常驻；
 *   4. 桌面（≥901px）一格不动：`data-narrow` 不渲染、窄屏顶栏不渲染、
 *      `.main` 的标记与改动前逐字相同。
 *
 * 这里锁住的是**纯逻辑 + 源码/CSS 契约**；真实 DOM、宽度与截图由
 * `scripts/narrow-shell.e2e.mjs` 在浏览器里验收。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const src = path.join(webDir, 'src');

const read = (relative) => readFileSync(path.join(src, relative), 'utf8');
const layoutSrc = read('components/AppLayout.tsx');
const barSrc = read('components/NarrowTopBar.tsx');
const gitFabSrc = read('components/GitFab.tsx');
const css = read('index.css');
const { MESSAGES } = await import(pathToFileURL(path.join(src, 'lib/i18n.ts')).href);

// ---------------------------------------------------------------- compile

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-narrow-shell-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(src, 'lib/narrow-shell.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    repoRoot,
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
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const require = createRequire(import.meta.url);
const shell = require(path.join(outDir, 'apps/web/src/lib/narrow-shell.js'));

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

// ------------------------------------------------------------ pure logic

test('one breakpoint for the shell, the bottom bar and the CSS', () => {
  assert.equal(shell.NARROW_SHELL_QUERY, '(max-width: 900px)');
});

test('the two screens: list ↔ chat, non-chat pages live in chat', () => {
  // 返回列表 = 换屏，不清 activeSessionId，所以同一个会话再点一次也能进（靠 onPick）。
  assert.equal(shell.screenForView('chat', 'list'), 'list');
  assert.equal(shell.screenForView('chat', 'chat'), 'chat');
  // /settings 与 /insights 复用 `.chat-col`，必须落在对话屏，否则会渲染在被藏起来
  // 的那一屏里（屏幕上什么都不发生）。
  assert.equal(shell.screenForView('settings', 'list'), 'chat');
  assert.equal(shell.screenForView('insights', 'list'), 'chat');
  assert.equal(shell.screenForView(undefined, 'list'), 'list');
});

test('chrome (top bar + bottom tabs) exists only on the three list pages', () => {
  const chrome = shell.showsNarrowChrome;
  // 三个列表页：对话（列表那一屏）/ 娱乐 / 创作。
  assert.equal(chrome('chat', 'list', 'chat'), true);
  assert.equal(chrome(undefined, 'list', 'chat'), true);
  assert.equal(chrome('chat', 'list', 'entertainment'), true);
  assert.equal(chrome('chat', 'list', 'creation'), true);
  assert.equal(chrome('chat', 'chat', 'entertainment'), true);
  // T772：娱乐对局是详情页 —— 外壳收起（返回在游戏自己的头部）。
  assert.equal(chrome('chat', 'chat', 'entertainment', 'run'), false);
  assert.equal(chrome('chat', 'list', 'entertainment', 'run'), false);
  assert.equal(chrome('chat', 'chat', 'entertainment', 'home'), true);
  // T775：创作首页（我的作品）是列表页；新建 / 进行中 / 详情都是详情页。
  assert.equal(chrome('chat', 'chat', 'creation'), true);
  assert.equal(chrome('chat', 'chat', 'creation', 'home', 'home'), true);
  for (const screen of ['new', 'run', 'work']) {
    assert.equal(chrome('chat', 'chat', 'creation', 'home', screen), false, `creation ${screen}`);
  }
  // 对话页是详情：没有顶栏、没有底部 tab。
  assert.equal(chrome('chat', 'chat', 'chat'), false);
  // /settings 与 /insights 是整页详情，任何 tab / screen 都没有外壳。
  for (const tab of ['chat', 'entertainment', 'creation']) {
    for (const screen of ['list', 'chat']) {
      assert.equal(chrome('settings', screen, tab), false, `settings ${screen} ${tab}`);
      assert.equal(chrome('insights', screen, tab), false, `insights ${screen} ${tab}`);
    }
  }
});

test('the screen never steals itself: hydration keeps the list, a deletion returns to it', () => {
  const step = shell.nextScreenOnSessionChange;
  // T822 ①：窄屏**首屏初值**就是列表（一个具名常量，不是散落的字面量）。
  // 商店把上次的 activeSessionId 恢复了也不进对话屏 —— 手机 App 也是这样。
  assert.equal(shell.INITIAL_NARROW_SCREEN, 'list');
  assert.deepEqual(shell.NARROW_SCREENS, ['list', 'chat'], 'two screens, list first');
  // 商店水合 / 别处推来的「选中了会话」不抢屏幕：窄屏刷新仍落在列表（与手机一致）。
  assert.equal(step({ current: 'list', activeId: 'a', previousId: null }), 'list');
  assert.equal(step({ current: 'list', activeId: 'b', previousId: 'a' }), 'list');
  // 已经在对话页时换会话（事件推来的）就留在对话页。
  assert.equal(step({ current: 'chat', activeId: 'b', previousId: 'a' }), 'chat');
  // 删掉最后一条会话 → 回列表，不把空白对话留在屏幕上。
  assert.equal(step({ current: 'chat', activeId: null, previousId: 'a' }), 'list');
  // 一开始就没有会话：保持列表。
  assert.equal(step({ current: 'list', activeId: null, previousId: null }), 'list');
  assert.equal(step({ current: 'chat', activeId: null, previousId: null }), 'chat');
});

test('one truncatable connection name: machine / host / project / daemon', () => {
  const name = shell.narrowConnectionName;
  assert.deepEqual(
    name({ connectionMode: 'relay', relayMachine: 'mac-mini', serverName: 'nini-mock' }),
    { kind: 'relay', name: 'mac-mini' },
  );
  // Relay without an address-book row falls back to the daemon name, never blank.
  assert.deepEqual(name({ connectionMode: 'relay', relayMachine: '  ', serverName: 'nini' }), {
    kind: 'relay',
    name: 'nini',
  });
  assert.deepEqual(
    name({ connectionMode: 'direct', directHost: '127.0.0.1:8787', serverName: 'nini' }),
    { kind: 'direct', name: '127.0.0.1:8787' },
  );
  assert.deepEqual(
    name({ windowMode: 'host', workspace: '/Users/jerry/nini/', serverName: 'nini' }),
    { kind: 'host', name: 'nini' },
  );
  // A plain browser (mock / no window role): the daemon's own name.
  assert.deepEqual(name({ connectionMode: 'mock', serverName: 'nini-mock' }), {
    kind: 'server',
    name: 'nini-mock',
  });
  // Workspace basename is the last resort; nothing known ⇒ empty (the bar localises it).
  assert.deepEqual(name({ workspace: '/srv/projects/alpha/' }), { kind: 'server', name: 'alpha' });
  assert.deepEqual(name({}), { kind: 'server', name: '' });

  assert.equal(shell.hostOf('http://127.0.0.1:8787/api'), '127.0.0.1:8787');
  assert.equal(shell.hostOf('not a url'), 'not a url');
  assert.equal(shell.hostOf(''), '');
});

// --------------------------------------------------------- the narrow bar

test('the bar carries exactly ● · connection · ★ · ⋯ · ⚙ (and nothing else)', () => {
  const body = barSrc.slice(barSrc.indexOf('export function NarrowTopBar'));
  const slots = [...body.matchAll(/data-slot="([a-z]+)"/g)].map((match) => match[1]);
  // 从左到右：状态点 → 连接名 → 收藏 → ⋯ 菜单 → ⚙。返回不在顶栏里：详情页没有
  // 顶栏，返回长在会话头部（见 ChatView 的 `.chat-back`）。收藏是 T711 从 ⋯ 里
  // 搬出来的**直接入口**（星标 + 数量徽标）。
  assert.deepEqual(slots, ['status', 'connection', 'favorites', 'settings']);
  const connectionAt = body.indexOf('data-slot="connection"');
  const favoritesAt = body.indexOf('data-slot="favorites"');
  const moreAt = body.indexOf('<NarrowMoreMenu');
  const settingsAt = body.indexOf('data-slot="settings"');
  assert.ok(
    connectionAt > 0 && favoritesAt > connectionAt && moreAt > favoritesAt && settingsAt > moreAt,
    'left→right order',
  );
  // 收藏入口直达浮窗，并且带数量徽标（0 条时不画徽标，避免一个空圈）。
  assert.match(barSrc, /data-testid="narrow-favorites"/);
  assert.match(barSrc, /data-testid="narrow-favorites-count"/);
  assert.match(barSrc, /setFavoritesOpen\(true\)/);
  // `⋯` 自己是一个按钮，槽位名在子组件里。
  assert.match(barSrc, /data-slot="more"/);
  // 这个组件只在列表页渲染，自己没有返回按钮。
  assert.ok(!barSrc.includes('data-slot="back"'));
  assert.ok(!barSrc.includes('screen-back'));
  // 在线状态点：复用同一个 StatusPill（颜色/动画 token 不重写）。
  assert.match(
    barSrc,
    /<StatusPill status=\{status\} seq=\{lastSeq\} detail=\{statusTooltip\} \/>/,
  );
  // 连接名可截断：CSS 的 `.screen-conn-name` 负责 ellipsis。
  assert.match(barSrc, /<span className="screen-conn-name">\{name\}<\/span>/);
  assert.match(barSrc, /data-testid="narrow-connection"/);
  assert.match(barSrc, /data-testid="narrow-more"/);
  // ⚙ 沿用桌面顶栏的 testid，e2e 的选择器不分端。
  assert.match(barSrc, /data-testid="settings-open"/);
  // 顺序常量与组件一致（同一个清单，两处消费者：这里与测试）。
  assert.deepEqual(
    [...shell.NARROW_BAR_SLOTS],
    ['status', 'connection', 'favorites', 'more', 'settings'],
  );
});

test('theme / language / model / brand never come back to the narrow bar', () => {
  assert.deepEqual([...shell.NARROW_BAR_FORBIDDEN], ['theme', 'lang', 'model', 'brand']);
  for (const forbidden of ['ThemeToggle', 'LangToggle', 'ModelPicker', 'logo-mark', 'brand-name']) {
    assert.ok(!barSrc.includes(forbidden), `${forbidden} must not be in the narrow bar`);
  }
  assert.doesNotMatch(barSrc, /theme-toggle|lang-picker|data-slot="(theme|lang|model|brand)"/);
  // 主题 / 语言只在设置页里（T658）。
  const settings = read('components/SettingsPage.tsx');
  assert.match(settings, /<ThemeToggle \/>/);
  assert.match(settings, /<LangToggle \/>/);
});

test('⋯ keeps every entry the narrow bar has no room for', () => {
  // 桌面顶栏里各自有按钮的两项：远程机器 / 断开。收藏（T711）已有自己的槽位，
  // 菜单里那条被删掉 —— 同一个入口只留一处，不是两处都能点。
  assert.match(barSrc, /t\('app\.moreMachine'\)/);
  assert.match(barSrc, /t\('app\.disconnectShort'\)/);
  assert.doesNotMatch(barSrc, /t\('favorites\.short'\)/, 'favorites is not in ⋯ any more');
  assert.match(barSrc, /role="menu"/);
  // 文件 / 终端在会话头部、模型在输入卡里 → 不许往 ⋯ 里塞。
  assert.doesNotMatch(barSrc, /files\.title|terminal\.title/);
});

test('the bar has no router: switching screens is local state', () => {
  assert.doesNotMatch(barSrc, /react-router|useNavigate|navigate\(/);
  assert.doesNotMatch(barSrc, /useLocation/);
});

// ------------------------------------------------------------ the layout

test('AppLayout gates the shell on the narrow query (desktop renders nothing new)', () => {
  // T822 ①：窄屏打开落在**列表**（常量，不是 'chat' 字面量）；进对话屏永远是
  // 显式动作。`‹ 会话` 回列表。
  assert.match(
    layoutSrc,
    /const \[narrowScreen, setNarrowScreen\] = useState<NarrowScreen>\(INITIAL_NARROW_SCREEN\)/,
  );
  assert.match(layoutSrc, /INITIAL_NARROW_SCREEN,\s*\n\s*nextScreenOnSessionChange,/);
  // 宽 → 窄拖拽是一次重新落地：只在 false→true 的那一次把屏幕放回列表，之后
  // 用户在窄屏里的点击不被 effect 抢回去。
  assert.match(
    layoutSrc,
    /const wasNarrow = useRef\(isNarrow\);\s*\n\s*useEffect\(\(\) => \{\s*\n\s*if \(isNarrow && !wasNarrow\.current\) setNarrowScreen\(INITIAL_NARROW_SCREEN\);\s*\n\s*wasNarrow\.current = isNarrow;/,
  );
  assert.match(layoutSrc, /const activeScreen = screenForView\(view, narrowScreen\)/);
  // 只有窄屏才写 `data-narrow`，值就是当前那一屏。
  assert.match(layoutSrc, /data-narrow=\{isNarrow \? activeScreen : undefined\}/);
  // 顶栏：窄屏 + 列表页才渲染（宽屏连 DOM 节点都没有）。
  // T772：外壳判定多一格「娱乐栈在第几屏」（首页 = 列表页，对局 = 详情页）。
  assert.match(
    layoutSrc,
    /const narrowChrome = showsNarrowChrome\(\s*view,\s*activeScreen,\s*activeTab,/,
  );
  assert.match(layoutSrc, /\{isNarrow && narrowChrome && \(\s*<NarrowTopBar/);
  // 底栏：`!isNarrow ||` 保证宽屏照旧渲染那一个节点（CSS 收起来），桌面 DOM 不变。
  assert.match(
    layoutSrc,
    /\{\(!isNarrow \|\| narrowChrome\) && <BottomTabs active=\{activeTab\} onChange=\{changeTab\} \/>\}/,
  );
  // 设置 / 洞察在对话屏里，⚙ 从列表页点也不落空。
  assert.match(layoutSrc, /onOpenSettings=\{\(\) => openSettings\(\)\}/);
});

test('list → chat is a local screen switch; the list is hidden, never unmounted', () => {
  // 选中会话：收起抽屉 + 进对话屏（同一个 handler 给行点击与洞察入口）。
  assert.match(
    layoutSrc,
    /const pickSession = useCallback\(\(\) => \{\s*setDrawerOpen\(false\);\s*if \(isNarrow\) setNarrowScreen\('chat'\);/,
  );
  // 「打开会话列表」的两条老路径（顶栏 ☰ / `nini:open-sessions`）在窄屏落到列表屏。
  assert.match(layoutSrc, /if \(isNarrow && drawerOpen\) setNarrowScreen\('list'\);/);
  // 返回：回列表屏、关抽屉、收右栏。
  assert.match(
    layoutSrc,
    /const backToList = useCallback\(\(\) => \{\s*setNarrowScreen\('list'\);/,
  );
  // 列表头部的 × 与行点击是同一个函数：窄屏都回对话屏。
  assert.match(layoutSrc, /<SessionList onPick=\{pickSession\} onClose=\{pickSession\} \/>/);
  // `.sessions.is-open` 在窄屏表示「列表那一屏在前面」（同一个状态，两副外壳）。
  assert.match(layoutSrc, /drawerOpen \|\| \(isNarrow && activeScreen === 'list'\)/);
  // 会话被新建 / 换掉时自动进对话屏；删空回列表。
  assert.match(layoutSrc, /nextScreenOnSessionChange\(\{/);
  assert.match(layoutSrc, /\}, \[activeSessionId\]\);/);
});

test('T986 — backToList is not a no-op; conditional e2e clicks guard on the visible chat screen', () => {
  // The docstring states the real side effects (clears drawer + closes panel).
  assert.match(
    layoutSrc,
    /T986 — \*\*not a pure no-op\*\*[\s\S]*?closePanel\(\)/,
    'backToList must document that it closes an open panel',
  );
  assert.match(
    layoutSrc,
    /const backToList = useCallback\(\(\) => \{\s*setNarrowScreen\('list'\);\s*setDrawerOpen\(false\);\s*closePanel\(\);/,
    'backToList keeps its real side effects (no early-return masking)',
  );
  const harness = readFileSync(path.join(here, 'lib/e2e-harness.mjs'), 'utf8');
  assert.match(harness, /export const ON_NARROW_CHAT_SCREEN/);
  assert.match(harness, /data-narrow'\) !== 'chat'/);
  assert.match(harness, /style\.visibility === 'hidden'/);
  for (const script of [
    'capture-narrow-content.mjs',
    'e2e-local-state.mjs',
    'capture-favorites-shots.mjs',
  ]) {
    const body = readFileSync(path.join(here, script), 'utf8');
    assert.match(body, /ON_NARROW_CHAT_SCREEN/, `${script} must guard on visibility + screen`);
    assert.doesNotMatch(
      body,
      /!!document\.querySelector\('\[data-testid="chat-back"\]'\)/,
      `${script} must not guard chat-back by existence alone`,
    );
  }
});

test('the desktop markup is untouched: `.main` is the same literal element', () => {
  // 这条 regex 也是 bottom-tabs.test.mjs 的零改动断言：两处都钉住同一行。
  // T772：娱乐页也是一个「盖住控制台」的前景层，所以隐藏条件从 `blank` 扩成
  // `hideConsole`（创作空态 + 娱乐首页/对局）。
  assert.match(
    layoutSrc,
    /<div className="main" style=\{hideConsole \? \{ display: 'none' \} : undefined\}>/,
  );
  // 桌面顶栏仍是原来那一条（窄屏由 CSS 收起，不是删掉）。
  assert.match(layoutSrc, /<header className="topbar">/);
  assert.match(css, /\.shell\[data-narrow\] \.topbar \{\n {4}display: none;\n {2}\}/);
});

test('detail pages carry their own back entry (no chrome there)', () => {
  const chat = read('components/ChatView.tsx');
  // 会话页：返回在 `.chat-head` 里，`onBack` 只有窄屏会传（宽屏节点不渲染）。
  assert.match(chat, /data-testid="chat-back"/);
  assert.match(chat, /<span className="chat-back-glyph" aria-hidden="true">\s*‹\s*<\/span>/);
  assert.match(chat, /className=\{clsx\('chat-head', onBack && 'has-back'\)\}/);
  assert.match(chat, /\{onBack && <ChatBack onBack=\{onBack\} \/>\}/);
  // 没有会话的空态也要能回去（它同样是详情页）。
  assert.match(chat, /className="chat-head chat-head-empty"/);
  assert.match(layoutSrc, /onBack=\{isNarrow \? backToList : undefined\}/);
  // `‹ 会话` 走的是同一条「回列表屏」的实现。
  assert.match(
    layoutSrc,
    /const backToList = useCallback\(\(\) => \{\s*setNarrowScreen\('list'\);/,
  );
  // 设置页与洞察页各有一处返回（不需要外壳）。
  assert.match(read('components/SettingsPage.tsx'), /data-testid="settings-back"/);
  assert.match(read('components/InsightsPage.tsx'), /data-testid="insights-back"/);
  // 右栏（文件 / 终端）在窄屏是浮层，关闭按钮还在。
  assert.match(layoutSrc, /className="icon-btn sheet-close"/);
});

test('bottom tabs stay mounted below both screens (they sit outside `.main`)', () => {
  const bar = layoutSrc.indexOf('<BottomTabs active={activeTab} onChange={changeTab} />');
  const main = layoutSrc.indexOf('<div className="main"');
  assert.ok(bar > main, 'tabs are rendered after the screen area');
  // 也不在 `.main` 里面：整屏化的只有两屏（创作空态 / 娱乐首页与对局），底栏常驻。
  const pane = layoutSrc.indexOf('§T772 娱乐');
  assert.ok(pane > 0, 'the entertainment pane is rendered outside `.main`');
  assert.ok(bar > pane, 'the bar comes after the full-screen panes');
});

test('the git ball is a detail-page control on narrow screens (T709)', () => {
  // 宽屏照旧（`!isNarrow` 短路），窄屏**只在会话详情页**渲染：既要 `view === 'chat'`
  // （路由视图；`/settings`、`/insights`、`/search` 都是整页详情，不出球），又要
  // `activeScreen === 'chat'`（两屏栈的对话那一屏；列表屏 `list` 不出球）。
  // 两条缺一不可：`screenForView()` 把那三个整页视图也映射成 `chat`（见上一条测试），
  // 所以只看 `activeScreen` 会让设置 / 洞察 / 搜索页漏出球（T709 续修的就是这个）。
  // T772：还多一格 `activeTab === 'chat'` —— `?tab=entertainment` 深链进来时
  // `activeScreen` 还是默认的 `chat`，只看前两项会让球浮在游戏上。
  assert.match(
    layoutSrc,
    /\{\(!isNarrow \|\| \(activeTab === 'chat' && view === 'chat' && activeScreen === 'chat'\)\) && \(/,
  );
  // 回归：T709 之前这里是裸的无条件渲染。现在它只挂在 `&& (` 后面 —— 不是布局的
  // 无条件子节点（注释里的字样不算，所以按表达式形状断言）。
  assert.match(layoutSrc, /&& \(\s*<GitFab \/>\s*\)/);
  // 条件里两格都在：`isNarrow`（宽屏门）+ `view === 'chat'`（不是整页视图）。
  const fabGate = layoutSrc.match(/\{[^}]*<GitFab \/>[^}]*\}/)?.[0];
  assert.ok(fabGate, 'GitFab is still rendered by the layout');
  assert.ok(fabGate.includes('isNarrow'), fabGate);
  assert.ok(fabGate.includes("view === 'chat'"), fabGate);
  assert.ok(fabGate.includes("activeScreen === 'chat'"), fabGate);
  assert.ok(fabGate.includes("activeTab === 'chat'"), fabGate);

  // 「git 根项目」的判定不在门控里，也不许为了「让列表页也有球」被删掉：
  // 会话 cwd 必须就是仓库根（`git_api.py` 的 `is_root = repo top == directory`）。
  // 2026-12-23: the gate is `gitProbeOpenable` — `isRoot` OR `error` (a repository
  // git found but cannot read as a work tree still gets its ⚠ ball).
  assert.match(gitFabSrc, /if \(!gitProbeOpenable\(probe\)\) return null;/);
  assert.match(
    read('lib/gitPanel.ts'),
    /export function gitProbeOpenable\(probe: GitProbe \| null \| undefined\): boolean \{\s+return Boolean\(probe && \(probe\.isRoot \|\| probe\.error\)\);/,
    'openable = isRoot or a broken repo that says why',
  );
  // 球的数据仍来自 store 的 `gitProbe`（布局层那一次按会话的探测），不是列表页
  // 额外 probe 出来的。
  assert.match(gitFabSrc, /const probe = useStore\(\(state\) => state\.gitProbe\)/);

  // 上下文行里的 `GitChip` 是另一件东西（输入卡里的胶囊），不受这次门控影响。
  assert.match(read('components/ContextBar.tsx'), /<GitChip \/>/);
});

// ---------------------------------------------------------------- the CSS

/** Every `@media (max-width: 900px) { … }` block, brace-matched. */
function narrowBlocks(source) {
  const blocks = [];
  let from = 0;
  for (;;) {
    const open = source.indexOf('@media (max-width: 900px) {', from);
    if (open === -1) break;
    let depth = 0;
    let index = source.indexOf('{', open);
    for (; index < source.length; index += 1) {
      if (source[index] === '{') depth += 1;
      else if (source[index] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    blocks.push(source.slice(open, index + 1));
    from = index;
  }
  return blocks;
}

test('CSS: the narrow shell only exists below 901px', () => {
  const blocks = narrowBlocks(css);
  const block = blocks.find((item) => item.includes('.screen-topbar'));
  assert.ok(block, 'no @media (max-width: 900px) block styles the narrow shell');
  assert.ok(!css.includes('@media (min-width: 901px)'), 'no desktop override needed');
  // 全文件里 `.screen-topbar` 只出现在这个 900px 块里。
  const rules = css.match(/\.screen-topbar\b/g) ?? [];
  const inBlock = block.match(/\.screen-topbar\b/g) ?? [];
  assert.ok(rules.length > 0);
  assert.ok(inBlock.length > 0);
});

test('CSS: both screens fill the viewport (not half of it) and hide by visibility', () => {
  const block = narrowBlocks(css).find((item) => item.includes('.screen-topbar'));
  assert.match(
    block,
    /\.shell\[data-narrow\] \.main > \.sessions,\n {2}\.shell\[data-narrow\] \.main > \.chat-col \{\n {4}position: absolute;\n {4}inset: 0;\n {4}width: 100%;\n {2}\}/,
  );
  // 返回列表保留滚动位置：离开的那一屏是 visibility:hidden，不是 display:none
  // （display:none 会丢掉滚动盒，scrollTop 可能被重置）。
  assert.match(
    block,
    /\.shell\[data-narrow='list'\] \.main > \.chat-col,\n {2}\.shell\[data-narrow='chat'\] \.main > \.sessions \{\n {4}visibility: hidden;\n {4}pointer-events: none;\n {2}\}/,
  );
  const screens = block.slice(block.indexOf('.main > .sessions,\n'));
  assert.doesNotMatch(
    screens.split('@media')[0],
    /\.(sessions|chat-col)[^{]*\{\n(?: {4}[^\n]*\n)*? {4}display: none;/,
    'the two screens are never display:none',
  );
  // 抽屉那一套（fixed / translateX / 86vw / 遮罩）在这一档让位给两屏栈。
  assert.match(block, /transform: none;\n {4}transition: none;/);
  assert.match(block, /\.shell\[data-narrow\] \.drawer-backdrop \{\n {4}display: none;\n {2}\}/);
  // 右栏（文件/终端）必须仍是浮层：文件末尾那条给拖拽分隔线的
  // `position: relative` 会盖掉 ≤1023 的 `fixed`，窄屏面板会退回文档流。
  assert.match(block, /\.shell\[data-narrow\] \.right-panel \{\n {4}position: fixed;\n {2}\}/);
});

test('CSS T708: the list status bar is hidden in the narrow shell only', () => {
  const block = narrowBlocks(css).find((item) => item.includes('.screen-topbar'));
  // 只在这一个 ≤900 的块里、并且带 `data-narrow`：桌面（≥901）既不匹配选择器，
  // `data-narrow` 也根本不渲染。
  assert.match(block, /\.shell\[data-narrow\] \.session-footer \{\n {4}display: none;\n {2}\}/);
  // 所有以 `.session-footer` 结尾的选择器（不是 -project / -model / -status）：
  // 只有 base 一条（display:flex）与窄屏这一条（display:none），别处不许收起来。
  const footerRules = [
    ...css.matchAll(/^([^\n{}]*\.session-footer(?![-a-z])[^\n{}]*)\{([^}]*)\}/gm),
  ].map((match) => ({ selector: match[1].trim(), body: match[2] }));
  assert.equal(
    footerRules.filter((rule) => rule.selector === '.session-footer').length,
    1,
    'exactly one base `.session-footer` rule',
  );
  const base = footerRules.find((rule) => rule.selector === '.session-footer')?.body ?? '';
  assert.match(base, /display: flex;/, 'the desktop footer keeps display:flex');
  assert.match(base, /min-height: 34px;/, 'the desktop footer keeps its 34px bar');
  assert.doesNotMatch(base, /display:\s*none/, 'the base rule never hides it');
  const hiding = footerRules.filter((rule) => /display:\s*none/.test(rule.body));
  assert.deepEqual(
    hiding.map((rule) => rule.selector),
    ['.shell[data-narrow] .session-footer'],
    'the only rule that hides the footer is the narrow one',
  );
  // 只隐藏不删：footer 的 DOM / 文案 / testid 原样还在。
  const list = read('components/SessionList.tsx');
  assert.match(list, /<footer className="session-footer" title=\{t\('session.footer'\)\}>/);
  assert.match(list, /<span className="session-footer-project">\{project\}<\/span>/);
  assert.match(list, /<span className="session-footer-model">\{model\}<\/span>/);
  // `session-scroll-tail` 只有 8px（不是给 34px 状态条让位），窄屏不动它。
  assert.match(css, /\.session-scroll-tail \{\n {2}height: 8px;\n\}/);
  assert.deepEqual(
    footerRules.filter((rule) => /session-scroll-tail/.test(rule.selector)),
    [],
    'no footer rule touches the list tail',
  );
});

test('CSS T708: 窄屏「加载更多」的反馈换到列表右上角，不静默丢失', () => {
  const list = read('components/SessionList.tsx');
  // 与 footer 里那个小圆点**共用** `.session-sync-indicator` / `.session-sync-dot`：
  // 同一个视觉、同一个 `loadingMore` 状态，不另造一套指示器。
  assert.match(
    list,
    /className=\{clsx\('session-sync-indicator', 'session-narrow-sync', loadingMore && 'is-busy'\)\}/,
  );
  assert.match(list, /data-testid="session-narrow-loading"/);
  assert.match(list, /data-busy=\{loadingMore \? 'true' : 'false'\}/);
  // 它是 footer 那个 testid 的**另一个**节点：既有 E2E / 单测仍按
  // `session-loading` 判断「这一页拉完了」，不能被窄屏的副本顶掉。
  assert.equal((list.match(/data-testid="session-loading"/g) ?? []).length, 1);
  // 位置：`.session-scroll-wrap` 的定位盒里、在滚动区之前 —— 绝对定位不参与
  // 布局，`scrollHeight` 与不渲染时完全一致（T656 的「不闪」契约）。
  const wrap = list.indexOf('className="session-scroll-wrap"');
  const sync = list.indexOf('session-narrow-sync');
  const scroll = list.indexOf('data-testid="session-scroll"');
  assert.ok(
    wrap > 0 && sync > wrap && scroll > sync,
    'the overlay lives in the scroller positioning box',
  );
  // 宽屏：base 规则 `display: none`（DOM 多一个不渲染的 span，像素不变）。
  assert.match(css, /\n\.session-narrow-sync \{\n {2}display: none;\n\}/);
  const block = narrowBlocks(css).find((item) => item.includes('.screen-topbar'));
  const narrowSync =
    /\.shell\[data-narrow\] \.session-narrow-sync \{[\s\S]*?\n {2}\}/.exec(block)?.[0] ?? '';
  assert.match(narrowSync, /display: inline-flex;/, 'the narrow copy is shown');
  assert.match(narrowSync, /position: absolute;/, 'overlay: never touches scrollHeight');
  assert.match(narrowSync, /pointer-events: none;/, 'it cannot swallow a row tap');
  assert.doesNotMatch(narrowSync, /position: (static|relative|fixed)/);
});

test('CSS: 44px touch targets for the bar itself', () => {
  const block = narrowBlocks(css).find((item) => item.includes('.screen-topbar'));
  assert.match(
    block,
    /\.screen-back,\n {2}\.screen-icon-btn \{[\s\S]*?min-width: 44px;\n {4}height: 44px;/,
  );
  assert.match(block, /\.screen-status \.pill \{\n {4}min-width: 44px;\n {4}min-height: 44px;/);
  assert.match(block, /\.screen-menu-item \{\n {4}display: flex;[\s\S]*?min-height: 44px;/);
  assert.match(block, /\.screen-conn-name \{[\s\S]*?text-overflow: ellipsis;/);
  // 详情页自己的返回同样是 44px 触控目标，且和标题同一行。
  assert.match(
    block,
    /\.chat-back \{\n {4}display: inline-flex;[\s\S]*?min-width: 44px;\n {4}height: 44px;/,
  );
  assert.match(block, /\.chat-head\.has-back \.chat-title \{\n {4}flex: 1 1 auto;\n {2}\}/);
});

// ------------------------------------------------------------------- copy

test('copy: both languages, no Chinese in the English values', () => {
  for (const key of [
    'narrow.aria',
    'narrow.backAria',
    'narrow.connection.unknown',
    'narrow.connection.aria',
  ]) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing copy key ${key}`);
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
  }
  assert.equal(MESSAGES['narrow.backAria'].zh, '返回会话列表');
  assert.match(MESSAGES['narrow.connection.aria'].zh, /\{name\}/, 'the name is a placeholder');
});
