/**
 * Local file link preview (T1378) — the phone's read-only modal for file links
 * in chat messages (`file:///abs`, `/abs`, `~/…`, relative paths, bare paths,
 * inline-code paths).
 *
 * Rendering by kind:
 *   - markdown → the existing `Markdown` renderer (inside a `null` link context
 *     so a link in the preview cannot recursively open another modal);
 *   - html → `WebView` with `javaScriptEnabled={false}` (no script execution),
 *     with a source toggle;
 *   - image (png/jpg/gif/webp/bmp/avif/ico, T1401) → `GET /api/files/link-preview?
 *     media=true` base64 bytes drawn in an `Image` as a data URL; a daemon that
 *     ignores the flag (or refuses the type) falls back to the unsupported copy;
 *   - code / scripts / config / plain text → selectable monospace text in a
 *     horizontal `ScrollView`;
 *   - known binary extensions → explicit unsupported copy, no request.
 *
 * Loading / error (413 too large, 404 missing, 403 forbidden, 422 not UTF-8,
 * other) / unsupported states all have dedicated copy (zh + en in i18n).
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { WebView } from 'react-native-webview';

import type { FileContent } from '../api/types';
import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import { copyWithToast } from '../lib/copy-actions';
import { LocalFilePreviewContext } from '../lib/localFilePreviewContext';
import {
  previewErrorKind,
  previewKindForPath,
  type PreviewErrorKind,
} from '../markdown/parse';
import { useStore } from '../store/StoreProvider';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';
import { Markdown } from './Markdown';

function errorCopy(kind: PreviewErrorKind | null, detail: string | null): string {
  switch (kind) {
    case 'tooLarge':
      return t('mobile.filePreview.tooLarge');
    case 'notFound':
      return t('mobile.filePreview.notFound');
    case 'forbidden':
      return t('mobile.filePreview.forbidden');
    case 'invalid':
      return t('mobile.filePreview.invalid');
    default:
      return t('mobile.filePreview.failed', { message: detail ?? '' });
  }
}

export function LocalFilePreviewModal({
  path,
  sessionId,
  api,
  onClose,
}: {
  path: string;
  sessionId: string | null;
  api: ReturnType<typeof useStore>['api'];
  onClose(): void;
}) {
  useLang();
  const styles = useThemedStyles(makeStyles);
  const kind = previewKindForPath(path);
  const [file, setFile] = useState<FileContent | null>(null);
  // T1401: image bytes (`encoding: 'base64'`) of a chat link, plus the
  // "daemon did not answer with an image" fallback flag.
  const [media, setMedia] = useState<FileContent | null>(null);
  const [notMedia, setNotMedia] = useState(false);
  const [loading, setLoading] = useState(kind !== 'unsupported');
  const [errorKind, setErrorKind] = useState<PreviewErrorKind | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [htmlSource, setHtmlSource] = useState(false);

  useEffect(() => {
    setFile(null);
    setMedia(null);
    setNotMedia(false);
    setErrorKind(null);
    setErrorDetail(null);
    setHtmlSource(false);
    if (kind === 'unsupported') {
      setLoading(false);
      return;
    }
    if (!api) {
      setLoading(false);
      setErrorKind('failed');
      setErrorDetail(t('mobile.filePreview.noConnection'));
      return;
    }
    let alive = true;
    setLoading(true);
    const request =
      kind === 'image'
        ? api.fileLinkMedia(path, { session: sessionId }).then((result) => {
            if (!alive) return;
            const isImage =
              result.encoding === 'base64' &&
              typeof result.mime === 'string' &&
              result.mime.startsWith('image/') &&
              result.content.length > 0;
            if (isImage) setMedia(result);
            else setNotMedia(true);
            setLoading(false);
          })
        : api.fileLinkPreview(path, { session: sessionId }).then((result) => {
            if (!alive) return;
            setFile(result);
            setLoading(false);
          });
    request.catch((cause: unknown) => {
      if (!alive) return;
      setErrorKind(previewErrorKind(cause));
      setErrorDetail(cause instanceof Error ? cause.message : String(cause));
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [path, kind, api, sessionId]);

  const text = file?.content ?? '';
  const unsupported = kind === 'unsupported' || notMedia;
  const ready = !loading && errorKind === null && !unsupported;
  const imageSrc = media ? `data:${media.mime};base64,${media.content}` : '';

  return (
    <Modal visible animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.card} testID="link-preview-modal">
          <View style={styles.header}>
            <Text style={styles.title} numberOfLines={2} testID="link-preview-path">
              {path}
            </Text>
            {ready && text ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('action.copy')}
                hitSlop={8}
                testID="link-preview-copy"
                onPress={() => {
                  void copyWithToast(text);
                }}
                style={({ pressed }) => (pressed ? styles.pressed : null)}
              >
                <Text style={styles.action}>{t('action.copy')}</Text>
              </Pressable>
            ) : null}
            {ready && kind === 'html' ? (
              <Pressable
                accessibilityRole="button"
                hitSlop={8}
                testID="link-preview-source-toggle"
                onPress={() => setHtmlSource((value) => !value)}
                style={({ pressed }) => (pressed ? styles.pressed : null)}
              >
                <Text style={styles.action}>
                  {htmlSource
                    ? t('mobile.filePreview.viewRendered')
                    : t('mobile.filePreview.viewSource')}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('action.close')}
              hitSlop={10}
              testID="link-preview-close"
              onPress={onClose}
              style={({ pressed }) => (pressed ? styles.pressed : null)}
            >
              <Text style={styles.action}>{t('action.close')}</Text>
            </Pressable>
          </View>

          {loading ? (
            <View style={styles.status} testID="link-preview-loading">
              <ActivityIndicator size="small" />
              <Text style={styles.muted}>{t('mobile.filePreview.loading')}</Text>
            </View>
          ) : errorKind ? (
            <Text style={styles.error} testID="link-preview-error">
              {errorCopy(errorKind, errorDetail)}
            </Text>
          ) : unsupported ? (
            <Text style={styles.muted} testID="link-preview-unsupported">
              {t('mobile.filePreview.unsupported')}
            </Text>
          ) : kind === 'markdown' ? (
            <ScrollView
              style={styles.body}
              contentContainerStyle={styles.markdownBody}
              testID="link-preview-markdown"
            >
              <LocalFilePreviewContext.Provider value={null}>
                <Markdown text={text} />
              </LocalFilePreviewContext.Provider>
            </ScrollView>
          ) : kind === 'html' ? (
            <View style={styles.htmlWrap} testID="link-preview-html">
              <Text style={styles.muted}>{t('mobile.filePreview.htmlNote')}</Text>
              {htmlSource ? (
                <ScrollView style={styles.body} contentContainerStyle={styles.codeBody}>
                  <ScrollView horizontal>
                    <Text style={styles.code} selectable testID="link-preview-html-source">
                      {text}
                    </Text>
                  </ScrollView>
                </ScrollView>
              ) : (
                <WebView
                  testID="link-preview-webview"
                  originWhitelist={['*']}
                  source={{ html: text }}
                  javaScriptEnabled={false}
                  domStorageEnabled={false}
                  setSupportMultipleWindows={false}
                  style={styles.webview}
                />
              )}
            </View>
          ) : kind === 'image' ? (
            <ScrollView
              style={styles.body}
              contentContainerStyle={styles.imageBody}
              testID="link-preview-image-wrap"
            >
              <Image
                testID="link-preview-image"
                accessibilityLabel={path}
                source={{ uri: imageSrc }}
                style={styles.image}
                resizeMode="contain"
              />
            </ScrollView>
          ) : (
            <ScrollView style={styles.body} contentContainerStyle={styles.codeBody}>
              <ScrollView horizontal>
                <Text style={styles.code} selectable testID="link-preview-code">
                  {text}
                </Text>
              </ScrollView>
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}

/**
 * Wraps a chat screen so every `Markdown` inside it can open the preview modal.
 * Owns the single open target (a new click replaces it — no stacked modals).
 */
