/**
 * C100-011 — 经典 100 对局页（RN）：一个 WebView 打开与 Web 壳**同一个** SPA
 * （`/games/classic/index.html?game=&seed=&mode=&difficulty=`），通过
 * `classic.hostbridge/1` 与页面通信。
 *
 * 壳是 `nini.classic.*` 的**唯一写者**：页面只经
 * `window.ReactNativeWebView.postMessage(JSON.stringify(msg))` 报
 * `hello` / `save` / `finish` / `exit`，本屏用共享的 `handleClassicNativeMessage`
 * （页面 origin 白名单 + schema + gameId，fail-closed）落库；SPA 自己不碰存储。
 *
 * 恢复上一局与 Web 壳同一套协议：URL 只带起始参数，有存档时等页面第一次
 * `hello` 之后补发一条 `classic.launch`（带 `resume` 信封），只发一次。
 *
 * 与 `VisualGameScreen` 一样，对局页吞掉 Android 系统返回键 —— 退出走游戏内
 * HUD 的「退出」（页面会回 `exit`）或本屏的返回按钮，离开即卸载 WebView。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type {
  CatalogEntry,
  LaunchMessage,
  Progress,
  SaveEnvelope,
  StoragePort,
} from '@nini/classic-games';

import {
  buildLaunchMessage,
  classicAllowedOrigins,
  classicGameUrl,
  handleClassicNativeMessage,
  hydrateClassicStore,
  originOfUrl,
} from '../entertainment/classic';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface ClassicGameScreenProps {
  /** The catalog entry being played (`entry.id` is the SPA's `gameId`). */
  entry: CatalogEntry;
  /** The stored save to resume, or null for a fresh game. */
  resume: SaveEnvelope | null;
  /** Local `YYYY-MM-DD`; a finish counts towards today's challenge. */
  today: string;
  /** The hydrated `nini.classic.*` store, or null to hydrate AsyncStorage here. */
  store: StoragePort | null;
  /** Back to the game centre (also fired by the SPA's HUD「退出」). */
  onClose(): void;
  /** Called after a finish was committed (the store is already written). */
  onProgress?(progress: Progress): void;
}

type WebViewHandle = { postMessage(data: string): void };

