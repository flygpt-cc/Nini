/**
 * The two-step delete flow shared by the phone list and the iPad sidebar.
 *
 *   row long press / `⋯`  →  action sheet ("删除会话")
 *        ↓ 永久删除
 *   `Alert.alert` with the destructive confirm (running sessions get the
 *   abort-and-clear warning) → `store.deleteSession(id)`
 *
 * Everything is native (`ActionSheetIOS` / `Alert`) so the gesture, the
 * dark/light theme and the system text size all come from the OS. The copy and
 * the wire rules live in `./delete.ts` (pure, node-tested); this file only
 * sequences it, and never throws: a failed delete is an alert, not a crash.
 */

import { useCallback } from 'react';
import { ActionSheetIOS, Alert, Platform } from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { deleteSessionCopy } from './delete';

export type RequestDeleteSession = (session: Session) => void;

export function useDeleteSession(): RequestDeleteSession {
  const { deleteSession } = useStore();

  return useCallback(
    (session: Session) => {
      const title = session.title || session.id;
      const running = session.status === 'running';

      const confirm = () => {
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
        // iOS action sheet. Android has no ActionSheetIOS, so the equivalent
        // two-button Alert is the menu (still one destructive affordance).
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title,
            options: [t('action.cancel'), t('session.delete')],
            cancelButtonIndex: 0,
            destructiveButtonIndex: 1,
          },
          (index) => {
            if (index === 1) confirm();
          },
        );
        return;
      }
      Alert.alert(title, undefined, [
        { text: t('action.cancel'), style: 'cancel' },
        { text: t('session.delete'), style: 'destructive', onPress: confirm },
      ]);
    },
    [deleteSession],
  );
}
