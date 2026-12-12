/**
 * A folded stretch of tool-only assistant messages (design §3.2).
 *
 * 用户反馈（2026-12-04）：「会话页面里充斥很多无效信息」。以前一个 12 次工具调用的
 * 回合会铺出 12 个气泡 + 12 张 `ToolCard`（还有 12 个消息头）；现在它是**一行**：
 *
 *     ⚙ 12 次工具调用 · 2 失败 · 1 拒绝 · 3 进行中 · 41s
 *
 * 点击展开才按原顺序露出每张卡（卡自身的折叠行为不变）。摘要由 `partIds`
 * 对应的 parts 现算（`summarizeRun`），不读 store、不缓存字符串键——手机端没有
 * 选择器缓存，行本身只在 `group()` 结果变化时重建。
 *
 * - 失败数/拒绝数**必须**留在摘要行：折叠是隐藏细节，不是隐藏结局（§3.2）。
 * - `calls === 0`（纯 reasoning 段）：不出 `⚙`、不出现「0 次工具调用」，只按序
 *   出 parts（对齐 Web 的 `is-quiet`，fixture D）。
 * - `approved` 是**渲染层**的次要件（`· N 次批准`），排在耗时之后，来自 live 审批
 *   状态；它**不是** `summary` 段（live-only，reload 就没了，见 design §4）。
 */

import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
import {
  formatToolDuration,
  summarizeRun,
  summarySegments,
  type SummarySegment,
} from '../transcript/blocks';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { PartRow } from './PartRow';
import { RunningMark, runningTextColor } from './RunningMark';

/** One part the caller resolved through its id, plus the owning message's stamp. */
export interface RunPartEntry {
  part: Part;
  time?: string;
  /** The owning message is still streaming (a reasoning label hides its count). */
  streaming?: boolean;
}

export interface ToolRunRowProps {
  /** `block.partIds` resolved to parts, in wire order. */
  parts: RunPartEntry[];
  /** First→last span of the run (`block.durationMs`); `null` while running. */
  durationMs?: number | null;
  /** Inside a bubble (inline run): no outer margin, tighter corner. */
  inline?: boolean;
  /** `partId → 1-based reasoning step` (marker copy, see `PartRow`). */
  reasoningSteps?: Map<string, number>;
  /**
   * 契约 §40：这段折叠里有一张**待答的队头决策卡**时强制展开。
   *
   * 决策卡是内联的：用户不展开这段工具调用就永远看不到问题，而吸底条只给
   * 计数、不给答案。答完 / 不是队头后恢复普通折叠行为（与 Web 端一致）。
   */
  forceOpen?: boolean;
}

/**
 * `chat.tools.*` key → tone: outcomes are error, the tally is neutral, and
 * `active` (a tool call still in flight) is *brand* — it means "happening now",
 * not "something went wrong". Only `failed` / `denied` are alarm-coloured.
 */
const SEGMENT_TONE: Record<string, 'neutral' | 'error' | 'brand' | 'success'> = {
  'chat.tools.summary': 'neutral',
  'chat.tools.failed': 'error',
  'chat.tools.denied': 'error',
  'chat.tools.active': 'brand',
  'chat.tools.approved': 'success',
};

export function ToolRunRow({
  parts,
  durationMs,
  inline = false,
  reasoningSteps,
  forceOpen = false,
}: ToolRunRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [open, setOpen] = useState(false);
  const shown = open || forceOpen;

  // Only tool parts feed the tally; reasoning parts still render when expanded.
  const summary = summarizeRun(parts.map((entry) => entry.part));
  const segments = summarySegments(summary);
  const duration = formatToolDuration(durationMs);

  const body = (
    <View style={styles.body}>
      {parts.map((entry, index) => (
        <PartRow
          key={entry.part.id ?? `${index}`}
          part={entry.part}
          time={entry.time}
          streaming={entry.streaming === true}
          frameWidth={undefined}
          step={reasoningSteps?.get(entry.part.id)}
        />
      ))}
    </View>
  );

  // Reasoning-only run: no tools to count, so no misleading `⚙ 0` (§3.2).
  if (summary.calls === 0) {
    return <View style={[styles.quiet, inline ? styles.quietInline : null]}>{body}</View>;
  }

  return (
    <View
      style={[styles.card, inline ? styles.cardInline : null]}
      testID={`tool-run-${summary.calls}`}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={segments.map((segment) => segmentText(segment)).join(' · ')}
        onPress={() => setOpen((value) => !value)}
        style={({ pressed }) => [styles.head, pressed ? styles.pressed : null]}
      >
        <Text style={styles.caret}>{shown ? '▾' : '▸'}</Text>
        <Text style={styles.gear}>⚙</Text>
        {segments.map((segment, index) => {
          // `N 进行中`: the one segment that breathes (design §4 → brand).
          const running = segment.key === 'chat.tools.active';
          return (
            <View key={segment.key} style={styles.segmentGroup}>
              {index > 0 ? <Text style={[styles.segment, { color: colors.faint }]}>·</Text> : null}
              {running ? <RunningMark style={styles.segmentMark} /> : null}
              <Text
                style={[styles.segment, { color: toneColor(SEGMENT_TONE[segment.key], colors) }]}
              >
                {segmentText(segment)}
              </Text>
            </View>
          );
        })}
        {duration ? <Text style={styles.duration}>{duration}</Text> : null}
        {/* §4: `approved` is **not** a `summary` segment (live-only, not
            derivable from `partIds`); the row appends its own tally after the
            span, and the expanded single card carries the ✓ mark. */}
        {summary.approved > 0 ? (
          <Text
            style={[styles.segment, { color: colors.successMuted }]}
            testID={`tool-run-approved-${summary.approved}`}
          >
            {t('chat.tools.approved', { n: summary.approved })}
          </Text>
        ) : null}
      </Pressable>
      {shown ? body : null}
    </View>
  );
}

/** `{ key: 'chat.tools.summary', n: 12 }` → `12 次工具调用` (i18n owns the words). */
function segmentText(segment: SummarySegment): string {
  return t(segment.key, { n: segment.n });
}

function toneColor(
  tone: 'neutral' | 'error' | 'brand' | 'success' | undefined,
  colors: Palette,
): string {
  if (tone === 'error') return colors.error;
  if (tone === 'brand') return runningTextColor(colors);
  if (tone === 'success') return colors.successMuted;
  return colors.muted;
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    card: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      overflow: 'hidden',
    },
    cardInline: {
      marginHorizontal: 0,
      marginBottom: 0,
      backgroundColor: 'transparent',
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    pressed: {
      backgroundColor: colors.selected,
    },
    caret: {
      fontSize: 11,
      color: colors.faint,
    },
    gear: {
      fontSize: 12,
      color: colors.muted,
    },
    segment: {
      fontSize: 12,
      fontWeight: '600',
    },
    segmentGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs / 2,
    },
    segmentMark: {
      fontSize: 8,
    },
    duration: {
      fontSize: 10,
      color: colors.faint,
      fontFamily: mono,
    },
    body: {
      paddingHorizontal: spacing.sm,
      paddingBottom: spacing.sm,
      gap: spacing.xs,
    },
    quiet: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.md,
      gap: spacing.xs,
    },
    quietInline: {
      marginHorizontal: 0,
      marginBottom: 0,
    },
  });
