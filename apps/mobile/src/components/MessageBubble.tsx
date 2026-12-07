import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
import { formatStamp } from '../store/selectors';
import type { MessageView } from '../store/reducer';
import type { SteerChip } from '../store/steers';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';
import { isImageAttachment } from '../uploads/attachment';
import { AttachmentImage } from './AttachmentImage';
import { Markdown } from './Markdown';
import { SteerChipRow } from './SteerChip';
import { ToolCard } from './ToolCard';

function TextPart({ part }: { part: Part }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Text style={styles.text} selectable>
      {part.text ?? ''}
    </Text>
  );
}

/** Assistant copy is markdown; user copy stays literal (what you typed is what you see). */
function AssistantTextPart({ part, frameWidth }: { part: Part; frameWidth?: number }) {
  return <Markdown text={part.text ?? ''} frameWidth={frameWidth} />;
}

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

function ReasoningPart({ part }: { part: Part }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.reasoning}>
      <Text style={styles.reasoningLabel}>{t('model.reasoning')}</Text>
      <Text style={styles.reasoningText} selectable>
        {part.text ?? ''}
      </Text>
    </View>
  );
}

export interface MessageBubbleProps {
  message: MessageView;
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
  chips = [],
  steerNow = 0,
  onSteerLongPress,
}: MessageBubbleProps) {
  const styles = useThemedStyles(makeStyles);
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
        {message.parts.map((part) => {
          if (part.type === 'tool') return <ToolCard key={part.id} part={part} />;
          if (part.type === 'reasoning') return <ReasoningPart key={part.id} part={part} />;
          if (part.type === 'file') {
            // docs/UPLOADS.md: image attachments render as a thumbnail that
            // opens full screen; anything else keeps the filename chip.
            if (isImageAttachment(part.state ?? null)) {
              return <AttachmentImage key={part.id} state={part.state ?? null} />;
            }
            return (
              <View key={part.id} style={styles.fileChip}>
                <Text style={styles.fileText} numberOfLines={1}>
                  {part.text || t('files.title')}
                </Text>
              </View>
            );
          }
          return isUser ? (
            <TextPart key={part.id} part={part} />
          ) : (
            <AssistantTextPart key={part.id} part={part} frameWidth={frameWidth} />
          );
        })}
        {!hasContent && !isUser ? <Text style={styles.dots}>…</Text> : null}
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
    text: {
      fontSize: 15,
      lineHeight: 22,
      color: colors.text,
    },
    dots: {
      fontSize: 15,
      color: colors.faint,
    },
    reasoning: {
      borderLeftWidth: 2,
      borderLeftColor: colors.lineStrong,
      paddingLeft: spacing.sm,
      gap: 2,
    },
    reasoningLabel: {
      fontSize: 10,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      color: colors.faint,
    },
    reasoningText: {
      fontSize: 13,
      lineHeight: 19,
      color: colors.muted,
      fontStyle: 'italic',
    },
    fileChip: {
      alignSelf: 'flex-start',
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.sm,
      backgroundColor: colors.inlineCodeBg,
    },
    fileText: {
      fontSize: 12,
      color: colors.muted,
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
