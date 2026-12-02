/**
 * Local notification for `permission.requested` (contract §21, the one event
 * that genuinely needs the user).
 *
 * V1 has no APNs/push channel and deliberately does **not** keep the WebSocket
 * alive in the background just to catch a permission. The degradation is:
 *
 *   1. return to the foreground → the pending permission bar appears (and is
 *      highlighted, see `permissionFlash` in the store);
 *   2. *if* `expo-notifications` is installed, authorised and wired below, also
 *      show a local notification so the user notices from the app switcher.
 *
 * Nothing is imported from `expo-notifications` here: it is not a dependency of
 * V1, and a hard import would break the bundle. Install it and call this once at
 * startup to opt in:
 *
 * ```ts
 * import * as Notifications from 'expo-notifications';
 * setLocalPermissionNotifier(({ title, body }) => {
 *   void Notifications.scheduleNotificationAsync({
 *     content: { title, body },
 *     trigger: null,
 *   });
 * });
 * ```
 */

import { t } from '../i18n';

export interface LocalNotice {
  title: string;
  body: string;
}

export type LocalNotifier = (notice: LocalNotice) => void;

let notifier: LocalNotifier | null = null;

/** Wire a notifier (expo-notifications adapter) or pass `null` to disable. */
export function setLocalPermissionNotifier(next: LocalNotifier | null): void {
  notifier = next;
}

/**
 * Ask for a local notification about pending permissions.
 *
 * Safety: never throws — a denied permission or an unwired notifier must not
 * break the foreground handler. Returns `true` when something was actually shown.
 */
export function notifyPermissionPending(count: number): boolean {
  if (!notifier || count <= 0) return false;
  try {
    notifier({
      title: t('mobile.notify.permission.title'),
      body:
        count > 1 ? t('notify.permission.multi', { count }) : t('mobile.notify.permission.single'),
    });
    return true;
  } catch {
    return false;
  }
}
