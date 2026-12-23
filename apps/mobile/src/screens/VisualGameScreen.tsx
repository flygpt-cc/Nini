import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Linking,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as ScreenOrientation from 'expo-screen-orientation';
import { WebView } from 'react-native-webview';

import {
  NGE_WEB_BASE,
  visualGameUrl,
  visualShareUrl,
  type VisualGameCard,
} from '../entertainment/visual';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * NGE 视觉游戏详情页 (T1349) — full-screen in-app WebView.
 *
 * The hosted player (`NGE_WEB_BASE?pack=…&mode=…`) starts the pack itself, so
 * there is no iframe host and no postMessage: the card's URL is the whole
 * contract. The page owns the three honest states the old placeholder lacked:
 *   - loading   → spinner + 「正在加载游戏…」 over the black stage
 *   - error     → readable message + 「重试」 + 「在浏览器打开」
 *   - no URL    → 「此端暂不支持」 (a PICO/desktop-only card never opens silently)
 *
 * T1351: the game is immersive — the WebView fills the whole screen (status bar
 * hidden, no layout-height header) and a translucent floating bar sits over the
 * top edge with 退出 / title / 分享. 分享 shares the standalone H5 share page
 * (`/game/<slug>.html`, T1353) whose Open Graph tags provide the card title /
 * description / image; iOS gets the URL as a URL activity item, Android gets it
 * as message text. The WebView itself still loads the runtime URL directly.
 *
 * Leaving the page unmounts the WebView, which stops the game loop and its
 * WebAudio. Only the player's own host is allowed inside the WebView; any
 * other link is handed to the system browser.
 *
 * T1352:
 *   - the floating bar sits at the very top edge (no `insets.top`) and hides
 *     itself after 2.5 s or as soon as the player touches the game; a small
 *     transparent hotspot at the top centre (testID `visual-game-bar-reveal`)
 *     brings it back, and the error state keeps it visible;
 *   - swipe / system back must not leave the game: the screen swallows
 *     `hardwareBackPress` while mounted, and `EntertainmentScreen` no longer
 *     wraps it in `DetailBack` (which would add `SwipeBack` on iOS).
 *
 * T1355: users reported "退出和分享看不到" — the T1352 timer started at mount,
 * so it had already expired while the 31 MB wasm was still loading, and the
 * hidden reveal hotspot was invisible and sat in the notch / Dynamic Island.
 *   - loading / error keep the bar visible and never start the auto-hide
 *     timer; only `status === 'ready'` starts a 5 s timer (was 2.5 s);
 *   - `hideBar` only hides while ready (touching the loading screen keeps it);
 *   - the hidden reveal handle is a small visible translucent pill (48×22,
 *     three dots) placed below the safe area (`insets.top + spacing.xs`) so it
 *     never lands on the Dynamic Island / notch.
 *
 * T1377: every NGE visual game is landscape, so the screen locks the device to
 * landscape while mounted (app.json allows all orientations) and restores
 * PORTRAIT_UP when it unmounts / exits; the normal app shell locks portrait
 * on mount, so every other screen stays portrait.
 *
 * T1354: the WebView is truly edge-to-edge (`contentInsetAdjustmentBehavior=
 * "never"`, `automaticallyAdjustContentInsets={false}`, zero `contentInset`,
 * `overScrollMode="never"`); the runtime HTML uses `viewport-fit=cover` and
 * fills the entire screen itself, so the game canvas reaches the notch and the
 * bottom edge on every phone.
 */
type LoadStatus = 'loading' | 'ready' | 'error';

/** Host of an absolute URL, `''` when unparseable (no `URL` polyfill on RN). */
function hostOf(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#:]+)/i.exec(url);
  return match ? match[1].toLowerCase() : '';
}

function isInlineUrl(url: string): boolean {
  return url === 'about:blank' || url.startsWith('data:') || url.startsWith('blob:');
}

