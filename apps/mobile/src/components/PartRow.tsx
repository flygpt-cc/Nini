/**
 * One part inside a bubble or inside an expanded run.
 *
 * Extracted from `MessageBubble` so a folded `run` renders its parts with the
 * exact same widgets as prose does (design §3.3: 「展开 = 现有的单条实现原样复用」):
 *
 *   - `tool`      → `ToolCard` (its own fold + `time` from the owning message);
 *   - `reasoning` → **a block that belongs to this message** (design §6.3, third
 *     pass). Collapsed it is one constant-height line (`▸ 推理 · 第 3 步`);
 *     tapping it expands a fixed `REASONING_BODY_HEIGHT` body underneath (6 lines
 *     of 19pt + the marker), inside its own ScrollView that follows the tail
 *     while streaming. Both states have a constant height, so a streamed token
 *     can never re-flow the transcript;
 *   - `file`      → image thumbnail / filename chip (docs/UPLOADS.md);
 *   - `text`      → markdown for the assistant, literal for the user.
 */

import { useEffect, useRef, useState } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ScrollViewInstance } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
import {
  REASONING_BODY_HEIGHT,
  REASONING_KEEP_LINES,
  REASONING_LINE_HEIGHT,
  REASONING_TRANSITION_MS,
  autoScrolls,
  blockHeight,
  tailLines,
} from '../transcript/reasoning-inline';
import { REASONING_MARKER_HEIGHT, reasoningMarkerLabel } from '../transcript/reasoning';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';
import { isImageAttachment } from '../uploads/attachment';
import { AttachmentImage } from './AttachmentImage';
import { Markdown } from './Markdown';
import { useReduceMotion } from './RunningMark';
import { ToolCard } from './ToolCard';

export interface PartRowProps {
  part: Part;
  /** User copy is literal; assistant copy is markdown. */
  literal?: boolean;
  /** Readable width for markdown tables (see `bubbleFrameWidth` in `layout/bubble.ts`). */
  frameWidth?: number;
  /** ISO `created_at` of the owning message (§3.3: the card's own wall clock). */
  time?: string;
  /** The owning message is still streaming (marker copy stays step-based). */
  streaming?: boolean;
  /** 1-based step within the turn (from `reasoningStepMap`, 0 = unknown). */
  step?: number;
}

/**
 * Reasoning for one message: marker (collapsed) ↔ marker + fixed body (expanded).
 *
 * The outer height is always `blockHeight(open)` — 16pt or 130pt, never a
 * function of `text`. The body viewport is `REASONING_BODY_HEIGHT` (114pt) and
 * scrolls, so growth happens *inside* the block and the list keeps its geometry.
 */
function ReasoningBlock({
  part,
  step = 0,
  streaming = false,
}: {
  part: Part;
  step?: number;
  streaming?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotion();
  const text = part.text ?? '';
  const [open, setOpen] = useState(false);
  const height = useRef(new Animated.Value(blockHeight(false, REASONING_MARKER_HEIGHT))).current;
  const scrollRef = useRef<ScrollViewInstance>(null);

  // One-shot height change on tap: never tracks a streamed delta.
  useEffect(() => {
    const target = blockHeight(open, REASONING_MARKER_HEIGHT);
    if (reduceMotion) {
      height.setValue(target);
      return;
    }
    Animated.timing(height, {
      toValue: target,
      duration: REASONING_TRANSITION_MS,
      useNativeDriver: false,
    }).start();
  }, [open, reduceMotion, height]);

  if (!text.trim()) return null;
  const label = reasoningMarkerLabel({
    word: t('model.reasoning'),
    step,
    template: t('mobile.reasoning.step'),
  });

  return (
    <Animated.View
      testID={`reasoning-block-${part.id}`}
      // The animated height is the only size that moves; both targets are
      // constants, so 1 / 10 / 100 lines of text all measure the same block.
      style={[styles.reasoning, { height }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open, busy: streaming }}
        testID={`reasoning-marker-${part.id}`}
        onPress={() => setOpen((value) => !value)}
        hitSlop={8}
        style={styles.reasoningHead}
      >
        <Text style={styles.reasoningLabel} numberOfLines={1}>
          ▸ {label}
        </Text>
      </Pressable>
      {open ? (
        // Fixed 114pt viewport: the text grows and scrolls *inside* it, and the
        // last line stays pinned at the bottom while a step streams.
        <ScrollView
          ref={scrollRef}
          style={styles.reasoningBody}
          onContentSizeChange={() => {
            if (!autoScrolls(open)) return;
            scrollRef.current?.scrollToEnd({ animated: false });
          }}
          accessibilityLabel={t('model.reasoning')}
        >
          <Text style={styles.reasoningText} selectable>
            {tailLines(text, REASONING_KEEP_LINES)}
          </Text>
        </ScrollView>
      ) : null}
    </Animated.View>
  );
}

export function PartRow({
  part,
  literal = false,
  frameWidth,
  time,
  streaming = false,
  step = 0,
}: PartRowProps) {
  const styles = useThemedStyles(makeStyles);
  if (part.type === 'tool') return <ToolCard part={part} time={time} />;
  if (part.type === 'reasoning')
    return <ReasoningBlock part={part} step={step} streaming={streaming} />;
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
      // `blockHeight(open)` is applied by the animated `height` above; clipping
      // is what keeps the 114pt body from ever leaking past the box.
      overflow: 'hidden',
      borderLeftWidth: 2,
      borderLeftColor: colors.lineStrong,
      paddingLeft: spacing.sm,
    },
    reasoningHead: {
      // A fixed 16pt row: the marker can never grow, whatever the part's text.
      height: REASONING_MARKER_HEIGHT,
      justifyContent: 'center',
    },
    reasoningLabel: {
      fontSize: 10,
      lineHeight: 14,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      color: colors.faint,
    },
    reasoningBody: {
      // The expanded body is a constant viewport; only its content scrolls.
      height: REASONING_BODY_HEIGHT,
    },
    reasoningText: {
      fontSize: 12,
      lineHeight: REASONING_LINE_HEIGHT,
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
  });
