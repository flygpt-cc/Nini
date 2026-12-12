/**
 * One action menu for both layouts (contract §32 / §35, T702).
 *
 *   row long press / `⋯`  →  menu
 *        ├ 置顶 / 取消置顶   (only when `/api/info` advertises `sessions.pin`)
 *        ├ 重命名            (only when `sessions.rename`)
 *        └ 删除会话          (destructive, behind the existing confirm)
 *
 * **The list of entries is `sessions/actions.ts` — not this file.** That is the
 * whole point of T702: Android's `Alert` renders three buttons and silently
 * drops the rest, so 删除 (the fourth, whenever both capability bits are set)
 * never appeared. The Android menu is now `SessionActionSheet` (a scrollable
 * `Modal`), which renders every row of that list; iOS keeps the native
 * `ActionSheetIOS`, which scrolls on its own and has no button cap — it is fed
 * from the same list so the two cannot drift. `canPin` / `canRename` /
 * `agents` no longer decide *whether there is room for 删除*; they only decide
 * whether their own entry exists.
 *
 * The copy and the wire rules live in `./delete.ts` / `./pin.ts` / `./rename.ts`
 * (pure, node-tested); this file only sequences them and never throws: a failed
 * pin/rename is a toast after the optimistic row rolled back, a failed delete is
 * an alert.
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
import { sessionActionsFor, type SessionAction, type SessionActionKind } from './actions';
import { deleteSessionCopy } from './delete';
import { pinActionFor } from './pin';

/** A native menu dismissing takes a beat; the next presentation waits for it. */
const MENU_CLOSE_MS = 250;

export interface SessionActionSheetState {
  session: Session;
  /** `sessionActionsFor()` for this row, computed when the menu opened. */
  actions: SessionAction[];
}

export interface SessionActionsController {
  /** Open the menu for `session` (phone long press and iPad `⋯` both use it). */
  requestActions(session: Session): void;
  /**
   * The in-app (Android) sheet's contents; `null` = closed. iOS never opens it:
   * `requestActions` presents the native action sheet there instead.
   */
  actionSheet: SessionActionSheetState | null;
  closeActions(): void;
  /** Run one row of `actionSheet` (the sheet's `onPick`). */
  runAction(kind: SessionActionKind): void;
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

export function useSessionActions(): SessionActionsController {
  const { deleteSession, setPinned, renameSession, canPin, canRename, agents } = useStore();
  const [toast, setToast] = useState<string | null>(null);
  const dismissToast = useCallback(() => setToast(null), []);
  const [actionSheet, setActionSheet] = useState<SessionActionSheetState | null>(null);
  const [renameTarget, setRenameTarget] = useState<Session | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const closeRename = useCallback(() => {
    setRenameTarget(null);
    setRenameSaving(false);
    setRenameError(null);
  }, []);

  const closeActions = useCallback(() => setActionSheet(null), []);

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

  const runPin = useCallback(
    (session: Session) => {
      // The entry exists, so the direction only depends on the row.
      const pinAction = pinActionFor(session, true);
      if (!pinAction) return;
      void (async () => {
        const outcome = await setPinned(session.id, pinAction === 'pin');
        if (outcome.ok) return;
        setToast(
          outcome.error ?? t(pinAction === 'unpin' ? 'session.unpinFailed' : 'session.pinFailed'),
        );
      })();
    },
    [setPinned],
  );

  const openRename = useCallback((session: Session) => {
    setRenameError(null);
    setRenameSaving(false);
    setRenameTarget(session);
  }, []);

  const confirmDelete = useCallback(
    (session: Session) => {
      const title = session.title || session.id;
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
    },
    [deleteSession],
  );

  const requestActions = useCallback(
    (session: Session) => {
      // ADR-0006: the daemon bit is a union; hide *this* entry when the row's
      // agent does not declare it (unknown agent ⇒ unchanged). 删除 is not in
      // this decision at all (see `sessions/actions.ts`, invariant 1).
      const actions = sessionActionsFor({ session, canPin, canRename, agents });

      if (Platform.OS === 'ios') {
        // Order: 取消 · [置顶] · [重命名] · 删除 — delete is always last.
        const options = [t('action.cancel'), ...actions.map((action) => action.label)];
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title: session.title || session.id,
            options,
            cancelButtonIndex: 0,
            // 置顶 / 重命名 are never destructive; delete is always the last one.
            destructiveButtonIndex: options.length - 1,
          },
          (index) => {
            if (index <= 0) return;
            const action = actions[index - 1];
            if (!action) return;
            if (action.kind === 'rename') {
              // The native sheet is still dismissing; presenting a Modal in the
              // same tick trips iOS ("presentation is in progress").
              setTimeout(() => openRename(session), MENU_CLOSE_MS);
              return;
            }
            if (action.kind === 'delete') {
              confirmDelete(session);
              return;
            }
            runPin(session);
          },
        );
        return;
      }

      // Android has no ActionSheetIOS, and its `Alert` caps at three buttons
      // (dropping the rest silently) — so the menu is our own scrollable sheet.
      setActionSheet({ session, actions });
    },
    [agents, canPin, canRename, confirmDelete, openRename, runPin],
  );

  const runAction = useCallback(
    (kind: SessionActionKind) => {
      const open = actionSheet;
      if (!open) return;
      const { session } = open;
      setActionSheet(null);
      // The sheet is a Modal: one turn of the run loop so it finishes
      // dismissing before the next native presentation (rename sheet / confirm).
      setTimeout(() => {
        if (kind === 'delete') {
          confirmDelete(session);
          return;
        }
        if (kind === 'rename') {
          openRename(session);
          return;
        }
        runPin(session);
      }, MENU_CLOSE_MS);
    },
    [actionSheet, confirmDelete, openRename, runPin],
  );

  return {
    requestActions,
    actionSheet,
    closeActions,
    runAction,
    toast,
    dismissToast,
    renameTarget,
    renameSaving,
    renameError,
    closeRename,
    submitRename,
  };
}
