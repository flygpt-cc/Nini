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
  'entertainment.visual.showControls',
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

test('T1354 WebView 真全屏 edge-to-edge：不内缩安全区、不溢出滚动、不回退 T1352', () => {
  for (const prop of [
    'contentInsetAdjustmentBehavior="never"',
    'automaticallyAdjustContentInsets={false}',
    'contentInset={{ top: 0, left: 0, bottom: 0, right: 0 }}',
    'overScrollMode="never"',
  ]) {
    assert.ok(screen.includes(prop), `VisualGameScreen WebView 缺少 T1354 全屏属性 ${prop}`);
  }
  // T1352 的禁返回手势 / 浮标贴顶 / 分享分享页不回退
  assert.match(screen, /allowsBackForwardNavigationGestures=\{false\}/);
  assert.match(screen, /const shareUrl = useMemo\(\(\) => visualShareUrl\(card\), \[card\]\);/);
  assert.match(screen, /BackHandler\.addEventListener\('hardwareBackPress', \(\) => true\)/);
  assert.match(screen, /top: spacing\.xs,/);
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

test('进入视觉游戏是一个 detail flow：直接渲染（无 DetailBack / SwipeBack）+ 可玩进页面 + 不可玩 Alert', () => {
  assert.match(home, /import \{ VisualGameScreen \} from '\.\/VisualGameScreen';/);
  assert.match(home, /\| \{ name: 'visual'; card: VisualGameCard \}/);
  assert.match(home, /const detail = flow\.name !== 'home';/);
  assert.match(
    home,
    /const leaveVisual = useCallback\(\(\) => setFlow\(\{ name: 'home' \}\), \[\]\);/,
  );
  // T1352: 视觉游戏不允许滑动/返回键退出 —— visual 分支不再包 DetailBack，
  // 直接渲染 VisualGameScreen（退出只在浮标按钮上）。
  assert.match(
    home,
    /if \(flow\.name === 'visual'\) \{[\s\S]{0,320}?return <VisualGameScreen card=\{flow\.card\} onClose=\{leaveVisual\} \/>;/,
  );
  const visualBranch = home.slice(
    home.indexOf("if (flow.name === 'visual')"),
    home.indexOf('return (\n    <ScrollView testID="entertainment-home"'),
  );
  assert.doesNotMatch(
    visualBranch,
    /<DetailBack|<SwipeBack/,
    'visual 分支不能包 DetailBack/SwipeBack',
  );
  // 其它三个详情分支（confirm / run / replay）仍有 DetailBack
  assert.equal((home.match(/<DetailBack enabled=\{active\} onBack=\{/g) ?? []).length, 3);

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
  // T1352: 浮标已贴顶（top: spacing.xs），不再被 safe-area 顶下去；
  // SafeArea insets 仍用于错误/不支持态避让，T1355 的唤回柄也用 insets.top 避开灵动岛。
  assert.match(screen, /top: spacing\.xs,/);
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
  assert.match(screen, /\{ title: card\.title, url: shareUrl, subject: card\.title \}/);
  assert.match(screen, /\{ title: card\.title, message: shareUrl \}/);
  assert.match(screen, /Alert\.alert\(/);
  assert.match(screen, /t\('entertainment\.visual\.shareFailedTitle'\)/);
  assert.match(screen, /t\('entertainment\.visual\.shareFailedBody'\)/);
});

test('T1353 分享链接指向静态分享页（visualShareUrl），不再分享运行时 URL', () => {
  assert.match(screen, /import \{[^}]*visualShareUrl[^}]*\} from '\.\.\/entertainment\/visual';/);
  // 页面 WebView 继续加载运行时 URL；分享另走分享页 URL。
  assert.match(screen, /visualGameUrl\(card/);
  assert.match(screen, /const shareUrl = useMemo\(\(\) => visualShareUrl\(card\), \[card\]\);/);
  assert.match(screen, /if \(!shareUrl\) return;/);
  // 分享内容里的链接是 shareUrl，不是 url
  assert.match(screen, /\{ title: card\.title, url: shareUrl, subject: card\.title \}/);
  assert.match(screen, /\{ title: card\.title, message: shareUrl \}/);
  assert.match(screen, /\[card\.title, shareUrl\]/);
  // shareUrl 为空时隐藏分享按钮
  assert.match(screen, /\{shareUrl \? \(\s*<Pressable\s+testID="visual-game-share"/);
  // 运行时 URL 不再作为分享内容
  assert.doesNotMatch(screen, /\{ title: card\.title, url, subject: card\.title \}/);
  assert.doesNotMatch(screen, /\{ title: card\.title, message: url \}/);
  assert.doesNotMatch(screen, /\{url \? \(\s*<Pressable\s+testID="visual-game-share"/);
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

test('T1352/T1355 浮标自动隐藏 + 触摸游戏隐藏 + 可见唤回柄 + 错误态常显', () => {
  // 初始可见；loading/error 保持可见不启动计时，只有 ready 才 5s 自动隐藏；
  // 每次显示重新计时；error 强制显示
  assert.match(screen, /const \[barVisible, setBarVisible\] = useState\(true\);/);
  assert.match(screen, /const hideBar = useCallback\(\(\) => \{\s*\n\s*if \(status !== 'ready'\) return;\s*\n\s*setBarVisible\(false\);/);
  assert.match(screen, /const showBar = useCallback\(\(\) => setBarVisible\(true\), \[\]\);/);
  assert.match(screen, /if \(!barVisible \|\| status !== 'ready'\) return undefined;/);
  assert.match(screen, /setTimeout\(\(\) => setBarVisible\(false\), 5000\)/);
  assert.doesNotMatch(screen, /setBarVisible\(false\), 2500\)/);
  assert.match(screen, /if \(status === 'error'\) setBarVisible\(true\);/);
  // 操作游戏（触摸 stage / WebView）立即隐藏，且不抢占游戏手势
  assert.match(screen, /onTouchStart=\{hideBar\}/);
  assert.match(screen, /onTouchMove=\{hideBar\}/);
  assert.match(screen, /onStartShouldSetResponderCapture=\{\(\) => false\}/);
  // 隐藏时不渲染浮标（不接收触摸）；渲染位于安全区下方的可见胶囊唤回柄
  assert.match(screen, /\{barVisible \? \(\s*<View testID="visual-game-floating-bar"/);
  assert.match(screen, /testID="visual-game-bar-reveal"/);
  assert.match(screen, /style=\{\[styles\.barReveal, \{ top: insets\.top \+ spacing\.xs \}\]\}/);
  assert.match(screen, /onPress=\{showBar\}/);
  assert.match(screen, /accessibilityLabel=\{t\('entertainment\.visual\.showControls'\)\}/);
  assert.match(screen, /<View style=\{styles\.barRevealPill\} pointerEvents="none">/);
  assert.equal((screen.match(/styles\.barRevealDot/g) ?? []).length, 3, '胶囊内三个白点');
  assert.match(screen, /width: 120/);
  assert.match(screen, /height: 44/);
  assert.match(screen, /backgroundColor: 'transparent'/);
  // 可见胶囊：48×22、半透明深底、白边、999 圆角、三点
  assert.match(screen, /barRevealPill: \{\s*flexDirection: 'row',[\s\S]*?width: 48,[\s\S]*?height: 22,[\s\S]*?borderRadius: 999,[\s\S]*?borderColor: 'rgba\(255,255,255,0\.28\)',[\s\S]*?backgroundColor: 'rgba\(0,0,0,0\.55\)',/);
  assert.match(screen, /barRevealDot: \{\s*width: 4,\s*\n\s*height: 4,[\s\S]*?backgroundColor: 'rgba\(255,255,255,0\.85\)',/);
});

test('T1352 禁止滑动/返回键退出：BackHandler 吞返回 + 保留 WebView 手势关闭', () => {
  assert.match(screen, /import \{[\s\S]{0,200}?BackHandler,[\s\S]{0,200}?\} from 'react-native';/);
  assert.match(screen, /BackHandler\.addEventListener\('hardwareBackPress', \(\) => true\)/);
  assert.match(screen, /return \(\) => subscription\.remove\(\);/);
  // WebView 内禁止滑动历史返回仍在
  assert.match(screen, /allowsBackForwardNavigationGestures=\{false\}/);
  // EntertainmentScreen 的 visual 分支不再包 DetailBack
  assert.match(
    home,
    /if \(flow\.name === 'visual'\) \{\s*\n(?:\s*\/\/.*\n)*\s*return <VisualGameScreen card=\{flow\.card\} onClose=\{leaveVisual\} \/>;/,
  );
});

test('T1352 App 全屏接线：onFullscreenChange 上报 + 黑底 + 去 insets.top + 退出恢复', () => {
  const app = readFileSync(path.join(appRoot, 'App.tsx'), 'utf8');
  assert.match(home, /onFullscreenChange\?: \(fullscreen: boolean\) => void;/);
  assert.match(home, /const fullscreen = flow\.name === 'visual';/);
  assert.match(home, /onFullscreenChange\?\.\(active && fullscreen\)/);
  assert.match(
    app,
    /const \[entertainmentFullscreen, setEntertainmentFullscreen\] = useState\(false\);/,
  );
  assert.match(app, /onFullscreenChange=\{setEntertainmentFullscreen\}/);
  // 全屏时 root 黑底、顶部安全区 paddingTop 0 且黑底、demo banner 不显示
  assert.match(app, /styles\.rootFullscreen/);
  assert.match(app, /rootFullscreen: \{\s*\n\s*backgroundColor: '#000000',\s*\n\s*\},/);
  assert.match(
    app,
    /topSafeAreaFullscreen: \{\s*\n\s*paddingTop: 0,\s*\n\s*backgroundColor: '#000000',\s*\n\s*\},/,
  );
  assert.match(
    app,
    /entertainmentFullscreen\s*\?\s*styles\.topSafeAreaFullscreen\s*:\s*\{ paddingTop: insets\.top \}/,
  );
  assert.match(app, /!entertainmentFullscreen && config\?\.mode === 'demo'/);
  assert.match(app, /hidden=\{entertainmentFullscreen\}/);
});

test('T1377 进入任意 NGE 游戏自动横屏、退出恢复竖屏、主界面仍锁竖屏', () => {
  // dependency declared + version matches Expo bundledNativeModules
  assert.equal(pkg.dependencies?.['expo-screen-orientation'], '~58.0.4');
  const appJson = JSON.parse(read('app.json'));
  // app.json must allow runtime orientation changes (not fixed portrait) and
  // the expo-screen-orientation plugin starts the app in PORTRAIT_UP.
  assert.equal(appJson.expo.orientation, 'default');
  const plugins = appJson.expo.plugins ?? [];
  const orientationPlugin = plugins.find(
    (item) => Array.isArray(item) && item[0] === 'expo-screen-orientation',
  );
  assert.ok(orientationPlugin, 'app.json must register the expo-screen-orientation plugin');
  assert.equal(orientationPlugin[1]?.initialOrientation, 'PORTRAIT_UP');

  // VisualGameScreen locks landscape on mount and restores PORTRAIT_UP on exit.
  assert.match(screen, /import \* as ScreenOrientation from 'expo-screen-orientation';/);
  assert.match(
    screen,
    /ScreenOrientation\.lockAsync\(ScreenOrientation\.OrientationLock\.LANDSCAPE\)/,
  );
  assert.match(
    screen,
    /return \(\) => \{\s*\n\s*void ScreenOrientation\.lockAsync\(ScreenOrientation\.OrientationLock\.PORTRAIT_UP\)/,
  );
  // The normal app shell locks portrait up on mount (app.json now allows all).
  const app = readFileSync(path.join(appRoot, 'App.tsx'), 'utf8');
  assert.match(app, /import \* as ScreenOrientation from 'expo-screen-orientation';/);
  assert.match(
    app,
    /useEffect\(\(\) => \{\s*\n\s*void ScreenOrientation\.lockAsync\(ScreenOrientation\.OrientationLock\.PORTRAIT_UP\)/,
  );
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
