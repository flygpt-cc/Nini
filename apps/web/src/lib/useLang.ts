import { useSyncExternalStore } from 'react';

import { getLang, subscribeLang } from './i18n';

/**
 * Re-render the tree when the language changes (`setLang`, or `?lang=` on a
 * reload). `t()` itself is a plain function so non-React modules (stores,
 * helpers) can call it; only the root needs to subscribe.
 */
export function useLang(): string {
  return useSyncExternalStore(subscribeLang, getLang, getLang);
}
