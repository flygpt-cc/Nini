import { memo, useMemo } from 'react';
import type { StyleProp, TextStyle } from 'react-native';
import {
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';

import { t } from '../i18n';
import { copyWithToast } from '../lib/copy-actions';
import { codeCopyText } from '../lib/copy';
import { useLocalFilePreview } from '../lib/localFilePreviewContext';
import {
  parseInline,
  parseMarkdown,
  type Block,
  type CodeBlock,
  type InlineToken,
  type ListBlock,
  type QuoteBlock,
  type TableAlign,
  type TableBlock,
} from '../markdown/parse';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * Assistant text renderer for the subset in `src/markdown/parse.ts`.
 *
 * No parser dependency, no syntax highlighter: code keeps its monospace ground
 * and a left rail, everything else is archive-palette text. Tables are laid out
 * by hand (no `flex` table exists in RN): columns start from an equal share of
 * the readable width, grow when a cell holds long text, and the whole grid
 * scrolls sideways instead of clipping when it no longer fits the screen.
 *
 * The renderer is memoised on `text`, so a streaming delta only re-parses the
 * part it belongs to (same contract as the web console's `<Markdown>`).
 */

type MdStyles = ReturnType<typeof makeStyles>;

function tokenStyle(token: InlineToken, styles: MdStyles): StyleProp<TextStyle> {
  switch (token.type) {
    case 'strong':
      return styles.strong;
    case 'em':
      return styles.em;
    case 'del':
      return styles.del;
    case 'code':
      return styles.inlineCode;
    case 'link':
      return styles.link;
    default:
      return null;
  }
}

function InlineRuns({ tokens }: { tokens: InlineToken[] }) {
  const styles = useThemedStyles(makeStyles);
  const openFile = useLocalFilePreview();
  return (
    <>
      {tokens.map((token, index) => {
        if (token.type === 'link') {
          return (
            <Text
              key={index}
              style={styles.link}
              accessibilityRole="link"
              accessibilityLabel={token.text}
              onPress={() => {
                void Linking.openURL(token.href).catch(() => undefined);
              }}
            >
              {token.text}
            </Text>
          );
        }
        if (token.type === 'file-link') {
          if (!openFile) {
            return (
              <Text key={index} style={styles.fileLinkStatic} selectable>
                {token.text}
              </Text>
            );
          }
          return (
            <Text
              key={index}
              style={styles.link}
              accessibilityRole="link"
              accessibilityLabel={token.text}
              onPress={() => openFile(token.href)}
            >
              {token.text}
            </Text>
          );
        }
        if (token.type === 'code' && token.href && openFile) {
          return (
            <Text
              key={index}
              style={[styles.inlineCode, styles.fileCodeLink]}
              accessibilityRole="link"
              accessibilityLabel={token.text}
              onPress={() => openFile(token.href as string)}
            >
              {token.text}
            </Text>
          );
        }
        return (
          <Text key={index} style={tokenStyle(token, styles)}>
            {token.text}
          </Text>
        );
      })}
    </>
  );
}

function InlineTokens({ text }: { text: string }) {
  const tokens = useMemo(() => parseInline(text), [text]);
  return <InlineRuns tokens={tokens} />;
}

function CodeView({ block }: { block: CodeBlock }) {
  const styles = useThemedStyles(makeStyles);
  // Streaming: the closing fence has not arrived, so the model is still inside
  // the block. Show the raw fence + body as plain text; colour it once closed.
  // No copy button yet: the body is still moving, so there is nothing stable to
  // copy (the message-level entry covers what is already there).
  if (!block.closed) {
    return (
      <Text style={styles.text} selectable>
        {`${block.fence}${block.lang}\n${block.text}`}
      </Text>
    );
  }
  return (
    <View style={styles.codeWrap}>
      <View style={styles.codeBar}>
        <Text style={styles.codeLang} numberOfLines={1}>
          {block.lang || t('copy.codeLang')}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('copy.code')}
          hitSlop={8}
          testID="code-copy"
          onPress={() => {
            void copyWithToast(codeCopyText(block));
          }}
          style={({ pressed }) => (pressed ? styles.codeCopyPressed : null)}
        >
          <Text style={styles.codeCopy}>{t('action.copy')}</Text>
        </Pressable>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.codeScroll}
        contentContainerStyle={styles.codeContent}
      >
        <Text style={styles.codeText} selectable>
          {block.text}
        </Text>
      </ScrollView>
    </View>
  );
}

