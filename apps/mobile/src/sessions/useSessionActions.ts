/**
 * One action sheet for both layouts (contract §32 / §35).
 *
 *   row long press / `⋯`  →  action sheet
 *        ├ 置顶 / 取消置顶   (only when `/api/info` advertises `sessions.pin`)
 *        ├ 重命名            (only when `sessions.rename`)
 *        └ 删除会话          (destructive, behind the existing confirm)
 *
 * Everything native (`ActionSheetIOS` / `Alert`) so the gesture, the theme and
 * the system text size come from the OS. The copy and the wire rules live in
 * `./delete.ts` / `./pin.ts` / `./rename.ts` (pure, node-tested); this file
 * only sequences them and never throws: a failed pin/rename is a toast after
 * the optimistic row rolled back, a failed delete is an alert.
 *
 * 重命名 needs a text field, so it opens `RenameSessionSheet` (the same native
 * sheet chrome as `PairingSheet`) instead of `Alert.prompt`, which only exists
 * on iOS. The screens render the sheet from the `renameTarget` this hook owns.
 */

import { useCallback, useState } from 'react';
import { ActionSheetIOS, Alert, Platform } from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { hasAgentCap, sessionAgent } from './agentCaps';
import { deleteSessionCopy } from './delete';
import { pinActionFor } from './pin';

export interface SessionActionsController {
  /** Open the sheet for `session` (phone long press and iPad `⋯` both use it). */
  requestActions(session: Session): void;
  /** Latest pin/unpin/rename failure copy; `Toast` renders it. */
  toast: string | null;
  dismissToast(): void;
  /** Contract §35: the row the rename sheet is open for (`null` = closed). */
  renameTarget: Session | null;
  renameSaving: boolean;
  renameError: string | null;
  closeRename(): void;
  submitRename(title: string): Promise<void>;
}

type AlertButton = {
  text: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: () => void;
};

export function useSessionActions(): SessionActionsController {
  const { deleteSession, setPinned, renameSession, canPin, canRename, agents } = useStore();
  const [toast, setToast] = useState<string | null>(null);
  const dismissToast = useCallback(() => setToast(null), []);
  const [renameTarget, setRenameTarget] = useState<Session | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const closeRename = useCallback(() => {
    setRenameTarget(null);
    setRenameSaving(false);
    setRenameError(null);
  }, []);

  const submitRename = useCallback(
    async (title: string) => {
      if (!renameTarget) return;
      setRenameSaving(true);
      setRenameError(null);
      const outcome = await renameSession(renameTarget.id, title);
      if (outcome.ok) {
        closeRename();
        return;
      }
      // The row already rolled back; keep the sheet open with the reason.
      setRenameSaving(false);
      setRenameError(outcome.error ?? t('session.renameFailed'));
    },
    [closeRename, renameSession, renameTarget],
  );

  const requestActions = useCallback(
    (session: Session) => {
      const title = session.title || session.id;
      // ADR-0006: the daemon bit is a union; hide the entry when *this row's*
      // agent does not declare it (unknown agent ⇒ unchanged).
      const agent = sessionAgent(session);
      const canPinRow = canPin && hasAgentCap(agents, agent, 'sessions.pin');
      const canRenameRow = canRename && hasAgentCap(agents, agent, 'sessions.rename');
      const pinAction = pinActionFor(session, canPinRow);
      // Contract §35: hidden entirely on a service without the capability.
      const renameAction = canRenameRow;

      const runPin = () => {
        void (async () => {
          const outcome = await setPinned(session.id, pinAction === 'pin');
          if (outcome.ok) return;
          setToast(
            outcome.error ?? t(pinAction === 'unpin' ? 'session.unpinFailed' : 'session.pinFailed'),
          );
        })();
      };

      const beginRename = () => {
        setRenameError(null);
        setRenameSaving(false);
        // The action sheet / alert is still dismissing; presenting a Modal in
        // the same tick trips iOS ("presentation is in progress"). One short
        // turn of the run loop is enough for the system dismissal.
        setTimeout(() => setRenameTarget(session), 250);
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
        // Order: 取消 · [置顶] · [重命名] · 删除 — delete is always last.
        const options = [t('action.cancel')];
        if (pinAction) options.push(pinAction === 'unpin' ? t('session.unpin') : t('session.pin'));
        let renameIndex = -1;
        if (renameAction) {
          options.push(t('session.rename'));
          renameIndex = options.length - 1;
        }
        options.push(t('session.delete'));
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title,
            options,
            cancelButtonIndex: 0,
            // 置顶 / 重命名 are never destructive; delete is always the last one.
            destructiveButtonIndex: options.length - 1,
          },
          (index) => {
            if (index <= 0) return;
            if (pinAction && index === 1) {
              runPin();
              return;
            }
            if (renameAction && index === renameIndex) {
              beginRename();
              return;
            }
            if (index === options.length - 1) confirmDelete();
          },
        );
        return;
      }

      // Android has no ActionSheetIOS: the equivalent Alert is the menu
      // (cancel / pin / rename / delete), still one destructive affordance.
      const buttons: AlertButton[] = [{ text: t('action.cancel'), style: 'cancel' }];
      if (pinAction) {
        buttons.push({
          text: pinAction === 'unpin' ? t('session.unpin') : t('session.pin'),
          onPress: runPin,
        });
      }
      if (renameAction) {
        buttons.push({ text: t('session.rename'), onPress: beginRename });
      }
      buttons.push({ text: t('session.delete'), style: 'destructive', onPress: confirmDelete });
      Alert.alert(title, undefined, buttons);
    },
    [agents, canPin, canRename, deleteSession, setPinned],
  );

  return {
    requestActions,
    toast,
    dismissToast,
    renameTarget,
    renameSaving,
    renameError,
    closeRename,
    submitRename,
  };
}
