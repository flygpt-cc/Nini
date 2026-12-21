/**
 * 分享预览 — the page the phone opens right after `POST /api/share`.
 *
 * Before this screen the share flow ended in a native `Alert.alert` with the raw
 * URL: the user could not see what a recipient would get, and there was no way
 * to hand the link to WeChat except copying it. Now the flow is
 *
 *   bubble 「分享链接」 → POST /api/share → this page
 *     top-right 「分享」 → `Share.share(...)` (system sheet, content built per
 *       platform: iOS gets `url` as NSURL → WeChat builds the link card from
 *       the page's Open Graph tags; Android gets `title` + `message`)
 *     bottom    「复制链接」 / 「撤销分享」
 *
 * The body mirrors the public page (`share_api.render_html`): the daemon's
 * title, the message's text parts rendered as Markdown, the role + timestamp
 * meta line and the 「由 Nini 分享」 footer. The daemon already clipped the body
 * at 512 KiB; the preview clips with the same budget (`share/preview.ts`) so
 * the notice it draws is the one the page carries.
 *
 * The message is read from the store by id: the share screen replaces the chat
 * screen in the shell (same stack as files / media / terminal), so the shell
 * keeps the transcript in memory and this page finds the row. A row that is
 * gone (cold start, pruned history) still shows the link — the page exists on
 * TOS regardless — with the preview body replaced by a hint.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Markdown } from '../components/Markdown';
import { Toast } from '../components/Toast';
import { t } from '../i18n';
import { copyWithToast } from '../lib/copy-actions';
import { setToastSink } from '../lib/toast';
import { shareErrorMessage, shareRevokeRequest, type ShareLink } from '../share/link';
import {
  shareContentForPlatform,
  shareOptionsForPlatform,
  sharePayload,
  sharePreviewBody,
  sharePreviewRole,
  sharePreviewTitle,
} from '../share/preview';
import { useStore } from '../store/StoreProvider';
import { formatStamp, messagesFor } from '../store/selectors';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface SharePreviewScreenProps {
  /** The 200 envelope of `POST /api/share` (id / url / title). */
  link: ShareLink;
  sessionId: string;
  messageId: string;
  onBack(): void;
}

/** ≥44pt touch target (same floor as the bubble's share / copy entries). */
const TOUCH_TARGET = 44;

