import { memo, useMemo } from 'react';
import type { StyleProp, TextStyle } from 'react-native';
import { Linking, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  parseInline,
  parseMarkdown,
  type Block,
  type CodeBlock,
  type InlineToken,
  type ListBlock,
  type QuoteBlock,
} from '../markdown/parse';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * Assistant text renderer for the subset in `src/markdown/parse.ts`.
 *
 * No parser dependency, no syntax highlighter: code keeps its monospace ground
 * and a left rail, everything else is archive-palette text. The renderer is
 * memoised on `text`, so a streaming delta only re-parses the part it belongs
 * to (same contract as the web console's `<Markdown>`).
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

function InlineTokens({ text }: { text: string }) {
  const styles = useThemedStyles(makeStyles);
  const tokens = useMemo(() => parseInline(text), [text]);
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
        return (
          <Text key={index} style={tokenStyle(token, styles)}>
            {token.text}
          </Text>
        );
      })}
    </>
  );
}

function CodeView({ block }: { block: CodeBlock }) {
  const styles = useThemedStyles(makeStyles);
  // Streaming: the closing fence has not arrived, so the model is still inside
  // the block. Show the raw fence + body as plain text; colour it once closed.
  if (!block.closed) {
    return (
      <Text style={styles.text} selectable>
        {`${block.fence}${block.lang}\n${block.text}`}
      </Text>
    );
  }
  return (
    <View style={styles.codeWrap}>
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
            <Text style={styles.itemText}>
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
      <Text style={styles.quoteText}>
        <InlineTokens text={block.text} />
      </Text>
    </View>
  );
}

function BlockView({ block }: { block: Block }) {
  const styles = useThemedStyles(makeStyles);
  switch (block.type) {
    case 'heading': {
      const style =
        block.level === 1 ? styles.h1 : block.level === 2 ? styles.h2 : styles.h3;
      return (
        <Text style={[style, styles.headingText]}>
          <InlineTokens text={block.text} />
        </Text>
      );
    }
    case 'code':
      return <CodeView block={block} />;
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

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const styles = useThemedStyles(makeStyles);
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <View style={styles.root}>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} />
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
  codeWrap: {
    backgroundColor: colors.codeBg,
    borderLeftWidth: 2,
    borderLeftColor: colors.lineStrong,
    borderRadius: radius.sm,
    overflow: 'hidden',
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
  });
