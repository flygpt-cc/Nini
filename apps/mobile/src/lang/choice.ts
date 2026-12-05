/**
 * The user's language choice, as data (pure, unit-tested).
 *
 * Three options, exactly like the theme preference:
 *
 *   system  follow the device (default; persisted as `system`)
 *   zh      Chinese
 *   en      English
 *
 * The choice is persisted under `nini.app.lang`. `createLangStore` is a tiny
 * external store (`getChoice` / `hydrate` / `setChoice` / `refresh` /
 * `subscribe`) parameterised by its storage + apply effects, so the node tests
 * can drive it with an in-memory fake instead of AsyncStorage — and React picks
 * it up through `useSyncExternalStore` in `useLang.ts`.
 *
 * Resolution priority (owned by `i18n.ts`, mirrored here): explicit
 * `NINI_LANG` / `NINI_UI_LANG` > user choice > system > zh.
 */

import type { Lang } from '../i18n';

/** AsyncStorage key. Only the *value shape* would ever force a version bump. */
export const LANG_STORAGE_KEY = 'nini.app.lang';

export type LangChoice = Lang | 'system';

export const LANG_CHOICES: readonly LangChoice[] = ['system', 'zh', 'en'];

/** First launch (or unreadable storage) follows the device. */
export const DEFAULT_LANG_CHOICE: LangChoice = 'system';

export function isLangChoice(value: unknown): value is LangChoice {
  return value === 'system' || value === 'zh' || value === 'en';
}

/** Storage is never trusted: junk / missing / wrong case → follow the system. */
export function parseLangChoice(raw: unknown): LangChoice {
  if (typeof raw !== 'string') return DEFAULT_LANG_CHOICE;
  const value = raw.trim().toLowerCase();
  return isLangChoice(value) ? value : DEFAULT_LANG_CHOICE;
}

/** What gets handed to `setLang`: `null` means "read the device again". */
export function appliedLang(choice: LangChoice): Lang | null {
  return choice === 'system' ? null : choice;
}

/** What gets written to AsyncStorage (`system` is a real stored value). */
export function storedLangChoice(choice: LangChoice): string {
  return choice;
}

export interface LangStoreDeps {
  /** Read the persisted value; may reject (privacy mode, corrupt store). */
  read(): Promise<string | null>;
  /** Persist the choice; may reject — the in-memory choice still applies. */
  write(value: string): Promise<void>;
  /** Apply the effective language (`null` = follow the system). */
  apply(lang: Lang | null): void;
}

export interface LangStore {
  /** The user's choice, including `system`. */
  getChoice(): LangChoice;
  /** Read storage once, apply it, notify. Never rejects. */
  hydrate(): Promise<LangChoice>;
  /** Pick an option: applies immediately, persists, notifies. */
  setChoice(next: LangChoice): LangChoice;
  /** Re-read the device language — only while the choice is `system`. */
  refresh(): LangChoice;
  subscribe(listener: () => void): () => void;
}

export function createLangStore(deps: LangStoreDeps): LangStore {
  let choice: LangChoice = DEFAULT_LANG_CHOICE;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const applyChoice = (next: LangChoice) => {
    deps.apply(appliedLang(next));
  };

  const persist = (next: LangChoice) => {
    // Fire-and-forget: a failing write must not block the UI switch.
    try {
      void deps.write(storedLangChoice(next)).catch(() => undefined);
    } catch {
      /* synchronous throw from the storage shim — ignore */
    }
  };

  return {
    getChoice: () => choice,

    async hydrate(): Promise<LangChoice> {
      // Declared without an initialiser: every path below assigns before use
      // (the catch is a real assignment, not a fallthrough).
      let raw: string | null;
      try {
        raw = await deps.read();
      } catch {
        // Read failure = no stored choice: silently follow the system.
        raw = null;
      }
      choice = parseLangChoice(raw);
      applyChoice(choice);
      notify();
      return choice;
    },

    setChoice(next: LangChoice): LangChoice {
      choice = isLangChoice(next) ? next : DEFAULT_LANG_CHOICE;
      applyChoice(choice);
      persist(choice);
      notify();
      return choice;
    },

    refresh(): LangChoice {
      // An explicit choice must survive the phone switching language; only
      // "follow system" re-reads the device.
      if (choice === 'system') {
        applyChoice(choice);
        notify();
      }
      return choice;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
