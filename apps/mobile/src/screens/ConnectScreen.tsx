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
import type { ConnectionConfig } from '../api/config';
import { serviceUrlProblem } from '../api/network-policy';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import {
  DEFAULT_RELAY_HOST,
  canReconnectWith,
  connectFieldsFrom,
  type ConnectMode,
} from './connect-fields';

type Mode = ConnectMode;

/** Rendered lazily through `t()` so a language switch is picked up. */
const HINT_KEY = {
  token: 'mobile.tokenRequired',
  relayUrl: 'mobile.relayUrlInvalid',
  code: 'mobile.codeInvalid',
} as const;

export interface ConnectScreenProps {
  onConnected(): void;
  /**
   * Last connection used, kept in memory after a manual disconnect. When set,
   * the form is prefilled and a "reconnect" shortcut is offered.
   */
  reconnectConfig?: ConnectionConfig | null;
}

export function ConnectScreen({ onConnected, reconnectConfig = null }: ConnectScreenProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { connect, config } = useStore();
  // Prefill from the last manual connection first (after disconnect `config` is
  // null, but `lastConfig` survives in memory).
  const prefill = connectFieldsFrom(reconnectConfig ?? config);
  const [mode, setMode] = useState<Mode>(prefill.mode);
  const [baseUrl, setBaseUrl] = useState(prefill.baseUrl);
  const [token, setToken] = useState(prefill.token);
  const [relayUrl, setRelayUrl] = useState(prefill.relayUrl);
  const [code, setCode] = useState(prefill.code);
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
        setError(t(HINT_KEY.token));
        return;
      }
    } else {
      if (!/^(wss?|https?):\/\//i.test(relayUrl.trim())) {
        setError(t(HINT_KEY.relayUrl));
        return;
      }
      if (!isRelayCode(code)) {
        setError(t(HINT_KEY.code));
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

  // After a manual disconnect the store keeps the last config in memory; offer
  // a one-tap reconnect (the form below is already prefilled from it).
  const reconnectTarget = canReconnectWith(reconnectConfig) ? reconnectConfig : null;

  const reconnect = async () => {
    if (!reconnectTarget) return;
    setError(null);
    setBusy(true);
    try {
      await connect(reconnectTarget);
      onConnected();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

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
          <Text style={styles.subtitle}>{t('mobile.subtitle')}</Text>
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
              {t('mobile.mode.direct')}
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
              {t('mobile.mode.relay')}
            </Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          {mode === 'direct' ? (
            <>
              <Text style={styles.label}>{t('connect.field.baseUrl')}</Text>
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
              <Text style={styles.hint}>{t('mobile.field.baseUrlHint')}</Text>

              <Text style={styles.label}>{t('connect.field.token')}</Text>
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
              <Text style={styles.hint}>{t('mobile.field.tokenHint')}</Text>
            </>
          ) : (
            <>
              <Text style={styles.label}>{t('connect.field.relayUrl')}</Text>
              <TextInput
                value={relayUrl}
                onChangeText={(value) => {
                  setRelayUrl(value);
                  touch();
                }}
                placeholder={DEFAULT_RELAY_HOST}
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                onFocus={() => setFocused('relayUrl')}
                onBlur={() => setFocused(null)}
                style={[styles.input, focused === 'relayUrl' ? styles.inputFocused : null]}
              />
              <Text style={styles.label}>{t('mobile.field.codeLabel')}</Text>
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
              <Text style={styles.hint}>{t('mobile.field.codeHint')}</Text>
              <Text style={styles.notice}>{t('mobile.notice.relay')}</Text>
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
              <Text style={styles.buttonText}>{t('mobile.connect')}</Text>
            )}
          </Pressable>

          {reconnectTarget ? (
            <Pressable
              onPress={reconnect}
              disabled={busy}
              testID="connect-reconnect"
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.reconnectButton,
                busy ? styles.buttonBusy : null,
                pressed ? styles.reconnectPressed : null,
              ]}
            >
              <Text style={styles.reconnectText}>{t('action.reconnect')}</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.demoCard}>
          <View style={styles.demoHeader}>
            <Text style={styles.demoTitle}>{t('mobile.demo.cardTitle')}</Text>
            <Text style={styles.demoBadge}>NO SERVICE</Text>
          </View>
          <Text style={styles.demoText}>{t('mobile.demo.cardBody')}</Text>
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

        <Text style={styles.footer}>{t('mobile.footer')}</Text>
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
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
  /** Low-emphasis shortcut under the primary action: text, not another button. */
  reconnectButton: {
    alignSelf: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.sm,
  },
  reconnectPressed: {
    backgroundColor: colors.selected,
  },
  reconnectText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.indigoText,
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
