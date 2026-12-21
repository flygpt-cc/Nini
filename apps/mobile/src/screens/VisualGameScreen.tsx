import { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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
import { WebView } from 'react-native-webview';

import { NGE_WEB_BASE, visualGameUrl, type VisualGameCard } from '../entertainment/visual';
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
 * top edge with 退出 / title / 分享. 分享 shares the standalone H5 player URL
 * (the same `?pack=…&mode=…` link a browser opens), via the OS share sheet;
 * iOS gets the URL as a URL activity item, Android gets it as message text.
 *
 * Leaving the page unmounts the WebView, which stops the game loop and its
 * WebAudio. Only the player's own host is allowed inside the WebView; any
 * other link is handed to the system browser.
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
  /** Leaves the page (floating bar exit; DetailBack swipe / hardware back call the same). */
  onClose: () => void;
  /** Player entry override (tests / staging); defaults to `NGE_WEB_BASE`. */
  baseUrl?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const url = useMemo(() => visualGameUrl(card, baseUrl ? { baseUrl } : {}), [card, baseUrl]);
  const allowedHost = useMemo(() => hostOf(url ?? NGE_WEB_BASE), [url]);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<LoadStatus>(url ? 'loading' : 'error');
  const [errorText, setErrorText] = useState<string | null>(null);
  // `onLoadEnd` also fires after a failed load; a ref keeps it from clearing
  // the error state that `onError` / `onHttpError` just set.
  const failed = useRef(false);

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

  // Share the standalone H5 player link (works in a browser / WeChat). iOS
  // needs the URL as an NSURL activity item (`url` + `subject` option);
  // Android ignores `url` and reads `message`, so it gets the same link text.
  const share = useCallback(() => {
    if (!url) return;
    const content =
      Platform.OS === 'ios'
        ? { title: card.title, url, subject: card.title }
        : { title: card.title, message: url };
    const options = Platform.OS === 'ios' ? { subject: card.title } : undefined;
    void Share.share(content, options).catch(() => {
      Alert.alert(
        t('entertainment.visual.shareFailedTitle'),
        t('entertainment.visual.shareFailedBody'),
      );
    });
  }, [card.title, url]);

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
        <View style={styles.stage}>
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

      <View
        testID="visual-game-floating-bar"
        style={[styles.floatBar, { top: insets.top + spacing.xs }]}
        pointerEvents="box-none"
      >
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
        {url ? (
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
    </View>
  );
}

const makeStyles = (palette: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: '#000000' },
    pressed: { opacity: 0.6 },
    stage: { flex: 1, backgroundColor: '#000000' },
    webview: { flex: 1, backgroundColor: '#000000' },
    floatBar: {
      position: 'absolute',
      left: spacing.md,
      right: spacing.md,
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
