import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollViewInstance,
} from 'react-native';
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { PtyHandle } from '@nini/sdk-ts';

import { t } from '../i18n';
import { useKeyboardInset } from '../keyboard/useKeyboardInset';
import { useStore } from '../store/StoreProvider';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { createTerminalBuffer, feedTerminal, type TerminalBuffer } from '../terminal/ansi';
import { CTRL_C, submitLine } from '../terminal/input';
import { estimateTerminalSize, type TerminalSize } from '../terminal/size';

export interface TerminalScreenProps {
  onBack(): void;
  /** Starting directory; omit to let the service pick (workspace root). */
  cwd?: string;
}

type TerminalStatus = 'connecting' | 'ready' | 'closed' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One PTY per visit.
 *
 * Lifecycle, deliberately aligned with the store's battery bridge:
 *   - mount → `api.openPty({cols, rows})` (direct: `POST /api/pty` + `/api/pty/{id}`
 *     WS; relay: `pty.open` + `pty.data` on the bridged socket — same SDK call);
 *   - unmount (navigating back) → `handle.close()`, the service reaps the shell;
 *   - app backgrounded → the store suspends the socket, the handle reports
 *     `disconnected`; foreground → reconnect automatically if we are still open;
 *   - rotation / window resize → `resize(cols, rows)` on the live handle;
 *   - the shell exits (`pty.exit`) → keep the transcript, show reconnect.
 *
 * Input is line-oriented on purpose (`\n` per submit) plus a Ctrl+C button:
 * per-keystroke input needs a hardware keyboard path the phone does not have.
 */