export function SharePreviewScreen({
  link,
  sessionId,
  messageId,
  onBack,
}: SharePreviewScreenProps) {
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { state, api } = useStore();
  const [notice, setNotice] = useState<string | null>(null);
  const [revoked, setRevoked] = useState(false);
  const [sending, setSending] = useState(false);
  const [revoking, setRevoking] = useState(false);

  // Copy / toast feedback owns the same module-level sink ChatScreen uses; the
  // old screen's cleanup runs before this effect (React unmounts, then mounts).
  useEffect(() => {
    setToastSink(setNotice);
    return () => setToastSink(null);
  }, []);

  const message = useMemo(
    () => messagesFor(state, sessionId).find((row) => row.id === messageId) ?? null,
    [state, sessionId, messageId],
  );
  const body = useMemo(() => sharePreviewBody(message), [message]);
  const heading = sharePreviewTitle(link, t('mobile.share.title'));
  const role = sharePreviewRole(message);
  const stamp = typeof message?.created_at === 'string' ? formatStamp(message.created_at) : '';
  // Tables lay out against the card's readable width (never the screen's).
  const frameWidth = Math.min(width, 760) - spacing.lg * 2 - spacing.md * 2;

  /** Top-right 「分享」 → the OS share sheet (WeChat, copy, AirDrop, …). */
  const sendShare = useCallback(() => {
    if (revoked || sending) return;
    setSending(true);
    void (async () => {
      try {
        // iOS needs the URL as a URL activity item (WeChat builds the card from
        // the page's Open Graph tags); Android needs title + message text.
        const content = shareContentForPlatform(
          sharePayload(link, t('mobile.share.title')),
          Platform.OS,
        );
        await Share.share(content, shareOptionsForPlatform(content, Platform.OS));
      } catch {
        setNotice(t('mobile.share.error.failedGeneric'));
      } finally {
        setSending(false);
      }
    })();
  }, [link, revoked, sending]);

  /** 撤销分享 — DELETE /api/share/{id}; the page stays, the link is dead. */
  const revoke = useCallback(() => {
    if (revoked || revoking) return;
    if (!api) {
      Alert.alert(t('mobile.share.revokeFailedTitle'), t('mobile.share.error.offline'));
      return;
    }
    setRevoking(true);
    void (async () => {
      try {
        const request = shareRevokeRequest(link.id);
        await api.transport.request<unknown>(request.method, request.path, request.body);
        setRevoked(true);
        setNotice(t('mobile.share.revoked'));
      } catch (error) {
        Alert.alert(t('mobile.share.revokeFailedTitle'), shareErrorMessage(error));
      } finally {
        setRevoking(false);
      }
    })();
  }, [api, link.id, revoked, revoking]);

  return (
    <View style={styles.root} testID="share-preview-screen">
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.chat.back')}
          hitSlop={12}
          onPress={onBack}
          style={({ pressed }) => [styles.back, pressed ? styles.pressed : null]}
          testID="share-preview-back"
        >
          <Text style={styles.backText}>{t('mobile.chat.back')}</Text>
        </Pressable>
        <Text style={styles.title} numberOfLines={1}>
          {t('mobile.share.previewTitle')}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.share.send')}
          accessibilityState={{ disabled: revoked || sending }}
          disabled={revoked || sending}
          hitSlop={12}
          onPress={sendShare}
          style={({ pressed }) => [
            styles.send,
            revoked || sending ? styles.sendDisabled : null,
            pressed ? styles.pressed : null,
          ]}
          testID="share-preview-send"
        >
          <Text style={styles.sendText}>{t('mobile.share.send')}</Text>
        </Pressable>
      </View>

      {/* What the recipient sees when they open the link. */}
      <ScrollView
        style={styles.body}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xl }]}
      >
        <Text style={styles.heading} testID="share-preview-heading">
          {heading}
        </Text>
        {body.truncated ? (
          <Text style={styles.truncated}>{t('mobile.share.previewTruncated')}</Text>
        ) : null}
        {message ? (
          <View style={styles.card} testID="share-preview-card">
            <View style={styles.meta}>
              <Text style={styles.role}>{role}</Text>
              {stamp ? <Text style={styles.stamp}>{stamp}</Text> : null}
            </View>
            {body.text ? (
              <Markdown text={body.text} frameWidth={frameWidth} />
            ) : (
              <Text style={styles.empty}>{t('mobile.share.previewNoText')}</Text>
            )}
          </View>
        ) : (
          <Text style={styles.empty}>{t('mobile.share.previewUnavailable')}</Text>
        )}
        <Text style={styles.footer}>{t('mobile.share.previewFooter')}</Text>

        <View style={styles.linkBox}>
          <Text selectable style={styles.link} testID="share-preview-url">
            {link.url}
          </Text>
        </View>

        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('mobile.share.copy')}
            onPress={() => {
              void copyWithToast(link.url);
            }}
            style={({ pressed }) => [styles.action, pressed ? styles.pressed : null]}
            testID="share-preview-copy"
          >
            <Text style={styles.actionText}>{t('mobile.share.copy')}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={revoked ? t('mobile.share.revoked') : t('mobile.share.revoke')}
            accessibilityState={{ disabled: revoked || revoking }}
            disabled={revoked || revoking}
            onPress={revoke}
            style={({ pressed }) => [
              styles.action,
              revoked || revoking ? styles.actionDisabled : null,
              pressed ? styles.pressed : null,
            ]}
            testID="share-preview-revoke"
          >
            <Text style={[styles.actionText, styles.danger]}>
              {revoked ? t('mobile.share.revoked') : t('mobile.share.revoke')}
            </Text>
          </Pressable>
        </View>
      </ScrollView>

      <Toast message={notice} onHide={() => setNotice(null)} />
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: colors.bg,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
      backgroundColor: colors.elevated,
    },
    back: {
      minHeight: TOUCH_TARGET,
      minWidth: TOUCH_TARGET,
      justifyContent: 'center',
    },
    backText: {
      fontSize: 14,
      color: colors.indigoText,
    },
    title: {
      flex: 1,
      minWidth: 0,
      fontSize: 16,
      fontWeight: '600',
      color: colors.text,
    },
    send: {
      minHeight: TOUCH_TARGET,
      minWidth: TOUCH_TARGET,
      paddingHorizontal: spacing.sm,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.pill,
      backgroundColor: colors.primary,
    },
    sendDisabled: {
      opacity: 0.4,
    },
    sendText: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.onPrimary,
    },
    body: {
      flex: 1,
    },
    content: {
      padding: spacing.lg,
      gap: spacing.md,
    },
    heading: {
      fontSize: 20,
      lineHeight: 27,
      fontWeight: '700',
      color: colors.text,
    },
    truncated: {
      fontSize: 12,
      lineHeight: 18,
      color: colors.warn,
    },
    card: {
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    meta: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: spacing.sm,
    },
    role: {
      fontSize: 11,
      fontWeight: '600',
      letterSpacing: 0.4,
      color: colors.muted,
    },
    stamp: {
      fontSize: 11,
      color: colors.faint,
    },
    empty: {
      fontSize: 13,
      lineHeight: 20,
      color: colors.faint,
    },
    footer: {
      fontSize: 12,
      color: colors.faint,
    },
    linkBox: {
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: colors.codeBg,
    },
    link: {
      fontSize: 12,
      lineHeight: 18,
      color: colors.muted,
    },
    actions: {
      flexDirection: 'row',
      gap: spacing.md,
    },
    action: {
      minHeight: TOUCH_TARGET,
      paddingHorizontal: spacing.lg,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    actionDisabled: {
      opacity: 0.4,
    },
    actionText: {
      fontSize: 14,
      color: colors.text,
    },
    danger: {
      color: colors.error,
    },
    pressed: {
      opacity: 0.6,
    },
  });
