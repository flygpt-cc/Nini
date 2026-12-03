/**
 * Language runtime: the persisted choice wired to AsyncStorage and `setLang()`.
 *
 * One module-level store for the whole app; React subscribes through
 * `useLang.ts`. Nothing here blocks a screen: the root (`LangGate` in
 * `App.tsx`) hydrates once before it paints, so the first frame already uses
 * the stored language instead of flashing the device default.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { setLang } from '../i18n';
import { createLangStore, LANG_STORAGE_KEY, type LangChoice, type LangStore } from './choice';

export { LANG_STORAGE_KEY };
export type { LangChoice };

const store: LangStore = createLangStore({
  read: () => AsyncStorage.getItem(LANG_STORAGE_KEY),
  write: (value) => AsyncStorage.setItem(LANG_STORAGE_KEY, value),
  // `null` = follow the device: `getLang()` reads Intl on demand, and calling
  // `setLang(null)` is also what makes a foreground refresh pick up a change.
  apply: (lang) => setLang(lang),
});

/** Read `nini.app.lang` once. Never rejects; failures fall back to system. */
export function hydrateLang(): Promise<LangChoice> {
  return store.hydrate();
}

export function getLangChoice(): LangChoice {
  return store.getChoice();
}

/** Select system / zh / en: applies, persists, notifies. */
export function setLangChoice(next: LangChoice): LangChoice {
  return store.setChoice(next);
}

/** `AppState` → active: re-read the device language when following the system. */
export function refreshLang(): LangChoice {
  return store.refresh();
}

export function subscribeLangChoice(listener: () => void): () => void {
  return store.subscribe(listener);
}
