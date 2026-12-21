#!/usr/bin/env node
/**
 * T1349 — 视觉游戏（NGE）在 App 内真正打开（WebView 全屏页），不再是点了没反应的 placeholder.
 *
 *   node apps/mobile/scripts/visual-game.test.mjs
 *
 * 用户反馈：「App 点击游戏没反应」。根因是视觉卡片只调 `launchVisualCard`（无宿主
 * → placeholder），notice 写在列表最上方，点下面的卡片看不到反馈、游戏也不启动。
 * 现在的契约：
 *
 *   1. `VisualGameScreen.tsx` 存在，用 `react-native-webview` 的 `<WebView>` 加载
 *      `visualGameUrl(card)`，WebAudio 所需 props 齐全（javaScriptEnabled /
 *      domStorageEnabled / allowsInlineMediaPlayback / mediaPlaybackRequiresUserAction=false
 *      / allowsFullscreenVideo / scrollEnabled=false / bounces=false / originWhitelist）；
 *   2. 加载中（ActivityIndicator + 文案）、失败（可读错误 + 重试 + 在浏览器打开）、
 *      不支持（PICO/桌面专用卡片）三种状态都有可见 UI，不白屏不静默；
 *   3. T1351：进入游戏即沉浸式全屏（`<StatusBar hidden />`、无占位 header、
 *      root 无 bottom padding），顶部是半透明浮标（testID
 *      `visual-game-floating-bar`）：退出（`visual-game-exit` → `onClose`，
 *      退出即卸载 WebView）、标题、分享（`visual-game-share` → 系统分享 H5
 *      链接，iOS 给 `url`、Android 给 `message`，失败弹 `Alert.alert`）；
 *      只允许同源加载，其他外链交给 `Linking.openURL`；
 *   4. `EntertainmentScreen.tsx` 有 `visual` flow：可玩的卡片（有 URL）进
 *      `DetailBack` 包裹的 `VisualGameScreen`，不可玩的卡片用 `Alert.alert` 明确提示，
 *      可玩卡片不再走 `visualPlaceholder` / `launchVisualCard`；
 *   5. `package.json` 声明 `react-native-webview`，版本与 Expo SDK 的
 *      `bundledNativeModules.json` 一致（14.0.1）。
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const screenPath = path.join(appRoot, 'src/screens/VisualGameScreen.tsx');
const screen = existsSync(screenPath) ? readFileSync(screenPath, 'utf8') : '';
const home = read('src/screens/EntertainmentScreen.tsx');
const pkg = JSON.parse(read('package.json'));
const i18n = await import(pathToFileURL(path.join(appRoot, 'src/i18n.ts')).href);

const VISUAL_KEYS = [
  'entertainment.visual.loading',
  'entertainment.visual.error',
  'entertainment.visual.httpError',
  'entertainment.visual.retry',
  'entertainment.visual.back',
  'entertainment.visual.exit',
  'entertainment.visual.share',
  'entertainment.visual.shareFailedTitle',
  'entertainment.visual.shareFailedBody',
  'entertainment.visual.openBrowser',
  'entertainment.visual.unsupportedTitle',
  'entertainment.visual.unsupportedBody',
];

test('VisualGameScreen.tsx 存在并加载 hosted NGE 播放器', () => {
  assert.ok(existsSync(screenPath), 'src/screens/VisualGameScreen.tsx 必须存在');
  assert.match(screen, /import \{ WebView \} from 'react-native-webview';/);
  assert.match(screen, /import \{[^}]*visualGameUrl[^}]*\} from '\.\.\/entertainment\/visual';/);
  assert.match(screen, /visualGameUrl\(card/);
  assert.match(screen, /<WebView/);
  assert.match(screen, /testID="visual-game-webview"/);
  assert.match(screen, /source=\{\{ uri: url \}\}/);
});

test('WebView 关键 props：游戏可跑、WebAudio 可播、不滚动不回弹', () => {
  for (const prop of [
    'javaScriptEnabled',
    'domStorageEnabled',
    'allowsInlineMediaPlayback',
    'mediaPlaybackRequiresUserAction={false}',
    'allowsFullscreenVideo',
    'scrollEnabled={false}',
    'bounces={false}',
    "originWhitelist={['https://*']}",
  ]) {
    assert.ok(screen.includes(prop), `VisualGameScreen WebView 缺少 ${prop}`);
  }
  // 状态回调：loading / loaded / 网络错误 / HTTP 错误 / 导航白名单
  for (const handler of [
    'onLoadStart',
    'onLoadEnd',
    'onError',
    'onHttpError',
    'onShouldStartLoadWithRequest',
  ]) {
    assert.ok(screen.includes(handler), `VisualGameScreen WebView 缺少 ${handler}`);
  }
  // 外链不在 WebView 里顶掉游戏，而是交给系统浏览器
  assert.match(screen, /Linking\.openURL\(/);
  assert.match(screen, /handleShouldStart/);
});

test('加载中 / 失败 / 不支持三态都有可见 UI 与可点的出口', () => {
  assert.match(screen, /ActivityIndicator/);
  assert.match(screen, /testID="visual-game-loading"/);
  assert.match(screen, /t\('entertainment\.visual\.loading'\)/);
  assert.match(screen, /testID="visual-game-error"/);
  assert.match(screen, /t\('entertainment\.visual\.error'\)/);
  assert.match(screen, /testID="visual-game-retry"/);
  assert.match(screen, /t\('entertainment\.visual\.retry'\)/);
  assert.match(screen, /openBrowserButton\('visual-game-error-open-browser'\)/);
  assert.match(screen, /t\('entertainment\.visual\.openBrowser'\)/);
  assert.match(screen, /testID="visual-game-unsupported"/);
  assert.match(screen, /t\('entertainment\.visual\.unsupportedTitle'\)/);
  assert.match(screen, /t\('entertainment\.visual\.unsupportedBody'\)/);
  // 错误态仍然有「在浏览器打开」；顶部不再有普通 header 的占位按钮
  assert.match(screen, /openBrowserButton\('visual-game-error-open-browser'\)/);
  assert.doesNotMatch(screen, /testID="visual-game-back"/);
  assert.doesNotMatch(screen, /visual-game-open-browser/);
  assert.match(screen, /\{card\.title\}/);
  // 重试：换 key 重新挂载 WebView，并回到 loading
  assert.match(screen, /key=\{attempt\}/);
  assert.match(screen, /setAttempt\(\(value\) => value \+ 1\)/);
  // HTTP 错误把状态码插进文案
  assert.match(screen, /t\('entertainment\.visual\.httpError', \{ status: statusCode \}\)/);
});

test('进入视觉游戏是一个 detail flow：DetailBack 包裹 + 可玩进页面 + 不可玩 Alert', () => {
  assert.match(home, /import \{ VisualGameScreen \} from '\.\/VisualGameScreen';/);
  assert.match(home, /\| \{ name: 'visual'; card: VisualGameCard \}/);
  assert.match(home, /const detail = flow\.name !== 'home';/);
  assert.match(
    home,
    /const leaveVisual = useCallback\(\(\) => setFlow\(\{ name: 'home' \}\), \[\]\);/,
  );
  assert.match(
    home,
    /<DetailBack enabled=\{active\} onBack=\{leaveVisual\}>[\s\S]{0,240}?<VisualGameScreen card=\{flow\.card\} onClose=\{leaveVisual\} \/>/,
  );

  // 点击视觉卡片：有 URL → 进 flow；无 URL → Alert 可见提示（不能静默）
  assert.match(home, /const openVisual = useCallback\(\(card: VisualGameCard\) => \{/);
  assert.match(home, /if \(!visualGameUrl\(card\)\) \{/);
  assert.match(
    home,
    /Alert\.alert\(\s*t\('entertainment\.visual\.unsupportedTitle'\),\s*t\('entertainment\.visual\.unsupportedBody'\),\s*\);/,
  );
  assert.match(home, /setFlow\(\{ name: 'visual', card \}\)/);
  assert.match(home, /onPress=\{\(\) => openVisual\(card\)\}/);

  // 可玩的卡片不再走旧的 placeholder 流程（删掉"点了没反应"的根因）
  assert.doesNotMatch(home, /launchVisualCard/);
  assert.doesNotMatch(home, /entertainment\.home\.visualPlaceholder/);
});

test('T1351 全屏沉浸：StatusBar hidden、无 header 占位、root 黑色铺满', () => {
  assert.match(screen, /import \{ StatusBar \} from 'expo-status-bar';/);
  assert.match(screen, /<StatusBar hidden \/>/);
  // root 不再为普通 header 留布局，也没有底部 padding（全屏黑底）
  assert.doesNotMatch(screen, /paddingBottom: insets\.bottom/);
  assert.doesNotMatch(screen, /styles\.header\b/);
  assert.doesNotMatch(screen, /headerTitle|headerAction|headerButton/);
  assert.match(screen, /root: \{ flex: 1, backgroundColor: '#000000' \}/);
  // WebView 占满舞台
  assert.match(screen, /stage: \{ flex: 1, backgroundColor: '#000000' \}/);
  assert.match(screen, /webview: \{ flex: 1, backgroundColor: '#000000' \}/);
  // SafeArea insets 仍用于浮标定位与错误/不支持态避让
  assert.match(screen, /insets\.top \+ spacing\.xs/);
  assert.match(screen, /paddingTop: insets\.top \+ 64/);
});

test('T1351 顶部浮标：半透明、绝对定位、退出 + 标题 + 分享', () => {
  assert.match(screen, /testID="visual-game-floating-bar"/);
  assert.match(screen, /position: 'absolute'/);
  assert.match(screen, /zIndex: 10/);
  assert.match(screen, /backgroundColor: 'rgba\(0,0,0,0\.55\)'/);
  assert.match(screen, /borderRadius: 999/);
  // 退出：走 onClose，触控目标 >= 44pt
  assert.match(screen, /testID="visual-game-exit"/);
  assert.match(screen, /onPress=\{onClose\}/);
  assert.match(screen, /t\('entertainment\.visual\.exit'\)/);
  assert.match(screen, /minHeight: 44/);
  // 分享：系统分享面板分享 H5 URL，iOS url / Android message，失败可见提示
  assert.match(screen, /testID="visual-game-share"/);
  assert.match(screen, /t\('entertainment\.visual\.share'\)/);
  assert.match(screen, /onPress=\{share\}/);
  assert.match(screen, /Share\.share\(content, options\)/);
  assert.match(screen, /Platform\.OS === 'ios'/);
  assert.match(screen, /\{ title: card\.title, url, subject: card\.title \}/);
  assert.match(screen, /\{ title: card\.title, message: url \}/);
  assert.match(screen, /Alert\.alert\(/);
  assert.match(screen, /t\('entertainment\.visual\.shareFailedTitle'\)/);
  assert.match(screen, /t\('entertainment\.visual\.shareFailedBody'\)/);
});

test('视觉游戏文案 zh / en 齐全，占位符两边一致', () => {
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of VISUAL_KEYS) {
    const entry = i18n.MESSAGES[key];
    assert.ok(entry, `缺少文案 ${key}`);
    assert.ok(entry.zh?.trim(), `${key} 需要中文`);
    assert.ok(entry.en?.trim(), `${key} 需要英文`);
    assert.doesNotMatch(entry.en, /[\u3400-\u9fff]/, `${key} 英文不能夹中文`);
    assert.deepEqual(placeholders(entry.zh), placeholders(entry.en), `${key} 占位符不一致`);
  }
  assert.deepEqual(placeholders(i18n.MESSAGES['entertainment.visual.httpError'].zh), ['status']);
});

test('package.json 声明 react-native-webview，版本跟 Expo SDK 一致', () => {
  const version = pkg.dependencies?.['react-native-webview'];
  assert.equal(version, '14.0.1', 'apps/mobile 必须声明 react-native-webview@14.0.1');
  for (const bundledPath of [
    path.join(appRoot, 'node_modules', 'expo', 'bundledNativeModules.json'),
    path.join(repoRoot, 'node_modules', 'expo', 'bundledNativeModules.json'),
  ]) {
    if (!existsSync(bundledPath)) continue;
    const bundled = JSON.parse(readFileSync(bundledPath, 'utf8'));
    if (bundled['react-native-webview']) {
      assert.equal(
        version,
        bundled['react-native-webview'],
        '版本必须匹配 Expo bundledNativeModules',
      );
    }
    break;
  }
});