function ListView({ block }: { block: ListBlock }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.list}>
      {block.items.map((item, index) => {
        const marker = block.ordered ? `${block.start + index}.` : '•';
        return (
          <View key={index} style={[styles.listRow, { paddingLeft: item.depth * 14 }]}>
            {block.ordered ? (
              <Text style={[styles.marker, styles.markerOrdered]}>{marker}</Text>
            ) : (
              <Text style={styles.marker}>{marker}</Text>
            )}
            <Text style={styles.itemText} selectable>
              <InlineTokens text={item.text} />
            </Text>
          </View>
        );
      })}
    </View>
  );
}

function QuoteView({ block }: { block: QuoteBlock }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.quote}>
      <Text style={styles.quoteText} selectable>
        <InlineTokens text={block.text} />
      </Text>
    </View>
  );
}

/* -------------------------------------------------------------------- table */

/** Cell box: 8pt side padding, 6pt top/bottom, 13pt type (same as body copy). */
const CELL_PAD_X = 8;
const CELL_PAD_Y = 6;
const CELL_FONT = 13;
const CELL_LINE = 18;
/** A column never renders narrower than this (a 2-char header still reads). */
const COL_MIN = 56;
/** …nor wider: past this the cell wraps instead of stretching the grid. */
const COL_MAX = 260;
/** Horizontal room the chat column gives a message body (bubble + page pads). */
const CHAT_INSET = 32;

/** Rough advance width: CJK/full-width glyphs are square, latin ~0.56 em. */
function glyphWidth(code: number): number {
  const wide =
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6);
  return wide ? CELL_FONT : CELL_FONT * 0.56;
}

function textWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += glyphWidth(ch.codePointAt(0) ?? 0);
  return width;
}

function cellText(tokens: InlineToken[]): string {
  let text = '';
  for (const token of tokens) text += token.text;
  return text;
}

/** `1,234` / `12ms` / `38%` — a figure, so mono reads better than the body face. */
function isFigure(tokens: InlineToken[]): boolean {
  if (tokens.length !== 1 || tokens[0].type !== 'text') return false;
  const value = tokens[0].text.trim();
  if (!/\d/.test(value)) return false;
  return /^[-+]?[\d][\d.,:_%+\-/ ]*(ms|s|kb|mb|gb|tb|b|px|pt|x|×)?$/i.test(value);
}

/**
 * Column widths.
 *
 * Start from an equal share of the readable width (`等分`), then let a column
 * whose content is wider than its share take the room it needs — capped at
 * `COL_MAX`, where the cell wraps instead. The sum is the grid width; anything
 * past the frame goes to the horizontal ScrollView rather than being cut.
 */
function columnWidths(block: TableBlock, available: number): number[] {
  const columns = block.header.length;
  if (columns === 0) return [];
  const share = available / columns;
  const natural = block.header.map((_, column) => {
    let widest = 0;
    for (const cell of [block.header[column], ...block.rows.map((row) => row[column])]) {
      if (cell) widest = Math.max(widest, textWidth(cellText(cell)));
    }
    return Math.min(COL_MAX, Math.max(COL_MIN, widest + CELL_PAD_X * 2));
  });

  const widths = natural.map((width) => Math.max(width, share));
  const total = widths.reduce((sum, width) => sum + width, 0);

  if (total < available) {
    // Short table: fill the frame exactly, so the outer border lines up with the
    // surrounding text instead of stopping a few points short.
    widths[widths.length - 1] += available - total;
  } else if (total - available < columns) {
    // Rounding drift only (< 1pt per column): shave it off the widest column
    // rather than showing a scroll indicator for a table that visibly fits.
    const widest = widths.indexOf(Math.max(...widths));
    widths[widest] -= total - available;
  }
  return widths.map((width) => Math.round(width));
}