export function TerminalScreen({ onBack, cwd }: TerminalScreenProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { api, phase, canUseRest, transport } = useStore();
  const ready = canUseRest && phase === 'online';
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardInset();
  const { width, height } = useWindowDimensions();

  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [output, setOutput] = useState('');
  const [draft, setDraft] = useState('');

  const bufferRef = useRef<TerminalBuffer>(createTerminalBuffer());
  const handleRef = useRef<PtyHandle | null>(null);
  const connectSeq = useRef(0);
  /**
   * Direct mode has no `pty.close` frame on `/api/pty/{id}` (contract §18 keeps
   * the close control on the relay bridge only), so the shell is asked to exit
   * before the socket goes away; relay mode's `close()` already sends
   * `pty.close` and the service reaps the process group.
   */
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const closeHandle = useCallback((handle: PtyHandle | null) => {
    if (!handle) return;
    if (transportRef.current === 'direct') {
      try {
        handle.write('exit\n');
      } catch {
        /* already gone */
      }
    }
    handle.close();
  }, []);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const atBottomRef = useRef(true);
  const sizeRef = useRef<TerminalSize>(estimateTerminalSize(width, height));

  const size = useMemo(() => estimateTerminalSize(width, height), [width, height]);

  const scrollToEnd = useCallback(() => {
    if (atBottomRef.current) scrollRef.current?.scrollToEnd({ animated: false });
  }, []);

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const distance = contentSize.height - layoutMeasurement.height - contentOffset.y;
    atBottomRef.current = distance < 24;
  }, []);

  const connect = useCallback(async () => {
    const client = api;
    const seq = (connectSeq.current += 1);
    closeHandle(handleRef.current);
    handleRef.current = null;
    setExitCode(null);
    setError(null);

    if (!client) {
      setStatus('error');
      setError(t('terminal.unavailable'));
      return;
    }

    setStatus('connecting');
    try {
      const handle = await client.openPty({
        cols: sizeRef.current.cols,
        rows: sizeRef.current.rows,
        ...(cwd ? { cwd } : {}),
      });
      if (seq !== connectSeq.current) {
        closeHandle(handle);
        return;
      }
      handleRef.current = handle;
      setStatus('ready');
      bufferRef.current = createTerminalBuffer();
      setOutput('');

      handle.onData((chunk) => {
        bufferRef.current = feedTerminal(bufferRef.current, chunk);
        setOutput(bufferRef.current.text);
      });
      handle.onExit((code) => {
        if (handleRef.current !== handle) return;
        handleRef.current = null;
        // `pty.exit` rides the same socket: drop it so a reconnect starts clean.
        handle.close();
        setExitCode(code);
        setStatus('closed');
      });
      handle.onStatus((next) => {
        if (next !== 'disconnected') return;
        if (handleRef.current !== handle) return;
        handleRef.current = null;
        setStatus('closed');
      });
    } catch (cause) {
      if (seq !== connectSeq.current) return;
      setStatus('error');
      setError(errorText(cause));
    }
  }, [api, cwd, closeHandle]);

  // Connect once the transport is usable; in demo mode `openPty` rejects and the
  // banner says the terminal needs a real service.
  useEffect(() => {
    if (!ready) return;
    void connect();
    // Re-run when the client object changes (a new connection), not on every
    // render: `connect` is re-created with `api`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, api]);

  // Leaving the screen closes the shell; a late `openPty` reply is discarded.
  useEffect(() => {
    return () => {
      connectSeq.current += 1;
      closeHandle(handleRef.current);
      handleRef.current = null;
    };
  }, [closeHandle]);

  // Foreground: if we are still on this screen and the link dropped while the
  // app slept, bring it back without a tap.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active' && ready && handleRef.current === null) void connect();
    });
    return () => subscription.remove();
  }, [connect, ready]);

  // Keep the PTY grid in sync with the pane (rotation, iPad resize, split view).
  useEffect(() => {
    sizeRef.current = size;
    handleRef.current?.resize(size.cols, size.rows);
  }, [size]);

  const write = useCallback((data: string) => {
    if (!data) return;
    handleRef.current?.write(data);
  }, []);

  const send = useCallback(() => {
    const submission = submitLine(draft);
    if (!submission.payload) return;
    write(submission.payload);
    setDraft('');
    atBottomRef.current = true;
  }, [draft, write]);

  const clear = useCallback(() => {
    bufferRef.current = createTerminalBuffer();
    setOutput('');
  }, []);

  const offline = status === 'closed' || status === 'error';
  const statusText =
    status === 'connecting'
      ? t('terminal.connecting')
      : status === 'ready'
        ? t('terminal.ready')
        : status === 'error'
          ? error || t('terminal.error')
          : exitCode !== null
            ? t('terminal.exit', { code: exitCode })
            : t('terminal.dropped');

  return (
    <View style={[styles.flex, { paddingBottom: keyboard.inset }]}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12} style={({ pressed }) => (pressed ? styles.pressed : null)}>
          <Text style={styles.back}>{t('mobile.chat.back')}</Text>
        </Pressable>
        <Text style={styles.title} numberOfLines={1}>
          {t('terminal.title')}
        </Text>
        <View style={styles.headerSpacer} />
        <Pressable
          onPress={clear}
          accessibilityRole="button"
          accessibilityLabel={t('terminal.clear')}
          style={({ pressed }) => [styles.chip, pressed ? styles.pressed : null]}
        >
          <Text style={styles.chipText}>{t('terminal.clear')}</Text>
        </Pressable>
        {offline ? (
          <Pressable
            onPress={() => void connect()}
            accessibilityRole="button"
            accessibilityLabel={t('terminal.reconnect')}
            style={({ pressed }) => [styles.chip, styles.chipAccent, pressed ? styles.pressed : null]}
          >
            <Text style={styles.chipAccentText}>{t('terminal.reconnect')}</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.statusRow}>
        {status === 'connecting' ? (
          <ActivityIndicator size="small" color={colors.muted} />
        ) : (
          <View
            style={[
              styles.dot,
              status === 'ready' ? styles.dotReady : null,
              status === 'error' ? styles.dotError : null,
            ]}
          />
        )}
        <Text style={[styles.statusText, offline ? styles.statusTextOffline : null]} numberOfLines={2}>
          {statusText}
        </Text>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.outputWrap}
        contentContainerStyle={styles.outputInner}
        onScroll={onScroll}
        scrollEventThrottle={16}
        onContentSizeChange={scrollToEnd}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <Text style={styles.output} selectable>
          {output || (status === 'ready' ? '' : ' ')}
        </Text>
      </ScrollView>

      <View style={[styles.inputRow, { paddingBottom: Math.max(insets.bottom, spacing.sm) }]}>
        <Text style={styles.prompt}>{'>'}</Text>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          onSubmitEditing={send}
          editable={!offline}
          placeholder={t('terminal.placeholder')}
          placeholderTextColor={colors.faint}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          autoComplete="off"
          returnKeyType="send"
          submitBehavior="submit"
          testID="terminal-input"
        />
        <Pressable
          onPress={() => write(CTRL_C)}
          disabled={offline}
          accessibilityRole="button"
          accessibilityLabel={t('terminal.ctrlC')}
          style={({ pressed }) => [
            styles.keyButton,
            offline ? styles.disabled : null,
            pressed ? styles.pressed : null,
          ]}
        >
          <Text style={styles.keyText}>^C</Text>
        </Pressable>
        <Pressable
          onPress={send}
          disabled={offline || draft.length === 0}
          accessibilityRole="button"
          accessibilityLabel={t('action.send')}
          style={({ pressed }) => [
            styles.sendButton,
            offline || draft.length === 0 ? styles.disabled : null,
            pressed ? styles.pressed : null,
          ]}
          testID="terminal-send"
        >
          <Text style={styles.sendText}>{t('action.send')}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  flex: {
    flex: 1,
    backgroundColor: colors.bg,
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
  back: {
    fontSize: 14,
    color: colors.indigoText,
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
  },
  headerSpacer: {
    flex: 1,
  },
  chip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  chipAccent: {
    borderColor: colors.lineStrong,
  },
  chipText: {
    fontSize: 11,
    color: colors.muted,
  },
  chipAccentText: {
    fontSize: 11,
    color: colors.text,
  },
  pressed: {
    opacity: 0.55,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.muted,
  },
  dotReady: {
    backgroundColor: colors.mint,
  },
  dotError: {
    backgroundColor: colors.error,
  },
  statusText: {
    flex: 1,
    fontSize: 11,
    color: colors.muted,
  },
  statusTextOffline: {
    color: colors.warn,
  },
  outputWrap: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  outputInner: {
    // No `minHeight: '100%'`: a short transcript should sit at the top and the
    // rest of the pane stay empty ground (a terminal does not bottom-align).
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  output: {
    fontFamily: mono,
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.text,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
    backgroundColor: colors.elevated,
  },
  prompt: {
    fontFamily: mono,
    fontSize: 14,
    color: colors.mint,
  },
  input: {
    flex: 1,
    fontFamily: mono,
    fontSize: 14,
    lineHeight: 20,
    color: colors.text,
    paddingVertical: 6,
    paddingHorizontal: 0,
  },
  keyButton: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    backgroundColor: colors.surface,
  },
  keyText: {
    fontFamily: mono,
    fontSize: 12,
    color: colors.text,
  },
  sendButton: {
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.sm,
    backgroundColor: colors.primary,
  },
  sendText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.onPrimary,
  },
  disabled: {
    opacity: 0.35,
  },
  });
