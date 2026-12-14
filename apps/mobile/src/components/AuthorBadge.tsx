/**
 * T817 / contract §44: the sender badge above a user bubble in a shared
 * session — 「label · 发送人」 for a guest, a neutral 「未知」 only when the
 * session really has guests.
 *
 * A `Text` (not a `Pressable`): the badge is **not a tap target**, so it never
 * steals a tap from the copy/star controls or the body selection. Long-press
 * shows the full name in the screen's toast; `accessibilityLabel` carries the
 * same 「由 X 发送」 line for screen readers. Colours come from the pairing hue
 * (fixed palette) for guests and from theme tokens for the neutral unknown row.
 */

import { StyleSheet, Text } from 'react-native';

import { t } from '../i18n';
import { authorBadgeOf, type MessageAuthor } from '../lib/messageAuthor';
import { showToast } from '../lib/toast';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface AuthorBadgeProps {
  id: string;
  role: string;
  author?: MessageAuthor;
  /** True when this session has at least one guest-authored user message. */
  sessionHasGuest: boolean;
}

export function AuthorBadge({ id, role, author, sessionHasGuest }: AuthorBadgeProps) {
  const { resolved } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const badge = authorBadgeOf({
    role,
    author,
    sessionHasGuest,
    fallbackGuest: t('mobile.chat.authorGuest'),
    fallbackUnknown: t('mobile.chat.authorUnknown'),
  });
  if (!badge) return null;
  const by = t('mobile.chat.authorBy', { label: badge.fullLabel });
  const tint =
    badge.hue === null
      ? null
      : {
          color: `hsl(${badge.hue}, 65%, ${resolved === 'dark' ? 76 : 30}%)`,
          backgroundColor: `hsl(${badge.hue}, 55%, ${resolved === 'dark' ? 20 : 93}%)`,
          borderColor: `hsl(${badge.hue}, 45%, ${resolved === 'dark' ? 36 : 76}%)`,
        };
  return (
    <Text
      style={[styles.badge, tint]}
      accessibilityLabel={by}
      onLongPress={() => showToast(by)}
      testID={`message-author-${id}`}
    >
      {t('mobile.chat.authorBadge', { label: badge.shortLabel })}
    </Text>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    badge: {
      alignSelf: 'flex-start',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.pill,
      backgroundColor: colors.surface,
      color: colors.muted,
      paddingHorizontal: spacing.sm,
      paddingVertical: 1,
      fontSize: 10,
      fontWeight: '600',
      overflow: 'hidden',
    },
  });
