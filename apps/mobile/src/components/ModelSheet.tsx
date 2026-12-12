/**
 * Bottom sheet model picker (mobile).
 *
 * Same contract as the web panel: `GET /api/providers` for the catalogue and a
 * pick that writes `provider/model` somewhere useful. With an open session the
 * store `PATCH`es that session's row (contract §35.5) so the **next turn** of
 * the conversation uses the new model; without one — or on a daemon that does
 * not advertise `sessions.model` — it falls back to `PUT /api/providers/default`
 * (new sessions only) and the sheet marks that limit.
 * Credentials never leave the daemon — a provider only tells us `has_key`.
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
import { t } from '../i18n';
import type { ModelSwitchOutcome } from '../sessions/model';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface ModelSheetProps {
  visible: boolean;
  onClose: () => void;
  providers: ProviderInfo[] | null;
  providersError?: string;
  /** `provider/model` the live runtime would use, when known. */
  currentRef: string | null;
  model: string | null;
  modelSource: string;
  /** A conversation is open: a pick can rewrite its row. */
  hasSession: boolean;
  /** `/api/info` advertises `sessions.model`. */
  canSwitchSession: boolean;
  /**
   * T818: non-null when this conversation must **not** change its model (a
   * non-primary agent owns it, or an echo session has none). The sheet then
   * paints the sentence and every row is inert; the callers already refuse to
   * open it, this is the second lock.
   */
  lockedReason?: string | null;
  onReload: () => void;
  /**
   * Opens the provider manager (add / edit / delete / set default). The picker
   * is the place a missing provider is noticed, so the entry lives in its
   * footer — but the management UI itself is `ProviderSettingsSheet`, rendered
   * as a sibling by `App.tsx` (one implementation, one modal at a time).
   */
  onManageProviders?: () => void;
  /** `{ok:false, error}` keeps the sheet open and the old ✓ untouched. */
  onSelect: (ref: string) => Promise<ModelSwitchOutcome>;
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
  hasSession,
  canSwitchSession,
  lockedReason = null,
  onReload,
  onManageProviders,
  onSelect,
}: ModelSheetProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setQuery('');
      setError(null);
    }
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
  /** An older daemon: the pick can only aim new sessions (contract §35.5). */
  const onlyNewSessions = hasSession && !canSwitchSession;

  /**
   * The ✓ is `currentRef`, which the parent reads back from the session row.
   * Nothing here mirrors "selected" locally: a refused switch leaves the row
   * untouched, so the old ✓ stays — only the sentence under the search changes.
   */
  const pick = async (ref: string) => {
    if (saving || lockedReason !== null) return;
    setSaving(ref);
    setError(null);
    const outcome = await onSelect(ref);
    setSaving(null);
    if (outcome.ok) {
      onClose();
      return;
    }
    setError(outcome.error ?? t('mobile.modelSheet.switchFailed'));
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('mobile.modelSheet.close')}
      />
      <View style={styles.sheet} accessibilityViewIsModal>
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>{t('mobile.modelSheet.title')}</Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {model ? model : t('model.none')} ·{' '}
            {modelSource === 'echo'
              ? t('model.demoTag')
              : modelSource === 'file' && !currentRef
                ? t('model.envSuffix')
                : modelSource}
          </Text>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityLabel={t('mobile.modelSheet.closeShort')}
          >
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        <TextInput
          style={styles.search}
          value={query}
          onChangeText={setQuery}
          placeholder={t('model.search')}
          placeholderTextColor={colors.faint}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
        />

        {isEcho && (
          <View style={styles.note}>
            <Text style={styles.noteText}>{t('mobile.modelSheet.noteEcho')}</Text>
            <Text style={styles.noteHint}>{t('mobile.modelSheet.noteImport')}</Text>
          </View>
        )}

        {lockedReason !== null ? (
          <View style={styles.note} testID="model-sheet-locked">
            <Text style={styles.noteText}>{lockedReason}</Text>
          </View>
        ) : null}

        {onlyNewSessions && (
          <View style={styles.note} testID="model-sheet-only-new">
            <Text style={styles.noteText}>{t('mobile.modelSheet.onlyNew')}</Text>
          </View>
        )}

        {error !== null && (
          <View style={styles.error} testID="model-sheet-error">
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}

        <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
          {!providers && (
            <View style={styles.empty}>
              <ActivityIndicator color={colors.muted} />
              <Text style={styles.emptyText}>{t('model.loading')}</Text>
            </View>
          )}

          {providers && providersError && (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>
                {t('mobile.modelSheet.noCatalogue', { error: providersError })}
              </Text>
              <Text style={styles.noteHint}>{t('mobile.modelSheet.upgrade')}</Text>
            </View>
          )}

          {providers && !providersError && !hasAnyModel && (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>{t('empty.models.title')}</Text>
              <Text style={styles.noteHint}>{t('empty.models.body')}</Text>
            </View>
          )}

          {providers && hasAnyModel && groups.length === 0 && (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>
                {t('empty.models.search', { query: query.trim() })}
              </Text>
            </View>
          )}

          {groups.map(({ provider, models }) => (
            <View key={provider.id} style={styles.group}>
              <View style={styles.groupHead}>
                <Text style={styles.groupName}>{provider.name}</Text>
                <Text style={styles.groupId}>{provider.id}</Text>
                {!provider.has_key && <Text style={styles.groupWarn}>{t('model.noKey')}</Text>}
              </View>
              {models.map((item) => {
                const ref = `${provider.id}/${item.id}`;
                const current = currentRef === ref;
                return (
                  <Pressable
                    key={ref}
                    onPress={() => void pick(ref)}
                    disabled={saving !== null || lockedReason !== null}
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
                        ? t('model.switching')
                        : `${formatTokens(item.context)} · ${formatTokens(item.output)}`}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ))}
        </ScrollView>

        <View style={styles.foot}>
          <View style={styles.footLeft}>
            <Pressable onPress={onReload} hitSlop={8}>
              <Text style={styles.footAction}>{t('mobile.modelSheet.refresh')}</Text>
            </Pressable>
            {onManageProviders && (
              <Pressable
                onPress={onManageProviders}
                hitSlop={8}
                testID="model-sheet-manage-providers"
              >
                <Text style={styles.footAction}>{t('mobile.providers.manage')}</Text>
              </Pressable>
            )}
          </View>
          <Text style={styles.footHint}>{t('mobile.modelSheet.credentials')}</Text>
        </View>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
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
  error: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.error,
    backgroundColor: colors.surface,
  },
  errorText: { fontSize: 11, color: colors.error, lineHeight: 16 },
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
  // Two rows: the actions, then the credentials note. One row overflowed the
  // moment 「管理 provider」 joined 「刷新目录」 — the note was clipped mid-sentence.
  foot: {
    gap: 4,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  footLeft: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  footAction: { fontSize: 11, color: colors.indigoText },
  footHint: { fontSize: 10, color: colors.faint },
  });
