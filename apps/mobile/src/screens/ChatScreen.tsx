import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ErrorBanner } from '../components/ErrorBanner';
import { MessageBubble } from '../components/MessageBubble';
import { PermissionBar } from '../components/PermissionBar';
import { t } from '../i18n';
import { useKeyboardInset } from '../keyboard/useKeyboardInset';
import { useStore } from '../store/StoreProvider';
import type { MessageView } from '../store/reducer';
import { getSession, messagesFor, permissionsFor, sessionStatusLabel } from '../store/selectors';
import { colors, radius, spacing } from '../theme';

export interface ChatScreenProps {
  sessionId: string;
  onBack(): void;
}

export function ChatScreen({ sessionId, onBack }: ChatScreenProps) {
  const {
    state,
    phase,
    epoch,
    canUseRest,
    transport,
    openSession,
    loadOlder,
    permissionFlash,
    sendPrompt,
    abort,
    resolvePermission,
    clearError,
    clearNotice,
  } = useStore();
  const session = getSession(state, sessionId);
  const messages = useMemo(() => messagesFor(state, sessionId), [state, sessionId]);
  // The list is inverted: index 0 renders at the bottom, so `data[0]` is the
  // newest message and the FlatList opens *on* the latest turn (offset 0) with
  // no `scrollToEnd` guesswork. `onEndReached` then means "scrolled to the top".
  const newestFirst = useMemo(() => [...messages].reverse(), [messages]);
  const history = state.history[sessionId];
  const permissions = useMemo(() => permissionsFor(state, sessionId), [state, sessionId]);
  const listRef = useRef<FlatList<MessageView>>(null);
  const atBottomRef = useRef(true);
  const buttonShownRef = useRef(false);
  const jumpOpacity = useRef(new Animated.Value(0)).current;
  const [text, setText] = useState('');
  const [jumpVisible, setJumpVisibleState] = useState(false);
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const insets = useSafeAreaInsets();

  // v1.1 §11: cold start loads the snapshot (messages already carry parts),
  // and `epoch` bumps after a resync.required so we rebuild the same way.
  // v1.2 §15: in relay mode the snapshot is an RPC, so wait for the channel.
  useEffect(() => {
    if (phase !== 'online') return;
    void openSession(sessionId);
  }, [sessionId, epoch, phase, openSession]);

  /** Inverted list ⇒ offset 0 is the newest message. */
  const scrollToLatest = useCallback((animated: boolean) => {
    listRef.current?.scrollToOffset({ offset: 0, animated });
  }, []);

  // Background = no animation frames. Stop the jump-button timing when the app
  // leaves `online` (AppState pause); local state is kept for the return.
  useEffect(() => {
    if (phase !== 'online') jumpOpacity.stopAnimation();
  }, [phase, jumpOpacity]);

  const setJumpVisible = useCallback(
    (visible: boolean) => {
      if (buttonShownRef.current === visible) return;
      buttonShownRef.current = visible;
      setJumpVisibleState(visible);
      Animated.timing(jumpOpacity, {
        toValue: visible ? 1 : 0,
        duration: 160,
        useNativeDriver: true,
      }).start();
    },
    [jumpOpacity],
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.y;
      // Inverted: 0 = at the newest message.
      atBottomRef.current = offset < 48;
      setJumpVisible(offset > 320);
    },
    [setJumpVisible],
  );

  const onContentSizeChange = useCallback(() => {
    // A new message while the user is at the tail keeps the view on the tail.
    if (atBottomRef.current) scrollToLatest(false);
  }, [scrollToLatest]);

  const onEndReached = useCallback(() => {
    // Inverted list: the "end" is the visual top — fetch the previous page.
    void loadOlder(sessionId);
  }, [loadOlder, sessionId]);

  const send = useCallback(async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    const ok = await sendPrompt(sessionId, value);
    setSending(false);
    if (ok) setText('');
  }, [sending, sendPrompt, sessionId, text]);

  const stop = useCallback(async () => {
    setAborting(true);
    await abort(sessionId);
    setAborting(false);
  }, [abort, sessionId]);

  const running = session?.status === 'running';
  const ready = canUseRest && phase === 'online';
  const canSend = ready && text.trim().length > 0;

  // Bottom padding = real keyboard overlap (0 when hidden / floating), so the
  // list shrinks from the bottom and the inverted FlatList stays at offset 0
  // with the newest message directly above the composer.
  const keyboard = useKeyboardInset();
  const keyboardVisible = keyboard.inset > 0;

  return (
    <View style={[styles.flex, { paddingBottom: keyboard.inset }]}>
      <View style={styles.header}>
        <Pressable
          onPress={onBack}
          hitSlop={12}
          style={({ pressed }) => (pressed ? styles.pressed : null)}
        >
          <Text style={styles.back}>{t('mobile.chat.back')}</Text>
        </Pressable>
        <View style={styles.headerTexts}>
          <Text style={styles.title} numberOfLines={1}>
            {session?.title || sessionId}
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {session
              ? `${sessionStatusLabel(session.status)}${session.model ? ` · ${session.model}` : ''}`
              : t('mobile.chat.syncing')}
          </Text>
        </View>
        {running ? (
          <Pressable
            onPress={stop}
            disabled={aborting}
            style={({ pressed }) => [styles.stop, pressed ? styles.pressed : null]}
          >
            {aborting ? (
              <ActivityIndicator size="small" color={colors.error} />
            ) : (
              <Text style={styles.stopText}>{t('action.stop')}</Text>
            )}
          </Pressable>
        ) : null}
      </View>

      {state.lastError ? (
        <ErrorBanner
          message={state.lastError.message}
          code={state.lastError.code}
          retryable={state.lastError.retryable}
          onDismiss={clearError}
        />
      ) : null}
      {state.protocolTooNew ? (
        <Text style={styles.protocolNotice}>{t('mobile.chat.protocolTooNew')}</Text>
      ) : null}
      {state.lastNotice ? (
        <Pressable onPress={clearNotice} style={styles.systemNotice}>
          <Text style={styles.systemNoticeText}>{state.lastNotice.text}</Text>
          <Text style={styles.systemNoticeClose}>✕</Text>
        </Pressable>
      ) : null}

      <View style={styles.listWrap}>
        <FlatList
          ref={listRef}
          data={newestFirst}
          inverted
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <MessageBubble message={item} />}
          contentContainerStyle={
            newestFirst.length === 0 ? styles.emptyContainer : styles.listContainer
          }
          onContentSizeChange={onContentSizeChange}
          onScroll={onScroll}
          scrollEventThrottle={16}
          onEndReached={onEndReached}
          onEndReachedThreshold={0.3}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={7}
          ListFooterComponent={
            history?.loading ? (
              <View style={styles.pagingHint}>
                <ActivityIndicator size="small" color={colors.muted} />
                <Text style={styles.emptyText}>{t('empty.history.loading')}</Text>
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            <View style={styles.empty}>
              <Text style={styles.emptyText}>
                {ready ? t('empty.messages') : t('mobile.chat.waitReady')}
              </Text>
            </View>
          }
        />
        <Animated.View
          pointerEvents={jumpVisible ? 'auto' : 'none'}
          style={[styles.jumpWrap, { opacity: jumpOpacity }]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('mobile.chat.jump')}
            onPress={() => scrollToLatest(true)}
            style={({ pressed }) => [styles.jumpButton, pressed ? styles.pressed : null]}
          >
            <Text style={styles.jumpIcon}>↓</Text>
          </Pressable>
        </Animated.View>
      </View>

      <PermissionBar requests={permissions} onResolve={resolvePermission} flash={permissionFlash} />

      {transport === 'relay' ? (
        <Text style={styles.relayHint}>{t('mobile.chat.relayHint')}</Text>
      ) : null}

      <View
        style={[
          styles.composer,
          {
            // Keyboard up: the screen already carries the keyboard overlap, so
            // only an 8pt breathing room is added. Hidden: respect the home
            // indicator so the input never sits under it.
            paddingBottom: keyboardVisible ? spacing.sm : Math.max(insets.bottom, spacing.sm),
          },
        ]}
      >
        <TextInput
          value={text}
          onChangeText={setText}
          placeholder={ready ? t('mobile.chat.input') : t('mobile.chat.inputOffline')}
          placeholderTextColor={colors.faint}
          editable={ready}
          multiline
          onFocus={() => setInputFocused(true)}
          onBlur={() => setInputFocused(false)}
          style={[styles.input, inputFocused ? styles.inputFocused : null]}
        />
        <Pressable
          onPress={send}
          disabled={!canSend || sending}
          style={({ pressed }) => [
            styles.send,
            !canSend ? styles.sendDisabled : null,
            pressed ? styles.pressed : null,
          ]}
        >
          {sending ? (
            <ActivityIndicator size="small" color={colors.onPrimary} />
          ) : (
            <Text style={styles.sendText}>{t('action.send')}</Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  headerTexts: {
    flex: 1,
    gap: 1,
  },
  back: {
    fontSize: 14,
    color: colors.indigoText,
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
  },
  subtitle: {
    fontSize: 11,
    color: colors.faint,
  },
  stop: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.error,
  },
  stopText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.error,
  },
  pressed: {
    opacity: 0.65,
  },
  listWrap: {
    flex: 1,
  },
  listContainer: {
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
  },
  pagingHint: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
  },
  jumpWrap: {
    position: 'absolute',
    right: spacing.md,
    bottom: spacing.md,
  },
  jumpButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  jumpIcon: {
    fontSize: 18,
    lineHeight: 20,
    color: colors.text,
  },
  emptyContainer: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  empty: {
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 12,
    color: colors.faint,
  },
  protocolNotice: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.xs,
    fontSize: 11,
    color: colors.warn,
  },
  systemNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warn,
  },
  systemNoticeText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    color: colors.text,
  },
  systemNoticeClose: {
    fontSize: 13,
    color: colors.muted,
  },
  relayHint: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.xs,
    fontSize: 10,
    lineHeight: 15,
    color: colors.faint,
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
    backgroundColor: colors.surface,
  },
  input: {
    flex: 1,
    maxHeight: 120,
    minHeight: 40,
    paddingHorizontal: spacing.md,
    paddingTop: 10,
    paddingBottom: 10,
    borderRadius: radius.lg,
    backgroundColor: colors.inlineCodeBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    fontSize: 14,
    lineHeight: 19,
    color: colors.text,
  },
  inputFocused: {
    borderColor: colors.indigo,
  },
  send: {
    paddingHorizontal: spacing.lg,
    paddingVertical: 11,
    borderRadius: radius.lg,
    backgroundColor: colors.primary,
  },
  sendDisabled: {
    opacity: 0.35,
  },
  sendText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.onPrimary,
  },
});
