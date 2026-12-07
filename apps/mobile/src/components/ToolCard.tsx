import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { formatStamp } from '../format/time';
import { t } from '../i18n';
import { toolStatusToken, type ToolToken } from '../transcript/blocks';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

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

/**
 * §4 status vocabulary → glyph + `Palette` token. Never a hex literal: the
 * colour is resolved from the active palette, so light/dark stay in step and a
 * token cannot drift into 「denied looks like a failure」.
 */
const TOKEN_META: Record<ToolToken, { icon: string; labelKey: string; color: keyof Palette }> = {
  running: { icon: '●', labelKey: 'status.session.running', color: 'indigo' },
  waiting: { icon: '◌', labelKey: 'mobile.tool.waiting', color: 'faint' },
  done: { icon: '✓', labelKey: 'mobile.tool.done', color: 'faint' },
  failed: { icon: '✕', labelKey: 'tool.failed', color: 'error' },
  denied: { icon: '⊘', labelKey: 'mobile.tool.denied', color: 'errorMuted' },
  approved: { icon: '✓', labelKey: 'mobile.tool.approved', color: 'successMuted' },
};

/** wire `tool.result.status` → §4 token → {glyph, copy, palette token}. */
function statusMeta(
  status: string,
  colors: Palette,
): { icon: string; label: string; color: string } {
  const token = toolStatusToken(status);
  if (!token) return { icon: '·', label: status, color: colors.faint };
  const meta = TOKEN_META[token];
  return { icon: meta.icon, label: t(meta.labelKey), color: colors[meta.color] };
}

/** v1.1 §12: `Part.tool` is `string | object | null`. */
function toolName(tool: Part['tool']): string {
  if (typeof tool === 'string' && tool.trim()) return tool.trim();
  if (tool && typeof tool === 'object') {
    const record = tool as Record<string, unknown>;
    const name = record.name ?? record.tool;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return t('tool.fallback');
}

/** One-line argument summary for the card header (≤ 80 chars, empty ⇒ ''). */
function argSummary(value: unknown, limit = 80): string {
  if (value === undefined || value === null) return '';
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const preferred = ['command', 'cmd', 'path', 'file', 'pattern', 'query', 'url']
      .map((key) => record[key])
      .find((item) => typeof item === 'string' || typeof item === 'number');
    if (preferred !== undefined) {
      text = String(preferred);
    } else {
      try {
        text = JSON.stringify(value);
      } catch {
        text = String(value);
      }
    }
  } else {
    text = String(value);
  }
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat || flat === '{}' || flat === '[]') return '';
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * Collapsible tool-call card (tool.call / tool.result arrive separately).
 *
 * `time` is the owning message's `created_at` (§3.3): a folded run hides every
 * message header, so the expanded card keeps its own wall clock. The formatting
 * lives here, not at the call site — the caller passes the raw stamp.
 */
export function ToolCard({ part, time }: { part: Part; time?: string }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [expanded, setExpanded] = useState(false);
  const state = part.state ?? {};
  const status = typeof state.status === 'string' ? state.status : 'pending';
  const meta = statusMeta(status, colors);
  /** §4 `approved` (live-only): a trace beside the name, never a status. */
  const approved = Boolean(state.approved);
  const input = pretty(state.input);
  const output = pretty(state.output);
  const summary = argSummary(state.input);
  const duration =
    typeof state.duration_ms === 'number' ? `${Math.round(state.duration_ms)}ms` : '';
  const clock = time ? formatStamp(time) : '';

  return (
    <View style={styles.card}>
      <Pressable
        onPress={() => setExpanded((value) => !value)}
        style={({ pressed }) => [styles.header, pressed ? styles.pressed : null]}
      >
        <Text style={[styles.icon, { color: meta.color }]}>{meta.icon}</Text>
        {approved ? (
          <Text
            accessibilityLabel={t('mobile.tool.approved')}
            style={[styles.approved, { color: colors.successMuted }]}
          >
            ✓
          </Text>
        ) : null}
        <Text style={styles.tool} numberOfLines={1}>
          {toolName(part.tool)}
        </Text>
        {summary ? (
          <Text style={styles.summary} numberOfLines={1}>
            {summary}
          </Text>
        ) : null}
        {clock ? <Text style={styles.time}>{clock}</Text> : null}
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

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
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
    icon: {
      fontSize: 11,
      lineHeight: 15,
    },
    approved: {
      fontSize: 11,
      fontWeight: '700',
    },
    tool: {
      flexShrink: 1,
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    summary: {
      flexShrink: 1,
      fontSize: 10,
      color: colors.muted,
      fontFamily: mono,
    },
    time: {
      fontSize: 10,
      color: colors.faint,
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
