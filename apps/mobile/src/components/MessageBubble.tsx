/**
 * One `message` block (design §2.2): a user turn, an assistant turn with prose,
 * a streaming turn, a system event — never a tool-only turn (those are folded
 * into a `run` row by `transcript/blocks.ts`).
 *
 * 旧实现逐个 part 画 `ToolCard`，于是一条「12 次工具」的消息自己就是 12 张卡。
 * 现在气泡里只管：正文（markdown / 用户原文）、折叠的 reasoning、附件、以及
 * **就地折叠**的工具段（同一消息内的 tool part 合成一行 `⚙ N 次工具调用`，展开
 * 才出卡；设计 §2.3 第 3 条：跨消息的折叠由 `run` 块负责，消息内不跨边界）。
 */

import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
import { formatStamp } from '../store/selectors';
import type { MessageView } from '../store/reducer';
import type { SteerChip } from '../store/steers';
import type { TurnNotice } from '../transcript/blocks';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { PartRow } from './PartRow';
import { SteerChipRow } from './SteerChip';
import { ToolRunRow } from './ToolRunRow';

/**
 * Readable width for a bubble's markdown, in points.
 *
 * The row is a plain flex child of the message list, so its width is the pane
 * width — definite, unlike the bubble's own (content-sized) width. From it:
 * page gutters, the bubble's `maxWidth` ratio and its horizontal padding.
 * `0` until the first layout pass; tables then fall back to the screen width.
 */
export function bubbleFrameWidth(rowWidth: number): number {
  if (rowWidth <= 0) return 0;
  const content = rowWidth - spacing.lg * 2;
  return Math.max(0, content * BUBBLE_MAX_WIDTH - spacing.md * 2);
}

/** Mirrors `bubble.maxWidth`; a ratio, so it holds on any screen size. */
const BUBBLE_MAX_WIDTH = 0.92;

/** §29.2 `data.notice` → one hint line inside the bubble (token `empty_response`). */
function noticeCopy(notice: TurnNotice): { icon: string; key: string } {
  if (notice === 'tools_only') return { icon: '⚙', key: 'mobile.notice.toolsOnly' };
  if (notice === 'max_iterations') return { icon: '↻', key: 'mobile.notice.maxIterations' };
  return { icon: '∅', key: 'mobile.notice.empty' };
}

export interface MessageBubbleProps {
  message: MessageView;
  /** `message.data.notice` as the block carries it (empty / tools_only / max_iterations). */
  notice?: TurnNotice;
  /**
   * ADR-0007: delivery chips drawn inside the user bubble — the steers the turn
   * read (`data.steer_of` points here) and, for a break takeover, its own chip.
   */
  chips?: SteerChip[];
  /** One-second ticker for `pending` seconds (never a local timeout). */
  steerNow?: number;
  onSteerLongPress?(chip: SteerChip): void;
}

export function MessageBubble({
  message,
  notice,
  chips = [],
  steerNow = 0,
  onSteerLongPress,
}: MessageBubbleProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const [rowWidth, setRowWidth] = useState(0);
  const frameWidth = bubbleFrameWidth(rowWidth);
  if (message.role === 'system') {
    return (
      <View style={styles.systemRow}>
        <Text style={styles.systemText}>
          {message.parts.map((part) => part.text ?? '').join(' ')}
        </Text>
      </View>
    );
  }

  const isUser = message.role === 'user';
  const hasContent = message.parts.length > 0;
  // Tool parts of a prose message fold **inside** the bubble (§2.3 point 3):
  // one row per message, never crossing a message boundary.
  const tools: Part[] = isUser ? [] : message.parts.filter((part) => part.type === 'tool');
  const rest = message.parts.filter((part) => part.type !== 'tool');
  const hint = notice ? noticeCopy(notice) : null;

  return (
    <View
      style={[styles.row, isUser ? styles.rowUser : styles.rowAssistant]}
      onLayout={(event) => {
        const width = Math.round(event.nativeEvent.layout.width);
        if (width !== rowWidth) setRowWidth(width);
      }}
    >
      <View style={[styles.bubble, isUser ? styles.userBubble : styles.assistantBubble]}>
        <View style={styles.metaRow}>
          <Text style={styles.role}>
            {isUser ? t('chat.role.user') : t('mobile.chat.assistant')}
          </Text>
          <Text style={styles.time}>{formatStamp(message.created_at)}</Text>
        </View>
        {rest.map((part) => (
          <PartRow
            key={part.id}
            part={part}
            literal={isUser}
            frameWidth={frameWidth}
            time={message.created_at}
            streaming={message.status === 'streaming'}
          />
        ))}
        {tools.length > 0 ? (
          <ToolRunRow
            inline
            parts={tools.map((part) => ({
              part,
              time: message.created_at,
              streaming: message.status === 'streaming',
            }))}
            durationMs={null}
          />
        ) : null}
        {hint ? (
          <View style={styles.noticeRow} testID={`message-notice-${notice}`}>
            <Text style={[styles.noticeIcon, { color: colors.warn }]}>{hint.icon}</Text>
            <Text style={styles.noticeText}>{t(hint.key)}</Text>
          </View>
        ) : null}
        {!hasContent && !isUser && !hint ? <Text style={styles.dots}>…</Text> : null}
        {chips.length > 0 ? (
          <View style={styles.chipStack} testID={`message-chips-${message.id}`}>
            {chips.map((chip) => (
              <SteerChipRow
                key={chip.messageId}
                chip={chip}
                now={steerNow}
                onLongPress={onSteerLongPress}
              />
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      paddingHorizontal: spacing.lg,
      marginBottom: spacing.md,
    },
    rowUser: {
      justifyContent: 'flex-end',
    },
    rowAssistant: {
      justifyContent: 'flex-start',
    },
    bubble: {
      maxWidth: '92%',
      borderRadius: radius.lg,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      gap: spacing.sm,
    },
    userBubble: {
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderTopRightRadius: radius.sm,
    },
    assistantBubble: {
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderTopLeftRadius: radius.sm,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    role: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.muted,
    },
    time: {
      fontSize: 10,
      color: colors.faint,
    },
    dots: {
      fontSize: 15,
      color: colors.faint,
    },
    noticeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    noticeIcon: {
      fontSize: 11,
    },
    noticeText: {
      fontSize: 11,
      color: colors.faint,
    },
    chipStack: {
      gap: 2,
      marginTop: spacing.xs,
    },
    systemRow: {
      alignItems: 'center',
      paddingHorizontal: spacing.lg,
      marginBottom: spacing.md,
    },
    systemText: {
      fontSize: 11,
      color: colors.faint,
    },
  });
