/**
 * One action sheet for both layouts (contract §32).
 *
 *   row long press / `⋯`  →  action sheet
 *        ├ 置顶 / 取消置顶   (only when `/api/info` advertises `sessions.pin`)
 *        └ 删除会话          (destructive, behind the existing confirm)
 *
 * Everything is native (`ActionSheetIOS` / `Alert`) so the gesture, the theme
 * and the system text size come from the OS. The copy and the wire rules live in
 * `./delete.ts` / `./pin.ts` (pure, node-tested); this file only sequences them
 * and never throws: a failed pin is a toast after the optimistic row rolled
 * back, a failed delete is an alert.
 */

import { useCallback, useState } from 'react';
import { ActionSheetIOS, Alert, Platform } from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { deleteSessionCopy } from './delete';
import { pinActionFor } from './pin';

export interface SessionActionsController {
  /** Open the sheet for `session` (phone long press and iPad `⋯` both use it). */
  requestActions(session: Session): void;
  /** Latest pin/unpin failure copy; `Toast` renders it. */
  toast: string | null;
  dismissToast(): void;
}

type AlertButton = {
  text: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: () => void;
};

export function useSessionActions(): SessionActionsController {
  const { deleteSession, setPinned, canPin } = useStore();
  const [toast, setToast] = useState<string | null>(null);
  const dismissToast = useCallback(() => setToast(null), []);

  const requestActions = useCallback(
    (session: Session) => {
      const title = session.title || session.id;
      const pinAction = pinActionFor(session, canPin);

      const runPin = () => {
        void (async () => {
          const outcome = await setPinned(session.id, pinAction === 'pin');
          if (outcome.ok) return;
          setToast(
            outcome.error ?? t(pinAction === 'unpin' ? 'session.unpinFailed' : 'session.pinFailed'),
          );
        })();
      };

      const confirmDelete = () => {
        const running = session.status === 'running';
        const copy = deleteSessionCopy(title, running);
        Alert.alert(copy.title, copy.message, [
          { text: copy.cancel, style: 'cancel' },
          {
            text: copy.confirm,
            style: 'destructive',
            onPress: () => {
              void (async () => {
                const outcome = await deleteSession(session.id);
                if (outcome.ok) return;
                Alert.alert(
                  t('session.deleteFailed.title'),
                  outcome.error ?? t('session.deleteFailed.body'),
                );
              })();
            },
          },
        ]);
      };

      if (Platform.OS === 'ios') {
        const options = [t('action.cancel')];
        if (pinAction) options.push(pinAction === 'unpin' ? t('session.unpin') : t('session.pin'));
        options.push(t('session.delete'));
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title,
            options,
            cancelButtonIndex: 0,
            // 置顶 is never destructive; delete is always the last option.
            destructiveButtonIndex: options.length - 1,
          },
          (index) => {
            if (index <= 0) return;
            if (pinAction && index === 1) {
              runPin();
              return;
            }
            if (index === (pinAction ? 2 : 1)) confirmDelete();
          },
        );
        return;
      }

      // Android has no ActionSheetIOS: the equivalent three-button Alert is the
      // menu (cancel / pin / delete), still one destructive affordance.
      const buttons: AlertButton[] = [{ text: t('action.cancel'), style: 'cancel' }];
      if (pinAction) {
        buttons.push({
          text: pinAction === 'unpin' ? t('session.unpin') : t('session.pin'),
          onPress: runPin,
        });
      }
      buttons.push({ text: t('session.delete'), style: 'destructive', onPress: confirmDelete });
      Alert.alert(title, undefined, buttons);
    },
    [canPin, deleteSession, setPinned],
  );

  return { requestActions, toast, dismissToast };
}
