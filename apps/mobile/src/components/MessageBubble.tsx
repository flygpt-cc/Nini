/**
 * One `message` block (design §2.2): a user turn, an assistant turn with prose,
 * a streaming turn, a system event — never a tool-only turn (those are folded
 * into a `run` row by `transcript/blocks.ts`).
 *
 * 旧实现逐个 part 画 `ToolCard`，于是一条「12 次工具」的消息自己就是 12 张卡。
 * 现在气泡里只管：正文（markdown / 用户原文）、折叠的 reasoning、附件、以及
 * **就地折叠**的工具段（同一消息内的 tool part 合成一行 `⚙ N 次工具调用`，展开
 * 才出卡；设计 §2.3 第 3 条：跨消息的折叠由 `run` 块负责，消息内不跨边界）。
 *
 * Copy (all three clients share the semantics): a message copies its **raw**
 * text — user literal, assistant markdown source — and a code block copies its
 * body (`Markdown.tsx#CodeView`).
 *
 * Role distinction (all three clients, see `layout/bubble.ts`): the **container**
 * tells the roles apart, not a corner. A user turn is a filled bubble
 * (`surface` + 1px `lineStrong`, `radius.lg` with a `radius.sm` top-right
 * corner — the mobile scale of the desktop's 12/4) pushed right and capped at
 * 78% (88% on a phone); Nini's answer has no background, no border and no
 * radius — it is laid directly on the page, left-aligned over 92% of the
 * column, under a small `Nini` label. Only the user bubble spends a padding
 * inset; Nini's prose, reasoning marker and inline tool rows all start on the
 * row gutter, so the answer reads as one column of text plus the boxes of
 * things it did.
 *
 * Why a corner button instead of a long-press menu: long-press inside this
 * bubble is already spoken for. The body is `selectable` (native selection needs
 * the long-press), and the steers drawn at the bottom of a user bubble are
 * `SteerChip`s with `delayLongPress=350`. A bubble-level long-press handler
 * would race both, and there is no clean region to exclude — so the entry is an
 * explicit tap target in the meta row, and long-press stays entirely native.
 */

import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Part } from '../api/types';
import { t } from '../i18n';
import { bubbleFrameWidth, bubbleMaxWidth } from '../layout/bubble';
import { copyWithToast } from '../lib/copy-actions';
import { messageCopyText } from '../lib/copy';
import { formatStamp } from '../store/selectors';
import type { MessageView } from '../store/reducer';
import type { SteerChip } from '../store/steers';
import { isCheckpointPauseCode, messageErrorOf } from '../transcript/entries';
import type { TurnNotice } from '../transcript/blocks';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { AuthorBadge } from './AuthorBadge';
import { PartRow } from './PartRow';
import { SteerChipRow } from './SteerChip';
import { ToolRunRow } from './ToolRunRow';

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
  /** `partId → 1-based reasoning step` (kept as data; the marker shows only 推理). */
  reasoningSteps?: Map<string, number>;
  /**
   * §38: is this turn in the favorites list? The ☆ / ★ sits in the same meta row
   * as 复制 — long-press is already spoken for by native selection and the steer
   * chips, so the entry is an explicit tap target (same reasoning as copy).
   */
  favorited?: boolean;
  /** Save / unsave this turn. Absent = no star (read-only sub-sessions). */
  onToggleFavorite?(): void;
  /**
   * T1337: share this message as a public read-only link. Absent = no share
   * entry (read-only child transcripts never get one).
   */
  onShare?(): void;
  /** T1337: a share create request for this row is in flight (refuses re-taps). */
  shareBusy?: boolean;
  /**
   * T817 / contract §44: this session has at least one guest-authored user
   * message. Only an explicit `unknown` user row uses it (to show 「未知」);
   * legacy rows without `author` render nothing either way.
   */
  sessionHasGuest?: boolean;
}

