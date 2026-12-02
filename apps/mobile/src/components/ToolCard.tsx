import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { colors, mono, radius, spacing } from '../theme';

function pretty(value: unknown): string {
  if (value === undefined) return '';
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text.length > 2000) return `${text.slice(0, 2000)}\n… (已截断)`;
  return text;
}

/** v1.1 §12: tool.result.status ∈ pending|running|completed|error|denied. */
function statusMeta(status: string): { label: string; color: string } {
  if (status === 'pending') return { label: '等待', color: colors.textMuted };
  if (status === 'running') return { label: '运行中', color: colors.warn };
  if (status === 'completed' || status === 'done') return { label: '完成', color: colors.online };
  if (status === 'error' || status === 'failed') return { label: '失败', color: colors.danger };
  if (status === 'denied') return { label: '拒绝', color: colors.danger };
  return { label: status, color: colors.textMuted };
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
              <Text style={styles.sectionLabel}>输入</Text>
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
              <Text style={styles.sectionLabel}>输出</Text>
              <ScrollView
                horizontal
                style={styles.codeBox}
                contentContainerStyle={styles.codeInner}
              >
                <Text style={styles.code}>{output}</Text>
              </ScrollView>
            </>
          ) : null}
          {!input && !output ? <Text style={styles.empty}>暂无内容</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.bgElevated,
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
    backgroundColor: colors.cardPressed,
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
    color: colors.textFaint,
  },
  chevron: {
    marginLeft: 'auto',
    fontSize: 14,
    color: colors.textFaint,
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
    color: colors.textFaint,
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
    color: colors.textMuted,
  },
  empty: {
    fontSize: 11,
    color: colors.textFaint,
  },
});