export function VisualGameScreen({
  card,
  onClose,
  baseUrl,
}: {
  card: VisualGameCard;
  /** Leaves the page (only the floating bar's 退出 button; swipe/back is blocked). */
  onClose: () => void;
  /** Player entry override (tests / staging); defaults to `NGE_WEB_BASE`. */
  baseUrl?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const url = useMemo(() => visualGameUrl(card, baseUrl ? { baseUrl } : {}), [card, baseUrl]);
  // T1353: share the static H5 share page (OG card), never the bare runtime URL.
  const shareUrl = useMemo(() => visualShareUrl(card), [card]);
  const allowedHost = useMemo(() => hostOf(url ?? NGE_WEB_BASE), [url]);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<LoadStatus>(url ? 'loading' : 'error');
  const [errorText, setErrorText] = useState<string | null>(null);
  // `onLoadEnd` also fires after a failed load; a ref keeps it from clearing
  // the error state that `onError` / `onHttpError` just set.
  const failed = useRef(false);
  // T1352: the floating bar auto-hides while playing; a top-centre handle
  // brings it back. Error keeps it visible so 退出 is always reachable.
  // T1355: only a ready game starts the 5 s timer (loading / error keep the
  // bar visible — the wasm load used to outlast the old 2.5 s timer).
  const [barVisible, setBarVisible] = useState(true);
  const hideBar = useCallback(() => {
    if (status !== 'ready') return;
    setBarVisible(false);
  }, [status]);
  const showBar = useCallback(() => setBarVisible(true), []);

  useEffect(() => {
    if (!barVisible || status !== 'ready') return undefined;
    const timer = setTimeout(() => setBarVisible(false), 5000);
    return () => clearTimeout(timer);
  }, [barVisible, status]);

  useEffect(() => {
    if (status === 'error') setBarVisible(true);
  }, [status, barVisible]);

  // T1352: Android back key / system back gesture must not leave the game —
  // only the floating bar's 退出 does. Swallow the event while mounted.
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => subscription.remove();
  }, []);

  // T1377: NGE games are landscape side-scrollers — rotate to landscape while
  // this screen is mounted and restore portrait when leaving (unmount / exit).
  useEffect(() => {
    void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE).catch(
      () => undefined,
    );
    return () => {
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(
        () => undefined,
      );
    };
  }, []);

  const reload = useCallback(() => {
    failed.current = false;
    setErrorText(null);
    setStatus('loading');
    setAttempt((value) => value + 1);
  }, []);

  const openExternal = useCallback(() => {
    if (!url) return;
    void Linking.openURL(url).catch(() => undefined);
  }, [url]);

  // Share the static H5 share page (works in a browser / WeChat, with a full
  // title / description / image card). iOS needs the URL as an NSURL activity
  // item (`url` + `subject` option); Android ignores `url` and reads `message`,
  // so it gets the same link text. Hidden when the card has no share URL.
  const share = useCallback(() => {
    if (!shareUrl) return;
    const content =
      Platform.OS === 'ios'
        ? { title: card.title, url: shareUrl, subject: card.title }
        : { title: card.title, message: shareUrl };
    const options = Platform.OS === 'ios' ? { subject: card.title } : undefined;
    void Share.share(content, options).catch(() => {
      Alert.alert(
        t('entertainment.visual.shareFailedTitle'),
        t('entertainment.visual.shareFailedBody'),
      );
    });
  }, [card.title, shareUrl]);

  const handleLoadStart = useCallback(() => {
    failed.current = false;
    setErrorText(null);
    setStatus('loading');
  }, []);

  const handleLoadEnd = useCallback(() => {
    if (failed.current) return;
    setStatus('ready');
  }, []);

  const handleError = useCallback((description: string) => {
    failed.current = true;
    setErrorText(description.trim() || t('entertainment.visual.error'));
    setStatus('error');
  }, []);

  const handleHttpError = useCallback((statusCode: number) => {
    failed.current = true;
    setErrorText(t('entertainment.visual.httpError', { status: statusCode }));
    setStatus('error');
  }, []);

  // Keep the player on its own host; anything else opens in the system
  // browser instead of replacing the game inside the WebView.
  const handleShouldStart = useCallback(
    (request: { url: string }): boolean => {
      const target = request.url;
      if (isInlineUrl(target)) return true;
      if (hostOf(target) === allowedHost) return true;
      if (/^https?:\/\//i.test(target)) void Linking.openURL(target).catch(() => undefined);
      return false;
    },
    [allowedHost],
  );

  const openBrowserButton = (testID: string) => (
    <Pressable
      testID={testID}
      style={({ pressed }) => [styles.secondary, pressed ? styles.pressed : null]}
      onPress={openExternal}
      accessibilityRole="button"
      accessibilityLabel={t('entertainment.visual.openBrowser')}
    >
      <Text style={styles.secondaryText}>{t('entertainment.visual.openBrowser')}</Text>
    </Pressable>
  );

  return (
    <View testID="visual-game-screen" style={styles.root}>
      <StatusBar hidden />
      {url ? (
        <View
          style={styles.stage}
          onTouchStart={hideBar}
          onTouchMove={hideBar}
          onStartShouldSetResponderCapture={() => false}
        >
          {status !== 'error' ? (
            <WebView
              key={attempt}
              testID="visual-game-webview"
              source={{ uri: url }}
              style={styles.webview}
              originWhitelist={['https://*']}
              javaScriptEnabled
              domStorageEnabled
              allowsInlineMediaPlayback
              mediaPlaybackRequiresUserAction={false}
              allowsFullscreenVideo
              allowsBackForwardNavigationGestures={false}
              setSupportMultipleWindows={false}
              scrollEnabled={false}
              bounces={false}
              // T1354: true edge-to-edge on iOS/Android — the WebView must not
              // inset its content for the safe area (the runtime reads
              // env(safe-area-inset-top) itself and shifts the HUD instead).
              contentInsetAdjustmentBehavior="never"
              automaticallyAdjustContentInsets={false}
              contentInset={{ top: 0, left: 0, bottom: 0, right: 0 }}
              overScrollMode="never"
              onTouchStart={hideBar}
              onTouchMove={hideBar}
              onLoadStart={handleLoadStart}
              onLoadEnd={handleLoadEnd}
              onError={(event) => handleError(event.nativeEvent.description)}
              onHttpError={(event) => handleHttpError(event.nativeEvent.statusCode)}
              onShouldStartLoadWithRequest={handleShouldStart}
            />
          ) : null}

          {status === 'loading' ? (
            <View testID="visual-game-loading" style={styles.overlay} pointerEvents="none">
              <ActivityIndicator color="#ffffff" />
              <Text style={styles.overlayText}>{t('entertainment.visual.loading')}</Text>
            </View>
          ) : null}

          {status === 'error' ? (
            <View
              testID="visual-game-error"
              style={[styles.overlay, styles.overlayOpaque, { paddingTop: insets.top + 64 }]}
            >
              <Text style={styles.errorTitle}>{t('entertainment.visual.error')}</Text>
              {errorText ? <Text style={styles.errorBody}>{errorText}</Text> : null}
              <View style={styles.errorActions}>
                <Pressable
                  testID="visual-game-retry"
                  style={({ pressed }) => [styles.primary, pressed ? styles.pressed : null]}
                  onPress={reload}
                  accessibilityRole="button"
                  accessibilityLabel={t('entertainment.visual.retry')}
                >
                  <Text style={styles.primaryText}>{t('entertainment.visual.retry')}</Text>
                </Pressable>
                {openBrowserButton('visual-game-error-open-browser')}
              </View>
            </View>
          ) : null}
        </View>
      ) : (
        <View
          testID="visual-game-unsupported"
          style={[styles.stage, styles.unsupported, { paddingTop: insets.top + 64 }]}
        >
          <Text style={styles.errorTitle}>{t('entertainment.visual.unsupportedTitle')}</Text>
          <Text style={styles.errorBody}>{t('entertainment.visual.unsupportedBody')}</Text>
        </View>
      )}

      {barVisible ? (
        <View testID="visual-game-floating-bar" style={styles.floatBar} pointerEvents="box-none">
          <Pressable
            testID="visual-game-exit"
            style={({ pressed }) => [styles.floatButton, pressed ? styles.pressed : null]}
            onPress={onClose}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('entertainment.visual.exit')}
          >
            <Text style={styles.floatAction}>{t('entertainment.visual.exit')}</Text>
          </Pressable>
          <Text style={styles.floatTitle} numberOfLines={1}>
            {card.title}
          </Text>
          {shareUrl ? (
            <Pressable
              testID="visual-game-share"
              style={({ pressed }) => [styles.floatButton, pressed ? styles.pressed : null]}
              onPress={share}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('entertainment.visual.share')}
            >
              <Text style={styles.floatAction}>{t('entertainment.visual.share')}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <Pressable
          testID="visual-game-bar-reveal"
          style={[styles.barReveal, { top: insets.top + spacing.xs }]}
          onPress={showBar}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('entertainment.visual.showControls')}
        >
          {/* T1355: visible pill handle (three dots) — the old transparent
              hotspot was undiscoverable and landed in the notch / island. */}
          <View style={styles.barRevealPill} pointerEvents="none">
            <View style={styles.barRevealDot} />
            <View style={styles.barRevealDot} />
            <View style={styles.barRevealDot} />
          </View>
        </Pressable>
      )}
    </View>
  );
}