export function MessageBubble({
  message,
  notice,
  chips = [],
  steerNow = 0,
  onSteerLongPress,
  reasoningSteps,
  favorited = false,
  onToggleFavorite,
  onShare,
  shareBusy = false,
  sessionHasGuest = false,
}: MessageBubbleProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const [rowWidth, setRowWidth] = useState(0);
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
  const role = isUser ? 'user' : 'assistant';
  const frameWidth = bubbleFrameWidth(rowWidth, role);
  const maxWidth = `${Math.round(bubbleMaxWidth(role, rowWidth) * 100)}%`;
  const hasContent = message.parts.length > 0;
  // Tool parts of a prose message fold **inside** the bubble (§2.3 point 3):
  // one row per message, never crossing a message boundary.
  const tools: Part[] = isUser ? [] : message.parts.filter((part) => part.type === 'tool');
  const rest = message.parts.filter((part) => part.type !== 'tool');
  const hint = notice ? noticeCopy(notice) : null;
  /**
   * 「答到一半失败」的错误码（正文已经在，失败另起一行；见 design §2.3）。
   * §34 checkpoint pause (`checkpoint_exhausted` / `max_iterations`) is not a
   * failure: skip the red row (the prose notice + CheckpointBar say it all).
   */
  const rawFailedCode = messageErrorOf(message);
  const failedCode = rawFailedCode && !isCheckpointPauseCode(rawFailedCode) ? rawFailedCode : null;
  // Copy entry, chosen over a long-press menu on purpose (see the header
  // comment): `null` means the turn has no prose at all, so no button renders.
  const copyable = messageCopyText(message.parts);

  return (
    <View
      style={[styles.row, isUser ? styles.rowUser : styles.rowAssistant]}
      onLayout={(event) => {
        const width = Math.round(event.nativeEvent.layout.width);
        if (width !== rowWidth) setRowWidth(width);
      }}
    >
      <View style={[styles.bubble, isUser ? styles.userBubble : null, { maxWidth }]}>
        {isUser ? (
          <AuthorBadge
            id={message.id}
            role={message.role}
            author={message.author}
            sessionHasGuest={sessionHasGuest}
          />
        ) : null}
        <View style={styles.metaRow}>
          {isUser ? null : <Text style={styles.role}>{t('mobile.chat.assistant')}</Text>}
          <Text style={styles.time}>{formatStamp(message.created_at)}</Text>
          {copyable ? <View style={styles.metaSpacer} /> : null}
          {copyable && onToggleFavorite ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(
                favorited ? 'mobile.favorites.unstar' : 'mobile.favorites.star',
              )}
              hitSlop={10}
              testID={`message-favorite-${message.id}`}
              onPress={onToggleFavorite}
              style={({ pressed }) => (pressed ? styles.copyPressed : null)}
            >
              <Text style={[styles.star, favorited ? styles.starOn : null]}>
                {favorited ? '★' : '☆'}
              </Text>
            </Pressable>
          ) : null}
          {copyable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('copy.message')}
              hitSlop={10}
              testID={`message-copy-${message.id}`}
              onPress={() => {
                void copyWithToast(copyable);
              }}
              style={({ pressed }) => (pressed ? styles.copyPressed : null)}
            >
              <Text style={styles.copy}>{t('action.copy')}</Text>
            </Pressable>
          ) : null}
          {copyable && onShare ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('mobile.share.action')}
              accessibilityState={{ disabled: shareBusy === true }}
              disabled={shareBusy === true}
              hitSlop={10}
              testID={`message-share-${message.id}`}
              onPress={onShare}
              style={({ pressed }) => [
                styles.shareButton,
                pressed || shareBusy ? styles.copyPressed : null,
              ]}
            >
              <Text style={styles.copy}>{t('mobile.share.action')}</Text>
            </Pressable>
          ) : null}
        </View>
        {rest.map((part) => (
          <PartRow
            key={part.id}
            part={part}
            literal={isUser}
            frameWidth={frameWidth}
            time={message.created_at}
            streaming={message.status === 'streaming'}
            step={reasoningSteps?.get(part.id)}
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
        {/* 「答到一半失败」：正文留着，失败补一行 —— 不用 error 行顶掉正文。 */}
        {failedCode ? (
          <View style={styles.failedRow} testID={`message-failed-${message.id}`}>
            <Text style={[styles.failedIcon, { color: colors.error }]}>✕</Text>
            <Text style={[styles.failedText, { color: colors.error }]} numberOfLines={2}>
              {t('mobile.error.afterBody', { code: failedCode })}
            </Text>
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
    // Shared rhythm only. The **container is the role distinction** (see
    // `layout/bubble.ts`): the user's turn is a filled bubble you wrote into,
    // Nini's answer is plain text on the page — its tool cards and reasoning
    // marker are the only boxes inside it.
    bubble: {
      gap: spacing.sm,
    },
    userBubble: {
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderRadius: radius.lg,
      borderTopRightRadius: radius.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    metaSpacer: {
      flex: 1,
    },
    // The copy entry lives in the meta row (the bubble's top-right corner), not
    // on the body: a Pressable over the text would swallow the long-press that
    // native selection needs, and the bottom of a user bubble is where the steer
    // chips own the 350 ms long-press.
    copy: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.faint,
    },
    // T1337: 「分享链接」 keeps the same meta-row slot as copy, with a ≥44pt
    // touch target so it is tappable without touching the copy button next to it.
    shareButton: {
      minWidth: 44,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
    star: {
      fontSize: 13,
      lineHeight: 15,
      color: colors.faint,
    },
    starOn: {
      color: colors.warn,
    },
    copyPressed: {
      opacity: 0.6,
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
    // 「答到一半失败」的一行（design §2.3）：正文已经在了，这行只补结局。
    failedRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    failedIcon: {
      fontSize: 11,
      fontWeight: '700',
    },
    failedText: {
      flexShrink: 1,
      fontSize: 11,
      fontFamily: mono,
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