export function LocalFilePreviewProvider({
  sessionId,
  children,
}: {
  sessionId: string | null;
  children: ReactNode;
}) {
  const { api } = useStore();
  const [target, setTarget] = useState<string | null>(null);
  const open = useCallback((path: string) => setTarget(path), []);
  const close = useCallback(() => setTarget(null), []);
  return (
    <LocalFilePreviewContext.Provider value={open}>
      {children}
      {target !== null ? (
        <LocalFilePreviewModal
          path={target}
          sessionId={sessionId}
          api={api}
          onClose={close}
        />
      ) : null}
    </LocalFilePreviewContext.Provider>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      justifyContent: 'flex-end',
      backgroundColor: 'rgba(0,0,0,0.5)',
    },
    card: {
      maxHeight: '88%',
      minHeight: 220,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      overflow: 'hidden',
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      padding: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    title: {
      flex: 1,
      fontFamily: mono,
      fontSize: 12,
      color: colors.text,
    },
    action: {
      fontSize: 13,
      color: colors.indigoText,
    },
    pressed: {
      opacity: 0.6,
    },
    status: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      padding: spacing.lg,
    },
    muted: {
      padding: spacing.lg,
      fontSize: 12,
      lineHeight: 18,
      color: colors.muted,
    },
    error: {
      padding: spacing.lg,
      fontSize: 12,
      lineHeight: 18,
      color: colors.error,
    },
    body: {
      flexGrow: 0,
    },
    markdownBody: {
      padding: spacing.md,
    },
    codeBody: {
      padding: spacing.md,
    },
    code: {
      fontFamily: mono,
      fontSize: 11,
      lineHeight: 17,
      color: colors.text,
    },
    htmlWrap: {
      flex: 1,
      minHeight: 260,
    },
    imageBody: {
      alignItems: 'center',
      padding: spacing.md,
    },
    image: {
      width: '100%',
      height: 320,
    },
    webview: {
      flex: 1,
      minHeight: 240,
      backgroundColor: '#ffffff',
    },
  });
