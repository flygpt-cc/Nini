/**
 * Bottom sheet model picker (mobile).
 *
 * Same contract as the web panel: `GET /api/providers` for the catalogue and
 * `PUT /api/providers/default` to switch. The response carries the new model,
 * so the connection bar updates without reconnecting. Credentials never leave
 * the daemon — a provider only tells us `has_key`.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import type { ProviderInfo, ProviderModelInfo } from '../api/types';
import { colors, mono, radius, spacing } from '../theme';

export interface ModelSheetProps {
  visible: boolean;
  onClose: () => void;
  providers: ProviderInfo[] | null;
  providersError?: string;
  /** `provider/model` the live runtime would use, when known. */
  currentRef: string | null;
  model: string | null;
  modelSource: string;
  onReload: () => void;
  onSelect: (ref: string) => Promise<boolean>;
}

function formatTokens(value?: number | null): string {
  if (!value || value <= 0) return '—';
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

function matches(provider: ProviderInfo, model: ProviderModelInfo, query: string): boolean {
  if (!query) return true;
  const haystack = `${provider.id} ${provider.name} ${model.id} ${model.name}`.toLowerCase();
  return haystack.includes(query.toLowerCase());
}

export function ModelSheet({
  visible,
  onClose,
  providers,
  providersError,
  currentRef,
  model,
  modelSource,
  onReload,
  onSelect,
}: ModelSheetProps) {
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState<string | null>(null);

  useEffect(() => {
    if (visible) setQuery('');
  }, [visible]);

  const groups = useMemo(() => {
    if (!providers) return [];
    return providers
      .map((provider) => ({
        provider,
        models: provider.models.filter((item) => matches(provider, item, query.trim())),
      }))
      .filter((group) => group.models.length > 0);
  }, [providers, query]);

  const hasAnyModel = (providers ?? []).some((provider) => provider.models.length > 0);
  const isEcho = modelSource === 'echo';

  const pick = async (ref: string) => {
    if (saving) return;
    setSaving(ref);
    const ok = await onSelect(ref);
    setSaving(null);
    if (ok) onClose();
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="关闭模型选择" />
      <View style={styles.sheet} accessibilityViewIsModal>
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>选择模型</Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {model ? model : '未配置'} ·{' '}
            {modelSource === 'echo'
              ? '演示'
              : modelSource === 'file' && !currentRef
                ? '环境变量'
                : modelSource}
          </Text>
          <Pressable onPress={onClose} hitSlop={12} accessibilityLabel="关闭">
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        <TextInput
          style={styles.search}
          value={query}
          onChangeText={setQuery}
          placeholder="搜索模型 / provider…"
          placeholderTextColor={colors.faint}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
        />

        {isEcho && (
          <View style={styles.note}>
            <Text style={styles.noteText}>未配置真实模型，当前为 echo 演示。</Text>
            <Text style={styles.noteHint}>运行 nini provider import opencode 导入 provider。</Text>
          </View>
        )}

        <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
          {!providers && (
            <View style={styles.empty}>
              <ActivityIndicator color={colors.muted} />
              <Text style={styles.emptyText}>正在读取模型目录…</Text>
            </View>
          )}

          {providers && providersError && (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>
                当前 service 未提供模型目录（{providersError}）。
              </Text>
              <Text style={styles.noteHint}>
                升级 service 或运行 nini provider import opencode。
              </Text>
            </View>
          )}

          {providers && !providersError && !hasAnyModel && (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>还没有可选的模型。</Text>
              <Text style={styles.noteHint}>
                运行 nini provider import opencode 导入，或编辑 ~/.nini/providers.json。
              </Text>
            </View>
          )}

          {providers && hasAnyModel && groups.length === 0 && (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>没有匹配「{query.trim()}」的模型。</Text>
            </View>
          )}

          {groups.map(({ provider, models }) => (
            <View key={provider.id} style={styles.group}>
              <View style={styles.groupHead}>
                <Text style={styles.groupName}>{provider.name}</Text>
                <Text style={styles.groupId}>{provider.id}</Text>
                {!provider.has_key && <Text style={styles.groupWarn}>未配置 key</Text>}
              </View>
              {models.map((item) => {
                const ref = `${provider.id}/${item.id}`;
                const current = currentRef === ref;
                return (
                  <Pressable
                    key={ref}
                    onPress={() => void pick(ref)}
                    disabled={saving !== null}
                    style={({ pressed }) => [
                      styles.row,
                      current && styles.rowCurrent,
                      pressed && styles.rowPressed,
                    ]}
                  >
                    <Text style={[styles.check, current && styles.checkOn]}>
                      {current ? '✓' : ''}
                    </Text>
                    <View style={styles.rowMain}>
                      <Text style={styles.rowName} numberOfLines={1}>
                        {item.name}
                      </Text>
                      <Text style={styles.rowId} numberOfLines={1}>
                        {item.id}
                      </Text>
                    </View>
                    <Text style={styles.rowMeta}>
                      {saving === ref
                        ? '切换中…'
                        : `${formatTokens(item.context)} · ${formatTokens(item.output)}`}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ))}
        </ScrollView>

        <View style={styles.foot}>
          <Pressable onPress={onReload} hitSlop={8}>
            <Text style={styles.footAction}>刷新目录</Text>
          </Pressable>
          <Text style={styles.footHint}>凭据只报告 has_key，永不返回</Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.72)',
  },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    maxHeight: '82%',
    backgroundColor: colors.elevated,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingBottom: spacing.xl,
  },
  grab: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    marginTop: spacing.sm,
    borderRadius: radius.pill,
    backgroundColor: colors.lineStrong,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  title: { fontSize: 15, fontWeight: '700', color: colors.text },
  subtitle: { flex: 1, fontSize: 11, color: colors.muted },
  close: { fontSize: 22, lineHeight: 22, color: colors.muted },
  search: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    paddingHorizontal: spacing.md,
    height: 38,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    backgroundColor: colors.bg,
    color: colors.text,
    fontFamily: mono,
    fontSize: 12,
  },
  note: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    backgroundColor: colors.surface,
    gap: 2,
  },
  noteText: { fontSize: 11, color: colors.muted },
  noteHint: { fontSize: 10, color: colors.faint, lineHeight: 15 },
  body: { marginTop: spacing.sm, paddingHorizontal: spacing.sm },
  empty: { padding: spacing.lg, alignItems: 'center', gap: spacing.sm },
  emptyText: { fontSize: 12, color: colors.muted, textAlign: 'center', lineHeight: 18 },
  group: { marginBottom: spacing.sm },
  groupHead: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  groupName: { fontSize: 11, fontWeight: '600', color: colors.muted },
  groupId: { fontFamily: mono, fontSize: 10, color: colors.faint },
  groupWarn: { marginLeft: 'auto', fontSize: 10, color: colors.warn },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
  },
  rowCurrent: { backgroundColor: colors.selected },
  rowPressed: { backgroundColor: colors.selected },
  check: { width: 16, textAlign: 'center', fontSize: 12, color: colors.indigoText },
  checkOn: { color: colors.indigoText },
  rowMain: { flex: 1, minWidth: 0 },
  rowName: { fontSize: 13, color: colors.text },
  rowId: { fontFamily: mono, fontSize: 10, color: colors.faint },
  rowMeta: { fontFamily: mono, fontSize: 10, color: colors.muted },
  foot: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  footAction: { fontSize: 11, color: colors.indigoText },
  footHint: { fontSize: 10, color: colors.faint },
});
