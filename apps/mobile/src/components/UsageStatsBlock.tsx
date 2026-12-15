/**
 * T823 — token usage block for the Settings → Service tab (contract §55).
 *
 * Same four dimensions as the Web panel (`project` / `agent` / `code` /
 * `user`), a 7 / 30 / 90 day range, the explicit `unattributed` bucket and a
 * horizontally scrollable token table so it stays readable on a narrow phone.
 * Token counts only — never a monetary field or estimate. A daemon that does not
 * advertise `usage.stats` (old daemon / adapter mode) gets the "not supported"
 * line instead of a blank block or a 404 request.
 */

import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import {
  USAGE_COLUMNS,
  USAGE_DIMENSIONS,
  USAGE_RANGES,
  cellValue,
  dimensionLabelKey,
  formatTokenCount,
  hasUnattributed,
  hasUsageStatsCapability,
  parseUsageStats,
  usageStatsPath,
  type UsageDimension,
  type UsageRange,
  type UsageStatsData,
} from '../lib/usageStats';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

type Phase = 'loading' | 'ready' | 'error' | 'unsupported';

export interface UsageStatsBlockProps {
  request: (method: string, path: string, body?: unknown) => Promise<unknown>;
  capabilities: readonly string[] | null | undefined;
}

export function UsageStatsBlock({ request, capabilities }: UsageStatsBlockProps) {
  useLang();
  const styles = useThemedStyles(makeStyles);
  const supported = hasUsageStatsCapability(capabilities);

  const [dimension, setDimension] = useState<UsageDimension>('project');
  const [days, setDays] = useState<UsageRange>(7);
  const [reload, setReload] = useState(0);
  const [phase, setPhase] = useState<Phase>(supported ? 'loading' : 'unsupported');
  const [data, setData] = useState<UsageStatsData | null>(null);

  useEffect(() => {
    if (!supported) {
      setPhase('unsupported');
      setData(null);
      return;
    }
    let cancelled = false;
    setPhase('loading');
    void (async () => {
      try {
        const raw = await request('GET', usageStatsPath({ dimensions: [dimension], days }));
        if (cancelled) return;
        setData(parseUsageStats(raw));
        setPhase('ready');
      } catch {
        if (cancelled) return;
        setPhase('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [supported, request, dimension, days, reload]);

  const label = (value: string) =>
    value === 'unattributed' ? t('settings.usage.unattributed') : value;

  return (
    <View style={styles.panel} testID="settings-usage">
      <View style={styles.head}>
        <View style={styles.headCopy}>
          <Text style={styles.title}>{t('settings.usage.title')}</Text>
          <Text style={styles.hint}>{t('settings.usage.subtitle')}</Text>
        </View>
        <Pressable
          onPress={() => setReload((value) => value + 1)}
          disabled={!supported}
          accessibilityRole="button"
          style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
          testID="usage-refresh"
        >
          <Text style={styles.buttonText}>{t('settings.usage.refresh')}</Text>
        </Pressable>
      </View>

      <View style={styles.chips}>
        {USAGE_DIMENSIONS.map((item) => (
          <Pressable
            key={item}
            onPress={() => setDimension(item)}
            accessibilityRole="tab"
            accessibilityState={{ selected: dimension === item }}
            style={({ pressed }) => [
              styles.chip,
              dimension === item ? styles.chipCurrent : null,
              pressed ? styles.pressed : null,
            ]}
            testID={`usage-dimension-${item}`}
          >
            <Text style={styles.chipText}>{t(dimensionLabelKey(item))}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.chips}>
        {USAGE_RANGES.map((value) => (
          <Pressable
            key={value}
            onPress={() => setDays(value)}
            accessibilityRole="button"
            accessibilityState={{ selected: days === value }}
            style={({ pressed }) => [
              styles.chip,
              days === value ? styles.chipCurrent : null,
              pressed ? styles.pressed : null,
            ]}
            testID={`usage-range-${value}`}
          >
            <Text style={styles.chipText}>{t('settings.usage.rangeDays', { n: value })}</Text>
          </Pressable>
        ))}
      </View>

      {phase === 'unsupported' && (
        <Text style={styles.hint} testID="usage-unsupported">
          {t('settings.usage.unsupported')}
        </Text>
      )}
      {phase === 'loading' && (
        <View style={styles.loadingRow} testID="usage-loading">
          <ActivityIndicator size="small" />
          <Text style={styles.hint}>{t('settings.usage.loading')}</Text>
        </View>
      )}
      {phase === 'error' && (
        <Text style={styles.error} testID="usage-error">
          {t('settings.usage.error')}
        </Text>
      )}

      {phase === 'ready' && data && (
        <>
          {data.rows.length === 0 ? (
            <Text style={styles.hint} testID="usage-empty">
              {t('settings.usage.empty')}
            </Text>
          ) : (
            <ScrollView horizontal showsHorizontalScrollIndicator testID="usage-table-wrap">
              <View testID="usage-table">
                <View style={[styles.row, styles.headerRow]}>
                  <Text style={[styles.cell, styles.keyCell, styles.headerText]}>
                    {t(dimensionLabelKey(dimension))}
                  </Text>
                  {USAGE_COLUMNS.map((column) => (
                    <Text key={column} style={[styles.cell, styles.numCell, styles.headerText]}>
                      {t(`settings.usage.col.${column}`)}
                    </Text>
                  ))}
                </View>
                {data.rows.map((row) => (
                  <View key={row.id} style={styles.row}>
                    <Text style={[styles.cell, styles.keyCell]} numberOfLines={1}>
                      {label(cellValue(row, dimension) ?? 'unattributed')}
                    </Text>
                    {USAGE_COLUMNS.map((column) => (
                      <Text key={column} style={[styles.cell, styles.numCell]}>
                        {formatTokenCount(row[column])}
                      </Text>
                    ))}
                  </View>
                ))}
              </View>
            </ScrollView>
          )}

          {hasUnattributed(data) && (
            <Text style={styles.hint} testID="usage-unattributed-note">
              {t('settings.usage.unattributedHint', {
                tokens: formatTokenCount(data.coverage.unattributed_tokens),
                calls: formatTokenCount(data.coverage.unattributed_calls),
              })}
            </Text>
          )}
          {data.coverage.from ? (
            <Text style={styles.hint} testID="usage-coverage-from">
              {t('settings.usage.credibleFrom', { from: data.coverage.from })}
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    panel: {
      marginTop: spacing.md,
      gap: spacing.sm,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    headCopy: { flex: 1, gap: 2 },
    title: { color: colors.text, fontSize: 14, fontWeight: '600' },
    hint: { color: colors.muted, fontSize: 12, lineHeight: 17 },
    error: { color: colors.error, fontSize: 12 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs ?? 6 },
    chip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 5,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    chipCurrent: { borderColor: colors.indigo, backgroundColor: colors.surface },
    chipText: { color: colors.text, fontSize: 12 },
    button: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 5,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    buttonText: { color: colors.text, fontSize: 12 },
    pressed: { opacity: 0.6 },
    loadingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs ?? 6 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    headerRow: { borderBottomColor: colors.line },
    headerText: { color: colors.muted, fontSize: 11, fontWeight: '600' },
    cell: { paddingHorizontal: spacing.xs ?? 6, paddingVertical: 6, fontSize: 12 },
    keyCell: { color: colors.text, maxWidth: 160 },
    numCell: { color: colors.muted, minWidth: 64, textAlign: 'right' },
  });
