import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import type { PermissionDecision, PermissionRequest } from '../api/types';
import { t } from '../i18n';
import { permissionToolLabel, waitsForHost } from '../store/permission';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

/** Contract §23 approval lifetimes. */
export type PermissionScope = 'once' | 'turn' | 'session';

export interface ResolveOptions {
  scope?: PermissionScope;
  tool?: string;
}

export interface PermissionBarProps {
  requests: PermissionRequest[];
  onResolve(
    requestId: string,
    decision: PermissionDecision,
    options?: ResolveOptions,
  ): Promise<boolean>;
  /**
   * Bumped by the store when the app returns to the foreground with a pending
   * request. V1 has no push channel, so this pulse is the "notice" the user gets.
   */
  flash?: number;
  /** T1143: this connection's role + transport; a guest cannot settle host-only. */
  actorRole?: string | null;
  transport?: string | null;
  /** T1304: `/api/info.effective.source` — "host" marks a host-level pairing. */
  effectiveSource?: string | null;
}

/**
 * Bottom sheet style confirmation for `permission.requested`.
 *
 * Mirrors the web modal's three tiers so one grant behaves the same on both
 * screens:
 *   允许           once    — primary, always the shortest-lived choice
 *   本轮都允许     turn    — this tool for the rest of the turn
 *   更多 ▾         本轮全部允许 (turn + `*`) / 本会话都允许 (session)
 *
 * Everything goes through `onResolve`, so an invalid scope cannot be sent from
 * this component (the store builds the body).
 */
