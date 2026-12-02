import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
import { colors, mono, radius, spacing } from '../theme';

function pretty(value: unknown): string {
  if (value === undefined) return '';
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text.length > 2000) return `${text.slice(0, 2000)}\n${t('mobile.tool.truncated')}`;
  return text;
}

/** v1.1 §12: tool.result.status ∈ pending|running|completed|error|denied. */
function statusMeta(status: string): { label: string; color: string } {
  if (status === 'pending') return { label: t('mobile.tool.waiting'), color: colors.faint };
  if (status === 'running') return { label: t('status.session.running'), color: colors.warn };
  if (status === 'completed' || status === 'done')
    return { label: t('mobile.tool.done'), color: colors.text };
  if (status === 'error' || status === 'failed')
    return { label: t('tool.failed'), color: colors.error };
  if (status === 'denied') return { label: t('mobile.tool.denied'), color: colors.error };
  return { label: status, color: colors.faint };
}

/** v1.1 §12: `Part.tool` is `string | object | null`. */
function toolName(tool: Part['tool']): string {
  if (typeof tool === 'string' && tool) return tool;
  if (tool && typeof tool === 'object') {
    const name = (tool as Record<string, unknown>).name;
    if (typeof name === 'string' && name) return name;
  }
  return 'tool';
}

/** Collapsible tool-call card (tool.call / tool.result arrive separately). */
export function ToolCard({ part }: { part: Part }) {
  const [expanded, setExpanded] = useState(false);
  const state = part.state ?? {};
  const status = typeof state.status === 'string' ? state.status : 'pending';
  const meta = statusMeta(status);
  const input = pretty(state.input);
  const output = pretty(state.output);
  const duration =
    typeof state.duration_ms === 'number' ? `${Math.round(state.duration_ms)}ms` : '';

  return (
    <View style={styles.card}>
      <Pressable
        onPress={() => setExpanded((value) => !value)}
        style={({ pressed }) => [styles.header, pressed ? styles.pressed : null]}
      >
        <View style={[styles.dot, { backgroundColor: meta.color }]} />
        <Text style={styles.tool} numberOfLines={1}>
          {toolName(part.tool)}
        </Text>
        <Text style={[styles.status, { color: meta.color }]}>{meta.label}</Text>
        {duration ? <Text style={styles.duration}>{duration}</Text> : null}
        <Text style={styles.chevron}>{expanded ? '⌄' : '›'}</Text>
      </Pressable>
      {expanded ? (
        <View style={styles.body}>
          {input ? (
            <>
              <Text style={styles.sectionLabel}>{t('mobile.tool.input')}</Text>
              <ScrollView
                horizontal
                style={styles.codeBox}
                contentContainerStyle={styles.codeInner}
              >
                <Text style={styles.code}>{input}</Text>
              </ScrollView>
            </>
          ) : null}
          {output ? (
            <>
              <Text style={styles.sectionLabel}>{t('mobile.tool.output')}</Text>
              <ScrollView
                horizontal
                style={styles.codeBox}
                contentContainerStyle={styles.codeInner}
              >
                <Text style={styles.code}>{output}</Text>
              </ScrollView>
            </>
          ) : null}
          {!input && !output ? <Text style={styles.empty}>{t('mobile.tool.empty')}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  pressed: {
    backgroundColor: colors.selected,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: radius.pill,
  },
  tool: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '600',
    color: colors.text,
  },
  status: {
    fontSize: 11,
    fontWeight: '600',
  },
  duration: {
    fontSize: 10,
    color: colors.faint,
  },
  chevron: {
    marginLeft: 'auto',
    fontSize: 14,
    color: colors.faint,
  },
  body: {
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    gap: spacing.xs,
  },
  sectionLabel: {
    marginTop: spacing.xs,
    fontSize: 10,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    color: colors.faint,
  },
  codeBox: {
    maxHeight: 220,
    borderRadius: radius.sm,
    backgroundColor: colors.codeBg,
  },
  codeInner: {
    padding: spacing.sm,
  },
  code: {
    fontFamily: mono,
    fontSize: 11,
    lineHeight: 16,
    color: colors.muted,
  },
  empty: {
    fontSize: 11,
    color: colors.faint,
  },
});
