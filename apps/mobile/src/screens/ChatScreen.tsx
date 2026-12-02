import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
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
import { useStore } from '../store/StoreProvider';
import type { MessageView } from '../store/reducer';
import { getSession, messagesFor, permissionsFor, sessionStatusLabel } from '../store/selectors';
import { colors, radius, spacing } from '../theme';

export interface ChatScreenProps {
  sessionId: string;
  onBack(): void;
}

export function ChatScreen({ sessionId, onBack }: ChatScreenProps) {
  const { state, phase, epoch, canUseRest, openSession, sendPrompt, abort, resolvePermission, clearError } = useStore();
  const session = getSession(state, sessionId);
  const messages = useMemo(() => messagesFor(state, sessionId), [state, sessionId]);
  const permissions = useMemo(() => permissionsFor(state, sessionId), [state, sessionId]);
  const listRef = useRef<FlatList<MessageView>>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const insets = useSafeAreaInsets();

  // v1.1 §11: cold start loads the snapshot (messages already carry parts),
  // and `epoch` bumps after a resync.required so we rebuild the same way.
  useEffect(() => {
    void openSession(sessionId);
  }, [sessionId, epoch, openSession]);

  const scrollToEnd = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: false });
  }, []);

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
  const canSend = canUseRest && phase === 'online' && text.trim().length > 0;

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={0}
    >
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12} style={({ pressed }) => (pressed ? styles.pressed : null)}>
          <Text style={styles.back}>‹ 会话</Text>
        </Pressable>
        <View style={styles.headerTexts}>
          <Text style={styles.title} numberOfLines={1}>
            {session?.title || sessionId}
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {session ? `${sessionStatusLabel(session.status)}${session.model ? ` · ${session.model}` : ''}` : '会话同步中'}
          </Text>
        </View>
        {running ? (
          <Pressable
            onPress={stop}
            disabled={aborting}
            style={({ pressed }) => [styles.stop, pressed ? styles.pressed : null]}
          >
            {aborting ? <ActivityIndicator size="small" color={colors.danger} /> : <Text style={styles.stopText}>停止</Text>}
          </Pressable>
        ) : null}
      </View>

      {state.lastError ? (
        <ErrorBanner message={state.lastError.message} code={state.lastError.code} onDismiss={clearError} />
      ) : null}
      {state.protocolTooNew ? (
        <Text style={styles.protocolNotice}>服务端协议版本高于客户端（v &gt; 1），请升级 App 后再写入。</Text>
      ) : null}

      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <MessageBubble message={item} />}
        contentContainerStyle={messages.length === 0 ? styles.emptyContainer : styles.listContainer}
        onContentSizeChange={scrollToEnd}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={styles.emptyText}>{canUseRest ? '还没有消息，发一条试试。' : '等待事件流…'}</Text>
          </View>
        }
      />

      <PermissionBar requests={permissions} onResolve={resolvePermission} />

      {!canUseRest ? (
        <Text style={styles.relayNotice}>
          relay 模式为只读事件流：发送 / 停止 / 审批需直连 service（契约 v1 §6 未定义 relay 请求通道）。
        </Text>
      ) : null}

      <View style={[styles.composer, { paddingBottom: Math.max(insets.bottom, spacing.sm) }]}>
        <TextInput
          value={text}
          onChangeText={setText}
          placeholder={canUseRest ? '给 agent 发消息…' : 'relay 模式下无法发送'}
          placeholderTextColor={colors.textFaint}
          editable={canUseRest}
          multiline
          style={styles.input}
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
          {sending ? <ActivityIndicator size="small" color="#fff" /> : <Text style={styles.sendText}>发送</Text>}
        </Pressable>
      </View>
    </KeyboardAvoidingView>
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
    borderBottomColor: colors.border,
  },
  headerTexts: {
    flex: 1,
    gap: 1,
  },
  back: {
    fontSize: 14,
    color: colors.accent,
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
  },
  subtitle: {
    fontSize: 11,
    color: colors.textFaint,
  },
  stop: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.danger,
  },
  stopText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.danger,
  },
  pressed: {
    opacity: 0.65,
  },
  listContainer: {
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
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
    color: colors.textFaint,
  },
  protocolNotice: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.xs,
    fontSize: 11,
    color: colors.warn,
  },
  relayNotice: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: 'rgba(245, 158, 11, 0.10)',
    fontSize: 11,
    lineHeight: 16,
    color: colors.warn,
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    backgroundColor: colors.bgElevated,
  },
  input: {
    flex: 1,
    maxHeight: 120,
    minHeight: 40,
    paddingHorizontal: spacing.md,
    paddingTop: 10,
    paddingBottom: 10,
    borderRadius: radius.lg,
    backgroundColor: colors.codeBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    fontSize: 14,
    lineHeight: 19,
    color: colors.text,
  },
  send: {
    paddingHorizontal: spacing.lg,
    paddingVertical: 11,
    borderRadius: radius.lg,
    backgroundColor: colors.accent,
  },
  sendDisabled: {
    opacity: 0.35,
  },
  sendText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#fff',
  },
});
