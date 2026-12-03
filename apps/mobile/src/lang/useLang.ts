import { useSyncExternalStore } from 'react';

import { getLang, subscribeLang, type Lang } from '../i18n';
import { getLangChoice, subscribeLangChoice, type LangChoice } from './runtime';

/**
 * Re-render the tree when the language changes.
 *
 * `t()` is a plain function so non-React modules (selectors, helpers) can call
 * it; only components that *render* copy subscribe. The app root does, and the
 * two virtualised lists pass the value as `extraData` so recycled cells repaint
 * instead of keeping the language they were created with.
 */
export function useLang(): Lang {
  return useSyncExternalStore(subscribeLang, getLang, getLang);
}

/** The user's raw choice (`system` / `zh` / `en`) for the settings rows. */
export function useLangChoice(): LangChoice {
  return useSyncExternalStore(subscribeLangChoice, getLangChoice, getLangChoice);
}