function TableCell({
  tokens,
  align,
  width,
  header,
  divider,
}: {
  tokens: InlineToken[];
  align: TableAlign | null;
  width: number;
  header: boolean;
  divider: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const figure = !header && isFigure(tokens);
  return (
    <View style={[styles.tableCell, { width }, divider ? styles.tableCellDivider : null]}>
      <Text
        selectable
        style={[
          styles.tableCellText,
          header ? styles.tableHeadText : null,
          figure ? styles.tableFigure : null,
          { textAlign: align ?? 'left' },
        ]}
      >
        <InlineRuns tokens={tokens} />
      </Text>
    </View>
  );
}

function TableView({ block, frameWidth }: { block: TableBlock; frameWidth?: number }) {
  const styles = useThemedStyles(makeStyles);
  const { width: windowWidth } = useWindowDimensions();
  // The bubble owns the readable width and hands it down (`MessageBubble`): a
  // table must never widen its own parent, or the horizontal ScrollView would
  // keep feeding its content width back into the layout. Standalone use (no
  // bubble) falls back to the screen minus the chat gutters.
  const available = Math.max(
    120,
    frameWidth && frameWidth > 0 ? frameWidth : windowWidth - CHAT_INSET,
  );
  const widths = useMemo(() => columnWidths(block, available), [block, available]);
  const gridWidth = widths.reduce((sum, width) => sum + width, 0);
  const scrolls = gridWidth > available;

  return (
    <View style={styles.tableWrap}>
      <ScrollView
        horizontal
        // Only advertise scrolling when the grid really is wider than the frame.
        showsHorizontalScrollIndicator={scrolls}
        // A horizontal ScrollView sizes itself to its content, which would grow
        // the bubble instead of scrolling — pin the frame to the readout width.
        style={[styles.tableScroll, { width: Math.round(available) }]}
        contentContainerStyle={styles.tableScrollContent}
        // Keep vertical chat scrolling in charge of the gesture, not the table.
        directionalLockEnabled
      >
        <View style={[styles.table, { width: gridWidth }]}>
          <View style={[styles.tableRow, styles.tableHeadRow]}>
            {block.header.map((cell, column) => (
              <TableCell
                key={column}
                tokens={cell}
                align={block.align[column] ?? null}
                width={widths[column]}
                header
                divider={column < block.header.length - 1}
              />
            ))}
          </View>
          {block.rows.map((row, index) => (
            <View key={index} style={[styles.tableRow, styles.tableBodyRow]}>
              {row.map((cell, column) => (
                <TableCell
                  key={column}
                  tokens={cell}
                  align={block.align[column] ?? null}
                  width={widths[column]}
                  header={false}
                  divider={column < block.header.length - 1}
                />
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

function BlockView({ block, frameWidth }: { block: Block; frameWidth?: number }) {
  const styles = useThemedStyles(makeStyles);
  switch (block.type) {
    case 'heading': {
      const style = block.level === 1 ? styles.h1 : block.level === 2 ? styles.h2 : styles.h3;
      return (
        <Text style={[style, styles.headingText]} selectable>
          <InlineTokens text={block.text} />
        </Text>
      );
    }
    case 'code':
      return <CodeView block={block} />;
    case 'table':
      return <TableView block={block} frameWidth={frameWidth} />;
    case 'list':
      return <ListView block={block} />;
    case 'quote':
      return <QuoteView block={block} />;
    case 'divider':
      return <View style={styles.divider} />;
    default:
      return (
        <Text style={styles.text} selectable>
          <InlineTokens text={block.text} />
        </Text>
      );
  }
}

export const Markdown = memo(function Markdown({
  text,
  frameWidth,
}: {
  text: string;
  /**
   * Readable width inside the bubble, in points. Tables lay their columns out
   * against it and scroll sideways past it; other blocks ignore it. Omitted →
   * the renderer falls back to the screen width minus the chat gutters.
   */
  frameWidth?: number;
}) {
  const styles = useThemedStyles(makeStyles);
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <View style={styles.root}>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} frameWidth={frameWidth} />
      ))}
    </View>
  );
});

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      gap: spacing.sm,
    },
    text: {
      fontSize: 15,
      lineHeight: 22,
      color: colors.text,
    },
    headingText: {
      color: colors.text,
      fontWeight: '700',
    },
    h1: {
      fontSize: 19,
      lineHeight: 26,
    },
    h2: {
      fontSize: 17,
      lineHeight: 24,
    },
    h3: {
      fontSize: 15.5,
      lineHeight: 22,
    },
    strong: {
      fontWeight: '700',
      color: colors.text,
    },
    em: {
      fontStyle: 'italic',
    },
    del: {
      textDecorationLine: 'line-through',
      color: colors.muted,
    },
    inlineCode: {
      fontFamily: mono,
      fontSize: 13.5,
      color: colors.text,
      backgroundColor: colors.inlineCodeBg,
    },
    link: {
      color: colors.indigoText,
      textDecorationLine: 'underline',
    },
    fileLinkStatic: {
      color: colors.text,
    },
    fileCodeLink: {
      color: colors.indigoText,
      textDecorationLine: 'underline',
    },
    codeWrap: {
      backgroundColor: colors.codeBg,
      borderLeftWidth: 2,
      borderLeftColor: colors.lineStrong,
      borderRadius: radius.sm,
      overflow: 'hidden',
    },
    // Language label on the left, the block's own copy button on the right. The
    // label is part of the chrome, so `codeCopyText` copies the body only.
    codeBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    codeLang: {
      flexShrink: 1,
      fontFamily: mono,
      fontSize: 10,
      letterSpacing: 0.5,
      color: colors.faint,
    },
    codeCopy: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
    },
    codeCopyPressed: {
      opacity: 0.6,
    },
    codeScroll: {
      alignSelf: 'stretch',
    },
    codeContent: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    codeText: {
      fontFamily: mono,
      fontSize: 12.5,
      lineHeight: 18,
      color: colors.text,
    },
    list: {
      gap: spacing.xs,
    },
    listRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
    },
    marker: {
      width: 18,
      fontSize: 15,
      lineHeight: 22,
      color: colors.muted,
    },
    markerOrdered: {
      width: 24,
      fontFamily: mono,
      fontSize: 13.5,
      lineHeight: 22,
    },
    itemText: {
      flex: 1,
      fontSize: 15,
      lineHeight: 22,
      color: colors.text,
    },
    quote: {
      borderLeftWidth: 2,
      borderLeftColor: colors.lineStrong,
      paddingLeft: spacing.sm,
    },
    quoteText: {
      fontSize: 14.5,
      lineHeight: 21,
      color: colors.muted,
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.lineStrong,
      marginVertical: spacing.xs,
    },
    tableWrap: {
      alignSelf: 'stretch',
      // 8pt of air above and below the grid.
      marginVertical: spacing.sm,
    },
    tableScroll: {
      alignSelf: 'stretch',
    },
    tableScrollContent: {
      flexGrow: 1,
    },
    table: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.sm,
      overflow: 'hidden',
    },
    tableRow: {
      flexDirection: 'row',
      alignItems: 'stretch',
    },
    tableHeadRow: {
      // Raised ground: there is no dedicated header token, `selected` is the
      // palette's "row above the page" value in both themes.
      backgroundColor: colors.selected,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    tableBodyRow: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
    },
    tableCell: {
      paddingHorizontal: CELL_PAD_X,
      paddingVertical: CELL_PAD_Y,
      justifyContent: 'center',
    },
    tableCellDivider: {
      borderRightWidth: StyleSheet.hairlineWidth,
      borderRightColor: colors.line,
    },
    tableCellText: {
      fontSize: CELL_FONT,
      lineHeight: CELL_LINE,
      color: colors.text,
    },
    tableHeadText: {
      fontWeight: '700',
    },
    tableFigure: {
      fontFamily: mono,
      fontSize: 12.5,
    },
  });
