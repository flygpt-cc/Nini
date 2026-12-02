import { useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { formatRelayCode, isRelayCode, normalizeRelayCode } from '../api/config';
import { serviceUrlProblem } from '../api/network-policy';
import { useStore } from '../store/StoreProvider';
import { colors, mono, radius, spacing } from '../theme';

type Mode = 'direct' | 'relay';

const HINT = {
  token: '请填写 service 的 token（cat ~/.nini/token）',
  relayUrl: 'relay 地址需以 wss:// 或 https:// 开头',
  code: '配对码是 10 位（形如 XXXXX-XXXXX，nini pair 输出）',
} as const;

export interface ConnectScreenProps {
  onConnected(): void;
}

export function ConnectScreen({ onConnected }: ConnectScreenProps) {
  const { connect, config } = useStore();
  const initialMode: Mode = config?.mode === 'relay' ? 'relay' : 'direct';
  const [mode, setMode] = useState<Mode>(initialMode);
  const [baseUrl, setBaseUrl] = useState(
    config?.mode === 'direct' ? config.baseUrl : 'http://127.0.0.1:4096',
  );
  const [token, setToken] = useState(config?.mode === 'direct' ? config.token : '');
  const [relayUrl, setRelayUrl] = useState(config?.mode === 'relay' ? config.relayUrl : '');
  const [code, setCode] = useState(config?.mode === 'relay' ? config.code : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (mode === 'direct') {
      const problem = serviceUrlProblem(baseUrl);
      if (problem) {
        setError(problem);
        return;
      }
      if (!token.trim()) {
        setError(HINT.token);
        return;
      }
    } else {
      if (!/^(wss?|https?):\/\//i.test(relayUrl.trim())) {
        setError(HINT.relayUrl);
        return;
      }
      if (!isRelayCode(code)) {
        setError(HINT.code);
        return;
      }
    }

    setBusy(true);
    try {
      if (mode === 'direct') {
        await connect({ mode: 'direct', baseUrl: baseUrl.trim(), token: token.trim() });
      } else {
        await connect({
          mode: 'relay',
          relayUrl: relayUrl.trim(),
          code: normalizeRelayCode(code),
        });
      }
      onConnected();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const startDemo = async () => {
    setError(null);
    setBusy(true);
    try {
      await connect({ mode: 'demo' });
      onConnected();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const touch = () => setError(null);

  return (
    <View style={styles.flex}>
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        // iOS: let UIKit inset the scroll view by the real keyboard overlap and
        // scroll the focused field into view. This is frame-based (not a guessed
        // height) and no-ops for a floating keyboard.
        automaticallyAdjustKeyboardInsets={Platform.OS === 'ios'}
        keyboardDismissMode="interactive"
      >
        <View style={styles.hero}>
          <Text style={styles.title}>Nini</Text>
          <Text style={styles.subtitle}>远程控制你的 coding agent</Text>
        </View>

        <View style={styles.segment}>
          <Pressable
            onPress={() => {
              setMode('direct');
              touch();
            }}
            style={[styles.segmentItem, mode === 'direct' ? styles.segmentActive : null]}
          >
            <Text style={[styles.segmentText, mode === 'direct' ? styles.segmentTextActive : null]}>
              直连 service
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setMode('relay');
              touch();
            }}
            style={[styles.segmentItem, mode === 'relay' ? styles.segmentActive : null]}
          >
            <Text style={[styles.segmentText, mode === 'relay' ? styles.segmentTextActive : null]}>
              relay 配对
            </Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          {mode === 'direct' ? (
            <>
              <Text style={styles.label}>Service 地址</Text>
              <TextInput
                value={baseUrl}
                onChangeText={(value) => {
                  setBaseUrl(value);
                  touch();
                }}
                placeholder="http://192.168.1.10:4096"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                onFocus={() => setFocused('baseUrl')}
                onBlur={() => setFocused(null)}
                style={[styles.input, focused === 'baseUrl' ? styles.inputFocused : null]}
              />
              <Text style={styles.hint}>
                模拟器可直接用 http://127.0.0.1:4096；真机填 Mac 的局域网 IP。
              </Text>

              <Text style={styles.label}>Token</Text>
              <TextInput
                value={token}
                onChangeText={(value) => {
                  setToken(value);
                  touch();
                }}
                placeholder="cat ~/.nini/token"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                onFocus={() => setFocused('token')}
                onBlur={() => setFocused(null)}
                style={[styles.input, focused === 'token' ? styles.inputFocused : null]}
              />
              <Text style={styles.hint}>来自服务端 ~/.nini/token（32 字节 urlsafe）。</Text>
            </>
          ) : (
            <>
              <Text style={styles.label}>Relay 地址</Text>
              <TextInput
                value={relayUrl}
                onChangeText={(value) => {
                  setRelayUrl(value);
                  touch();
                }}
                placeholder="wss://relay.example.com"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                onFocus={() => setFocused('relayUrl')}
                onBlur={() => setFocused(null)}
                style={[styles.input, focused === 'relayUrl' ? styles.inputFocused : null]}
              />
              <Text style={styles.label}>配对码（10 位）</Text>
              <TextInput
                value={code}
                onChangeText={(value) => {
                  setCode(value.toUpperCase());
                  touch();
                }}
                onFocus={() => setFocused('code')}
                onBlur={() => {
                  setCode((current) => formatRelayCode(current));
                  setFocused(null);
                }}
                placeholder="XXXXX-XXXXX"
                placeholderTextColor={colors.faint}
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={11}
                style={[
                  styles.input,
                  styles.codeInput,
                  focused === 'code' ? styles.inputFocused : null,
                ]}
              />
              <Text style={styles.hint}>
                在电脑上运行 `nini pair` 获取（10 位，300s 内有效；旧 6 位码仍可用）。
              </Text>
              <Text style={styles.notice}>
                relay 模式可写且端到端加密（契约 v1.2 §15 / v1.3 §17）：事件走 WS 推送， REST
                调用自动降级为 WS RPC，relay 只转发密文。
              </Text>
            </>
          )}

          {error ? <Text style={styles.error}>{error}</Text> : null}

          <Pressable
            onPress={submit}
            disabled={busy}
            style={({ pressed }) => [
              styles.button,
              busy ? styles.buttonBusy : null,
              pressed ? styles.buttonPressed : null,
            ]}
          >
            {busy ? (
              <ActivityIndicator color={colors.onPrimary} />
            ) : (
              <Text style={styles.buttonText}>连接</Text>
            )}
          </Pressable>
        </View>

        <View style={styles.demoCard}>
          <View style={styles.demoHeader}>
            <Text style={styles.demoTitle}>Try the demo</Text>
            <Text style={styles.demoBadge}>NO SERVICE</Text>
          </View>
          <Text style={styles.demoText}>
            Walk through a scripted session with streamed text, a tool call, an approval and a file
            preview. No network, no account, no daemon.
          </Text>
          <Pressable
            onPress={startDemo}
            disabled={busy}
            style={({ pressed }) => [
              styles.demoButton,
              busy ? styles.buttonBusy : null,
              pressed ? styles.demoButtonPressed : null,
            ]}
          >
            <Text style={styles.demoButtonText}>Try the demo →</Text>
          </Pressable>
        </View>

        <Text style={styles.footer}>Nini protocol v1 · 所有状态由 service 持有</Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  content: {
    padding: spacing.xl,
    gap: spacing.lg,
    paddingBottom: spacing.xl * 2,
  },
  hero: {
    marginTop: spacing.xl,
    gap: spacing.xs,
  },
  title: {
    fontSize: 40,
    fontWeight: '800',
    letterSpacing: 0.5,
    color: colors.text,
  },
  subtitle: {
    fontSize: 14,
    color: colors.muted,
  },
  segment: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  segmentItem: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
  },
  segmentActive: {
    backgroundColor: colors.selected,
  },
  segmentText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.muted,
  },
  segmentTextActive: {
    color: colors.text,
  },
  card: {
    gap: spacing.sm,
    padding: spacing.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  label: {
    marginTop: spacing.xs,
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    color: colors.faint,
  },
  input: {
    paddingHorizontal: spacing.md,
    paddingVertical: 11,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    backgroundColor: colors.inlineCodeBg,
    color: colors.text,
    fontSize: 14,
  },
  inputFocused: {
    borderColor: colors.indigo,
  },
  codeInput: {
    fontFamily: mono,
    fontSize: 18,
    letterSpacing: 2,
  },
  hint: {
    fontSize: 11,
    lineHeight: 16,
    color: colors.faint,
  },
  notice: {
    marginTop: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warn,
    fontSize: 11,
    lineHeight: 16,
    color: colors.warn,
  },
  error: {
    marginTop: spacing.xs,
    fontSize: 12,
    lineHeight: 17,
    color: colors.error,
  },
  button: {
    marginTop: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 13,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
  },
  buttonBusy: {
    opacity: 0.7,
  },
  buttonPressed: {
    opacity: 0.75,
  },
  buttonText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.onPrimary,
  },
  demoCard: {
    gap: spacing.sm,
    padding: spacing.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  demoHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  demoTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
  },
  demoBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.sm,
    overflow: 'hidden',
    backgroundColor: colors.selected,
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 0.5,
    color: colors.muted,
  },
  demoText: {
    fontSize: 11,
    lineHeight: 17,
    color: colors.muted,
  },
  demoButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 11,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  demoButtonPressed: {
    backgroundColor: colors.selected,
  },
  demoButtonText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.text,
  },
  footer: {
    textAlign: 'center',
    fontSize: 10,
    color: colors.faint,
  },
});