const makeStyles = (palette: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: '#000000' },
    pressed: { opacity: 0.6 },
    stage: { flex: 1, backgroundColor: '#000000' },
    webview: { flex: 1, backgroundColor: '#000000' },
    // T1352: pinned to the very top edge (no safe-area offset) so the bar does
    // not float in the middle of the notch / status-bar area.
    floatBar: {
      position: 'absolute',
      top: spacing.xs,
      left: spacing.sm,
      right: spacing.sm,
      zIndex: 10,
      elevation: 10,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      minHeight: 44,
      paddingHorizontal: spacing.sm,
      borderRadius: 999,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255,255,255,0.28)',
      backgroundColor: 'rgba(0,0,0,0.55)',
    },
    floatButton: {
      minHeight: 44,
      minWidth: 44,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.xs,
    },
    // T1352: top-centre hotspot that brings the hidden bar back; T1355: it is
    // now a visible pill handle placed below the safe area (inline `top`), so
    // it is discoverable and touchable outside the Dynamic Island / notch.
    // Never intercepts game gestures while the bar is visible (only rendered
    // when hidden).
    barReveal: {
      position: 'absolute',
      top: 0,
      left: '50%',
      marginLeft: -60,
      width: 120,
      height: 44,
      zIndex: 11,
      elevation: 11,
      alignItems: 'flex-start',
      justifyContent: 'center',
      backgroundColor: 'transparent',
    },
    barRevealPill: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      width: 48,
      height: 22,
      borderRadius: 999,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255,255,255,0.28)',
      backgroundColor: 'rgba(0,0,0,0.55)',
    },
    barRevealDot: {
      width: 4,
      height: 4,
      borderRadius: 2,
      backgroundColor: 'rgba(255,255,255,0.85)',
    },
    floatAction: { fontSize: 13, fontWeight: '600', color: '#ffffff' },
    floatTitle: {
      flex: 1,
      minWidth: 0,
      fontSize: 13,
      fontWeight: '600',
      color: 'rgba(255,255,255,0.92)',
      textAlign: 'center',
    },
    overlay: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      padding: spacing.xl,
    },
    overlayOpaque: { backgroundColor: palette.bg },
    overlayText: { fontSize: 13, color: '#ffffff' },
    unsupported: {
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      padding: spacing.xl,
      backgroundColor: palette.bg,
    },
    errorTitle: { fontSize: 15, fontWeight: '600', color: palette.text, textAlign: 'center' },
    errorBody: { fontSize: 12, lineHeight: 18, color: palette.muted, textAlign: 'center' },
    errorActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.md,
    },
    primary: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: palette.primary,
    },
    primaryText: { fontSize: 13, fontWeight: '600', color: palette.onPrimary },
    secondary: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.lineStrong,
    },
    secondaryText: { fontSize: 13, color: palette.muted },
  });
