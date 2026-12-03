/**
 * Manual disconnect, as data (pure, unit-tested).
 *
 * Disconnecting is destructive-ish: the stored reconnect credential is dropped
 * and the user has to enter the address / pairing code again. It used to live
 * as a one-tap text button in the session list's thumb zone (and in the iPad
 * rail), which is exactly how a pocket tap ended a connection.
 *
 * This module keeps the decision out of the sheet component so the tests can
 * assert the two things that matter without a renderer or a simulator:
 *
 *   1. the confirmation copy (title / body / cancel / destructive button);
 *   2. that *cancel* has no `onPress`, i.e. it cannot call `disconnect`.
 *
 * The component supplies the native `Alert.alert` buttons from here; the only
 * side effect lives on the destructive button.
 */

import { t } from '../i18n';

export interface DisconnectCopy {
  title: string;
  message: string;
  cancel: string;
  confirm: string;
}

export function disconnectCopy(): DisconnectCopy {
  return {
    title: t('mobile.details.disconnectTitle'),
    message: t('mobile.details.disconnectBody'),
    cancel: t('action.cancel'),
    confirm: t('mobile.details.disconnectConfirm'),
  };
}

/** Only the subset of `AlertButton` this flow needs (RN's type is structural). */
export interface DisconnectAlertButton {
  text: string;
  style: 'cancel' | 'destructive';
  onPress?: () => void;
}

/**
 * `Alert.alert` buttons for the confirmation. Cancel carries **no** handler, so
 * tapping it closes the dialog without touching the connection. Confirm is the
 * destructive button and runs the supplied callback exactly once.
 */
export function disconnectAlertButtons(onConfirm: () => void): DisconnectAlertButton[] {
  const copy = disconnectCopy();
  return [
    { text: copy.cancel, style: 'cancel' },
    { text: copy.confirm, style: 'destructive', onPress: onConfirm },
  ];
}
