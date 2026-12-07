/**
 * One part inside a bubble or inside an expanded run.
 *
 * Extracted from `MessageBubble` so a folded `run` renders its parts with the
 * exact same widgets as prose does (design §3.3: 「展开 = 现有的单条实现原样复用」):
 *
 *   - `tool`      → `ToolCard` (its own fold + `time` from the owning message);
 *   - `reasoning` → **one constant-height line** (`▸ 推理 · 第 3 步`). The body is
 *     not inline at all any more: the live text streams in the fixed pane above
 *     the composer (`ReasoningPane`), and a tap on the marker opens the full
 *     text in `ReasoningSheet`. Nothing here grows with a token, which is what
 *     keeps the transcript from re-flowing mid-turn;
 *   - `file`      → image thumbnail / filename chip (docs/UPLOADS.md);
 *   - `text`      → markdown for the assistant, literal for the user.
 */

import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
import { REASONING_MARKER_HEIGHT, reasoningMarkerLabel } from '../transcript/reasoning';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';
import { isImageAttachment } from '../uploads/attachment';
import { AttachmentImage } from './AttachmentImage';
import { Markdown } from './Markdown';
import { ToolCard } from './ToolCard';

export interface PartRowProps {
  part: Part;
  /** User copy is literal; assistant copy is markdown. */
  literal?: boolean;
  /** Readable width for markdown tables (see `bubbleFrameWidth`). */
  frameWidth?: number;
  /** ISO `created_at` of the owning message (§3.3: the card's own wall clock). */
  time?: string;
  /** The owning message is still streaming (marker copy stays step-based). */
  streaming?: boolean;
  /** 1-based step within the turn (from `reasoningStepMap`, 0 = unknown). */
  step?: number;
  /** Tap on the reasoning marker → full text in the screen's sheet. */
  onOpenReasoning?(text: string, step: number): void;
}

/**
 * The transcript's only representation of reasoning: one line, fixed height.
 *
 * `numberOfLines={1}` + `REASONING_MARKER_HEIGHT` are the guarantee: whatever
 * the text length, this row measures exactly 16pt (plus the row's own padding),
 * so a streamed delta cannot change the list's layout.
 */
function ReasoningMarker({
  part,
  step = 0,
  streaming = false,
  onOpen,
}: {
  part: Part;
  step?: number;
  streaming?: boolean;
  onOpen?: (text: string, step: number) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const text = part.text ?? '';
  if (!text.trim()) return null;
  const label = reasoningMarkerLabel({
    word: t('model.reasoning'),
    step,
    template: t('mobile.reasoning.step'),
  });
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy: streaming }}
      testID={`reasoning-marker-${part.id}`}
      onPress={() => onOpen?.(text, step)}
      hitSlop={8}
      style={styles.reasoning}
    >
      <Text style={styles.reasoningLabel} numberOfLines={1}>
        ▸ {label}
      </Text>
    </Pressable>
  );
}

export function PartRow({
  part,
  literal = false,
  frameWidth,
  time,
  streaming = false,
  step = 0,
  onOpenReasoning,
}: PartRowProps) {
  const styles = useThemedStyles(makeStyles);
  if (part.type === 'tool') return <ToolCard part={part} time={time} />;
  if (part.type === 'reasoning')
    return (
      <ReasoningMarker part={part} step={step} streaming={streaming} onOpen={onOpenReasoning} />
    );
  if (part.type === 'file') {
    // docs/UPLOADS.md: image attachments render as a thumbnail that opens full
    // screen; anything else keeps the filename chip.
    if (isImageAttachment(part.state ?? null)) {
      return <AttachmentImage state={part.state ?? null} />;
    }
    return (
      <View style={styles.fileChip}>
        <Text style={styles.fileText} numberOfLines={1}>
          {part.text || t('files.title')}
        </Text>
      </View>
    );
  }
  if (literal) {
    return (
      <Text style={styles.text} selectable>
        {part.text ?? ''}
      </Text>
    );
  }
  return <Markdown text={part.text ?? ''} frameWidth={frameWidth} />;
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    text: {
      fontSize: 15,
      lineHeight: 22,
      color: colors.text,
    },
    reasoning: {
      // A fixed 16pt row: the marker can never grow, whatever the part's text.
      height: REASONING_MARKER_HEIGHT,
      justifyContent: 'center',
      borderLeftWidth: 2,
      borderLeftColor: colors.lineStrong,
      paddingLeft: spacing.sm,
      overflow: 'hidden',
    },
    reasoningLabel: {
      fontSize: 10,
      lineHeight: 14,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      color: colors.faint,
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
  });