export function PermissionBar({
  requests,
  onResolve,
  flash = 0,
  actorRole = null,
  transport = null,
  effectiveSource = null,
}: PermissionBarProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [busy, setBusy] = useState<PermissionDecision | null>(null);
  const [hot, setHot] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const request = requests[requests.length - 1];

  // Foreground resume with a pending request: 2s highlight, then settle back.
  useEffect(() => {
    if (!flash) return;
    setHot(true);
    const timer = setTimeout(() => setHot(false), 2000);
    return () => clearTimeout(timer);
  }, [flash]);

  // A different request (or none) starts with the plain three tiers again.
  useEffect(() => {
    setMenuOpen(false);
  }, [request?.id]);

  if (!request) return null;

  // T1143: a guest cannot settle a host-only ask (403) — show the waiting
  // state instead of buttons that can only fail.
  const waitingHost = waitsForHost(request.host_only, actorRole, transport, effectiveSource);

  const resolve = async (decision: PermissionDecision, scope: PermissionScope = 'once') => {
    setBusy(decision);
    try {
      await onResolve(
        request.id,
        decision,
        scope === 'once' ? undefined : { scope, tool: scope === 'turn' ? request.tool : undefined },
      );
    } finally {
      setBusy(null);
    }
  };

  /** `tool="*"`: every tool for the rest of the turn. */
  const allowTurnAll = async () => {
    setBusy('allow');
    try {
      await onResolve(request.id, 'allow', { scope: 'turn', tool: '*' });
    } finally {
      setBusy(null);
    }
  };

  /** This tool for the whole session. */
  const allowSession = async () => {
    setBusy('allow');
    try {
      await onResolve(request.id, 'allow', { scope: 'session', tool: request.tool });
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={[styles.wrap, hot ? styles.wrapHot : null]}>
      <View style={styles.headerRow}>
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{t('mobile.approval.badge')}</Text>
        </View>
        <Text style={styles.tool} numberOfLines={1}>
          {permissionToolLabel(request.tool)}
        </Text>
        {requests.length > 1 ? <Text style={styles.count}>+{requests.length - 1}</Text> : null}
      </View>
      <Text style={styles.title} numberOfLines={3}>
        {request.title || t('approval.titleFallback')}
      </Text>

      {waitingHost ? (
        <>
          <Text style={styles.hint}>{t('mobile.permission.hostOnly.waiting')}</Text>
          <Text style={styles.hint}>{t('mobile.permission.hostOnly.hint')}</Text>
        </>
      ) : (
        <>
      <View style={styles.actions}>
        <Pressable
          onPress={() => resolve('deny')}
          disabled={busy !== null}
          accessibilityRole="button"
          style={({ pressed }) => [styles.button, styles.deny, pressed ? styles.pressed : null]}
        >
          {busy === 'deny' ? (
            <ActivityIndicator color={colors.error} />
          ) : (
            <Text style={styles.denyText}>{t('approval.deny.label')}</Text>
          )}
        </Pressable>
        <Pressable
          onPress={() => resolve('allow')}
          disabled={busy !== null}
          accessibilityRole="button"
          style={({ pressed }) => [styles.button, styles.allow, pressed ? styles.pressed : null]}
        >
          {busy === 'allow' ? (
            <ActivityIndicator color={colors.onPrimary} />
          ) : (
            <Text style={styles.allowText}>{t('approval.scope.once.label')}</Text>
          )}
        </Pressable>
      </View>

      <View style={styles.actions}>
        <Pressable
          onPress={() => resolve('allow', 'turn')}
          disabled={busy !== null}
          accessibilityRole="button"
          style={({ pressed }) => [styles.button, styles.turn, pressed ? styles.pressed : null]}
        >
          <Text style={styles.turnText}>{t('approval.scope.turn.label')}</Text>
          <Text style={styles.sub} numberOfLines={1}>
            {t('mobile.approval.turnSub', { tool: permissionToolLabel(request.tool) })}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => setMenuOpen((open) => !open)}
          disabled={busy !== null}
          accessibilityRole="button"
          accessibilityState={{ expanded: menuOpen }}
          style={({ pressed }) => [styles.more, pressed ? styles.pressed : null]}
        >
          <Text style={styles.moreText}>
            {t('mobile.approval.more')} {menuOpen ? '▴' : '▾'}
          </Text>
        </Pressable>
      </View>

      {menuOpen ? (
        <View style={styles.menu}>
          <Pressable
            onPress={allowTurnAll}
            disabled={busy !== null}
            accessibilityRole="button"
            style={({ pressed }) => [styles.menuItem, pressed ? styles.pressed : null]}
          >
            <Text style={styles.menuName}>{t('approval.scope.turnAll.label')}</Text>
            <Text style={styles.menuSub}>{t('approval.scope.turnAll.sub')}</Text>
          </Pressable>
          <Pressable
            onPress={allowSession}
            disabled={busy !== null}
            accessibilityRole="button"
            style={({ pressed }) => [styles.menuItem, pressed ? styles.pressed : null]}
          >
            <Text style={styles.menuName}>{t('approval.scope.session.label')}</Text>
            <Text style={styles.menuSub}>
              {t('mobile.approval.sessionSub', { tool: permissionToolLabel(request.tool) })}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <Text style={styles.hint}>{t('mobile.approval.hint')}</Text>
        </>
      )}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  wrapHot: {
    borderColor: colors.warn,
    borderWidth: 2,
  },
  wrap: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    gap: spacing.xs,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.sm,
    backgroundColor: colors.selected,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.warn,
  },
  tool: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '600',
    color: colors.muted,
  },
  count: {
    marginLeft: 'auto',
    fontSize: 11,
    color: colors.faint,
  },
  title: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.text,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  button: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingVertical: 9,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  deny: {
    borderColor: colors.error,
  },
  denyText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.error,
  },
  allow: {
    borderColor: colors.primary,
    backgroundColor: colors.primary,
  },
  allowText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.onPrimary,
  },
  turn: {
    borderColor: colors.lineStrong,
    backgroundColor: colors.elevated,
    borderStyle: 'dashed',
    justifyContent: 'center',
  },
  turnText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.text,
  },
  sub: {
    marginTop: 1,
    fontSize: 10,
    color: colors.faint,
  },
  more: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  moreText: {
    fontSize: 12,
    color: colors.muted,
  },
  menu: {
    marginTop: spacing.xs,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    borderRadius: radius.md,
    backgroundColor: colors.bg,
    overflow: 'hidden',
  },
  menuItem: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  menuName: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.text,
  },
  menuSub: {
    marginTop: 1,
    fontSize: 10,
    color: colors.faint,
  },
  hint: {
    fontSize: 10,
    color: colors.faint,
  },
  pressed: {
    opacity: 0.75,
  },
  });