export function ClassicGameScreen({
  entry,
  resume,
  today,
  store,
  onClose,
  onProgress,
}: ClassicGameScreenProps) {
  const insets = useSafeAreaInsets();
  const styles = useThemedStyles(makeStyles);
  const webviewRef = useRef<WebViewHandle | null>(null);
  const launchedRef = useRef(false);
  const failedRef = useRef(false);
  const [hydrated, setHydrated] = useState<StoragePort | null>(store);
  const [ready, setReady] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // The store is synchronous once hydrated: when the caller did not pass one
  // (deep link / restored navigation), hydrate the namespace here.
  useEffect(() => {
    if (store) {
      setHydrated(store);
      return undefined;
    }
    let alive = true;
    void hydrateClassicStore(AsyncStorage).then(
      (next) => {
        if (alive) setHydrated(next);
      },
      () => {
        if (alive) setErrorText(t('classic.player.error'));
      },
    );
    return () => {
      alive = false;
    };
  }, [store]);

  const params = useMemo(
    () => ({
      gameId: entry.id,
      // A resumed game keeps its seed; a fresh one gets a new seed per mount.
      seed: resume ? resume.seed : Date.now() >>> 0,
      mode: resume ? resume.mode : ('vs-ai' as const),
      difficulty: resume ? resume.difficulty : (2 as const),
    }),
    [entry.id, resume],
  );
  const url = useMemo(() => classicGameUrl(params), [params]);
  const allowedOrigin = useMemo(() => originOfUrl(url), [url]);
  const allowedOrigins = useMemo(() => classicAllowedOrigins(), []);

  const send = useCallback((message: LaunchMessage) => {
    const handle = webviewRef.current;
    if (!handle) return;
    try {
      handle.postMessage(JSON.stringify(message));
    } catch {
      /* the host channel is best-effort; the game from the URL still plays */
    }
  }, []);

  const onMessage = useCallback(
    (event: { nativeEvent: { data: string; url?: string } }) => {
      const current = hydrated;
      if (!current) return;
      const effect = handleClassicNativeMessage(
        event.nativeEvent.data,
        event.nativeEvent.url ?? url,
        allowedOrigins,
        { store: current, today, gameId: entry.id },
      );
      if (effect.kind === 'hello') {
        setReady(true);
        if (resume && !launchedRef.current) {
          launchedRef.current = true;
          send(buildLaunchMessage(params, resume));
        }
      } else if (effect.kind === 'finish') {
        onProgress?.(effect.progress);
      } else if (effect.kind === 'exit') {
        onClose();
      }
    },
    [allowedOrigins, entry.id, hydrated, onClose, onProgress, params, resume, send, today, url],
  );

  // Android back / system back must not leave mid-game silently: same as
  // VisualGameScreen, the screen owns the exit (HUD 退出 or the back button).
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => subscription.remove();
  }, []);

  const retry = useCallback(() => {
    failedRef.current = false;
    setErrorText(null);
    setAttempt((value) => value + 1);
  }, []);

  const openExternal = useCallback(() => {
    void Linking.openURL(url).catch(() => undefined);
  }, [url]);

  const loading = !ready && errorText === null;

  return (
    <View testID="classic-game-screen" style={[styles.root, { paddingBottom: insets.bottom }]}>
      {/* The topbar is in the document flow, not an absolute overlay: the WebView
          starts at its lower edge, so the page's logical y=0 is the top of the
          playfield. (It used to float over the WebView and hide the first ~107px
          of the page, which is where the HUD rows live.) */}
      <View testID="classic-game-topbar" style={[styles.topbar, { paddingTop: insets.top }]}>
        <Pressable
          testID="classic-game-back"
          style={({ pressed }) => [styles.backButton, pressed ? styles.pressed : null]}
          onPress={onClose}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('classic.player.back')}
        >
          <Text style={styles.backText}>{t('classic.player.back')}</Text>
        </Pressable>
        <Text style={styles.title} numberOfLines={1}>
          {t('classic.player.frameTitle', { title: entry.titleZh })}
        </Text>
      </View>

      <View style={styles.stage}>
        {errorText !== null ? (
          <View style={[styles.stage, styles.centered, { paddingTop: spacing.lg }]}>
            <Text testID="classic-game-error" style={styles.errorTitle}>
              {errorText}
            </Text>
            <View style={styles.row}>
              <Pressable
                testID="classic-game-retry"
                style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
                onPress={retry}
                accessibilityRole="button"
                accessibilityLabel={t('classic.player.retry')}
              >
                <Text style={styles.buttonText}>{t('classic.player.retry')}</Text>
              </Pressable>
              <Pressable
                testID="classic-game-open-browser"
                style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
                onPress={openExternal}
                accessibilityRole="button"
                accessibilityLabel={t('classic.player.openBrowser')}
              >
                <Text style={styles.buttonText}>{t('classic.player.openBrowser')}</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <WebView
            key={attempt}
            ref={webviewRef as never}
            testID="classic-game-webview"
            style={styles.webview}
            source={{ uri: url }}
            originWhitelist={[allowedOrigin]}
            javaScriptEnabled
            domStorageEnabled
            allowsInlineMediaPlayback
            mediaPlaybackRequiresUserAction={false}
            scrollEnabled={false}
            bounces={false}
            overScrollMode="never"
            setSupportMultipleWindows={false}
            onMessage={onMessage}
            onLoadStart={() => {
              failedRef.current = false;
              setErrorText(null);
            }}
            onError={(event) => {
              failedRef.current = true;
              setErrorText(event.nativeEvent.description || t('classic.player.error'));
            }}
            onHttpError={(event) => {
              failedRef.current = true;
              setErrorText(t('classic.player.httpError', { status: event.nativeEvent.statusCode }));
            }}
            onShouldStartLoadWithRequest={(request) => {
              if (!/^https?:\/\//i.test(request.url)) return true;
              if (/^https?:\/\//i.test(request.url) && request.url.startsWith(allowedOrigin))
                return true;
              void Linking.openURL(request.url).catch(() => undefined);
              return false;
            }}
          />
        )}

        {loading ? (
          <View pointerEvents="none" style={styles.loading}>
            <ActivityIndicator color="#e8ecf4" />
            <Text style={styles.loadingText}>{t('classic.player.loading')}</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

const makeStyles = (palette: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: '#10131a' },
    stage: { flex: 1 },
    centered: {
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
    },
    webview: { flex: 1, backgroundColor: '#10131a' },
    row: { flexDirection: 'row', gap: spacing.sm },
    button: {
      minHeight: 44,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.line,
      alignItems: 'center',
      justifyContent: 'center',
    },
    buttonText: { color: palette.text, fontSize: 14 },
    pressed: { opacity: 0.6 },
    errorTitle: { color: palette.text, fontSize: 15, textAlign: 'center' },
    loading: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.xs,
    },
    loadingText: { color: '#e8ecf4', fontSize: 13 },
    topbar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingBottom: spacing.xs,
      backgroundColor: '#10131a',
    },
    backButton: {
      minHeight: 44,
      minWidth: 44,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.xs,
    },
    backText: { color: palette.text, fontSize: 14 },
    title: { flex: 1, color: palette.text, fontSize: 14, fontWeight: '600' },
  });
