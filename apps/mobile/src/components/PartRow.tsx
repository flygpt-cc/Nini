/**
 * One part inside a bubble or inside an expanded run.
 *
 * Extracted from `MessageBubble` so a folded `run` renders its parts with the
 * exact same widgets as prose does (design §3.3: 「展开 = 现有的单条实现原样复用」):
 *
 *   - `tool`      → `ToolCard` (its own fold + `time` from the owning message);
 *   - `reasoning` → one collapsed line (`▸ 推理`), expanded on tap — the Web
 *     console's `<details class="reasoning">` in RN form;
 *   - `file`      → image thumbnail / filename chip (docs/UPLOADS.md);
 *   - `text`      → markdown for the assistant, literal for the user.
 */

import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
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
}

/** Reasoning is folded by default; the label is the only thing on screen. */
function ReasoningRow({ part }: { part: Part }) {
  const styles = useThemedStyles(makeStyles);
  const [open, setOpen] = useState(false);
  const text = part.text ?? '';
  if (!text.trim()) return null;
  return (
    <View style={styles.reasoning}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        hitSlop={8}
      >
        <Text style={styles.reasoningLabel}>
          {open ? '▾' : '▸'} {t('model.reasoning')}
        </Text>
      </Pressable>
      {open ? (
        <Text style={styles.reasoningText} selectable>
          {text}
        </Text>
      ) : null}
    </View>
  );
}

export function PartRow({ part, literal = false, frameWidth, time }: PartRowProps) {
  const styles = useThemedStyles(makeStyles);
  if (part.type === 'tool') return <ToolCard part={part} time={time} />;
  if (part.type === 'reasoning') return <ReasoningRow part={part} />;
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
