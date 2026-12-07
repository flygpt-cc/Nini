/**
 * One part inside a bubble or inside an expanded run.
 *
 * Extracted from `MessageBubble` so a folded `run` renders its parts with the
 * exact same widgets as prose does (design §3.3: 「展开 = 现有的单条实现原样复用」):
 *
 *   - `tool`      → `ToolCard` (its own fold + `time` from the owning message);
 *   - `reasoning` → one collapsed line (`▸ 推理`), expanded on tap — the Web
 *     console's `<details class="reasoning">` in RN form. The open block is
 *     capped at {@link REASONING_MAX_LINES} lines so a streaming part cannot
 *     keep changing its height (design §6.3); 「展开全部」 lifts the cap;
 *   - `file`      → image thumbnail / filename chip (docs/UPLOADS.md);
 *   - `text`      → markdown for the assistant, literal for the user.
 */

import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { TextLayoutEvent } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
import {
  REASONING_MAX_HEIGHT,
  REASONING_MAX_LINES,
  reasoningLabel,
  reasoningLineCount,
} from '../transcript/reasoning';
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
  /** The owning message is still streaming (label counts stay hidden). */
  streaming?: boolean;
}

/**
 * Reasoning is folded by default; the label is the only thing on screen. The
 * open block never grows past {@link REASONING_MAX_HEIGHT} unless the user asked
 * for everything, and the fade + toggle appear only once the turn finished —
 * during streaming a changing control would be the same flicker we removed.
 */
function ReasoningRow({ part, streaming = false }: { part: Part; streaming?: boolean }) {
  const styles = useThemedStyles(makeStyles);
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  // Visual lines (wrapped long lines count too) measured by the native text
  // layout; the newline count is the floor before the first layout pass.
  const [measuredLines, setMeasuredLines] = useState(0);
  const text = part.text ?? '';
  if (!text.trim()) return null;
  const lines = Math.max(reasoningLineCount(text), measuredLines);
  const overflow = lines > REASONING_MAX_LINES;
  // While streaming the cap holds no matter what the user tapped: the block
  // must not grow mid-turn (the toggle is hidden until the turn ends anyway).
  const showEverything = showAll && !streaming;
  const clipped = !showEverything;
  const label = reasoningLabel({
    word: t('model.reasoning'),
    unit: t('mobile.reasoning.unit'),
    lines,
    streaming,
  });
  const onTextLayout = (event: TextLayoutEvent) => {
    const count = event.nativeEvent.lines.length;
    if (count !== measuredLines) setMeasuredLines(count);
  };
  return (
    <View style={styles.reasoning}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        hitSlop={8}
      >
        <Text style={styles.reasoningLabel}>
          {open ? '▾' : '▸'} {label}
        </Text>
      </Pressable>
      {open ? (
        <>
          <View style={clipped ? styles.reasoningCap : undefined}>
            <Text style={styles.reasoningText} selectable onTextLayout={onTextLayout}>
              {text}
            </Text>
            {clipped && overflow ? (
              <View pointerEvents="none" style={styles.reasoningFade}>
                <View style={[styles.fadeBand, { opacity: 0.2 }]} />
                <View style={[styles.fadeBand, { opacity: 0.5 }]} />
                <View style={[styles.fadeBand, { opacity: 0.8 }]} />
              </View>
            ) : null}
          </View>
          {overflow && !streaming ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showAll }}
              onPress={() => setShowAll((value) => !value)}
              hitSlop={8}
            >
              <Text style={styles.reasoningToggle}>
                {showAll
                  ? `▴ ${t('mobile.reasoning.collapse')}`
                  : `▾ ${t('mobile.reasoning.expandAll')}`}
              </Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

export function PartRow({
  part,
  literal = false,
  frameWidth,
  time,
  streaming = false,
}: PartRowProps) {
  const styles = useThemedStyles(makeStyles);
  if (part.type === 'tool') return <ToolCard part={part} time={time} />;
  if (part.type === 'reasoning') return <ReasoningRow part={part} streaming={streaming} />;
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
    /** The 6-line ceiling (`REASONING_MAX_HEIGHT`) and its bottom fade. */
    reasoningCap: {
      maxHeight: REASONING_MAX_HEIGHT,
      overflow: 'hidden',
    },
    reasoningFade: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      height: 24,
      flexDirection: 'column',
    },
    fadeBand: {
      flex: 1,
      backgroundColor: colors.surface,
    },
    reasoningToggle: {
      fontSize: 10,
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
