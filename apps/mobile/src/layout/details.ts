/**
 * The `⋯` details sheet, as data (pure, unit-tested).
 *
 * The sheet is the only home for what used to crowd the phone header:
 *
 *   appearance   follow system / light / dark, current one ticked
 *   language     follow system / 中文 / English, current one ticked
 *   connection   transport, server name, address, live status (relay status)
 *   workspace    the service's project path, selectable so it can be copied
 *
 * Building the rows here (instead of inline in the component) means the tests
 * can assert the *content* of the panel — three appearance options, the right
 * one selected, the transport actually shown, the workspace path — without a
 * renderer or a simulator.
 */

import { t, type Lang } from '../i18n';
import type { LangChoice } from '../lang/choice';
import type { ResolvedTheme, ThemePref } from '../theme/palettes';

/** Structurally identical to `api/types`' `ConnectionPhase`, without the SDK import. */
export type ConnectionPhaseName =
  | 'idle'
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'offline'
  | 'error';

export type TransportName = 'direct' | 'relay' | 'mock' | null | undefined;

const DASH = '—';

/** i18n key for the status word; shared with the top bar so the two never drift. */
export function connectionLabelKey(phase: ConnectionPhaseName | string): string {
  switch (phase) {
    case 'connecting':
      return 'status.connection.connecting';
    case 'online':
      return 'status.connection.online';
    case 'reconnecting':
      return 'status.connection.reconnecting';
    case 'offline':
      return 'status.connection.offline';
    case 'error':
      return 'status.connection.error';
    default:
      return 'status.connection.idle';
  }
}

/** Transport badge / row value: `直连 · HTTP`, `中继 · WS RPC`, `demo · no service`. */
export function transportLabel(transport: TransportName): string {
  if (transport === 'relay') return t('status.transport.relay');
  if (transport === 'direct') return t('status.transport.direct');
  if (transport === 'mock') return t('mobile.transport.demo');
  return DASH;
}

/**
 * `provider/model` → `model`. The top bar chip and the session subtitle both
 * name the model the same way, and a 390pt row has no room for the provider.
 */
export function shortModelLabel(model: string | null | undefined): string {
  const value = typeof model === 'string' ? model.trim() : '';
  if (!value) return '';
  const parts = value.split('/');
  return parts[parts.length - 1] || value;
}

export interface AppearanceOption {
  pref: ThemePref;
  /** ◐ / ☀ / ☾ — same vocabulary as the old header button. */
  glyph: string;
  label: string;
  hint: string;
  selected: boolean;
}

export interface LanguageOption {
  choice: LangChoice;
  /** ◎ / 中 / A — readable at 16pt next to the appearance glyphs. */
  glyph: string;
  label: string;
  hint: string;
  selected: boolean;
}

export interface DetailRow {
  key: string;
  label: string;
  value: string;
  /** Machine-ish values (URL, path) render in the mono face. */
  mono?: boolean;
  /** Long-press selectable so "copy the project path" needs no new dependency. */
  selectable?: boolean;
}

export interface DetailsModel {
  appearance: AppearanceOption[];
  language: LanguageOption[];
  connection: DetailRow[];
  workspace: DetailRow;
}

export interface DetailsInput {
  pref: ThemePref;
  resolved: ResolvedTheme;
  /** The persisted UI-language choice; omitted = `system` (tests / first run). */
  lang?: LangChoice;
  /** What `system` currently resolves to, so the row can name it. */
  systemLang?: Lang | null;
  phase: ConnectionPhaseName;
  /** Live phase detail (`connecting to relay…`, `token expired`). */
  detail?: string;
  transport?: TransportName;
  serverName?: string | null;
  /** What the app dialled: `http://host:port` or `wss://relay · code XXXXX-XXXXX`. */
  address?: string;
  /** `server.hello.workspace`. */
  workspace?: string;
}

const APPEARANCE: readonly { pref: ThemePref; glyph: string; labelKey: string; hintKey: string }[] =
  [
    { pref: 'system', glyph: '◐', labelKey: 'mobile.theme.system', hintKey: 'mobile.theme.systemHint' },
    { pref: 'light', glyph: '☀', labelKey: 'mobile.theme.light', hintKey: 'mobile.theme.lightHint' },
    { pref: 'dark', glyph: '☾', labelKey: 'mobile.theme.dark', hintKey: 'mobile.theme.darkHint' },
  ];

const LANGUAGES: readonly {
  choice: LangChoice;
  glyph: string;
  labelKey: string;
  hintKey: string;
}[] = [
  { choice: 'system', glyph: '◎', labelKey: 'lang.system', hintKey: 'lang.systemHint' },
  { choice: 'zh', glyph: '中', labelKey: 'lang.zh', hintKey: 'lang.zhHint' },
  { choice: 'en', glyph: 'A', labelKey: 'lang.en', hintKey: 'lang.enHint' },
];

/**
 * The language group. "Follow system" names the language the device resolves
 * to right now (same idea as the appearance group naming the active scheme), so
 * the row is never ambiguous while the choice is `system`.
 */
export function languageOptions(
  choice: LangChoice = 'system',
  system: Lang | null = null,
): LanguageOption[] {
  return LANGUAGES.map((option) => ({
    choice: option.choice,
    glyph: option.glyph,
    label:
      option.choice === 'system'
        ? `${t('lang.system')} · ${t(system === 'en' ? 'lang.en' : 'lang.zh')}`
        : t(option.labelKey),
    hint: t(option.hintKey),
    selected: option.choice === choice,
  }));
}

function text(value: string | null | undefined): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : DASH;
}

export function detailsModel(input: DetailsInput): DetailsModel {
  const appearance = APPEARANCE.map((option) => ({
    pref: option.pref,
    glyph: option.glyph,
    // "Follow system" names the scheme it currently resolves to, so the row is
    // never ambiguous while the preference is system.
    label:
      option.pref === 'system'
        ? `${t(option.labelKey)} · ${t(
            input.resolved === 'light' ? 'mobile.theme.light' : 'mobile.theme.dark',
          )}`
        : t(option.labelKey),
    hint: t(option.hintKey),
    selected: option.pref === input.pref,
  }));

  const status = t(connectionLabelKey(input.phase));
  const statusValue = input.detail?.trim() ? `${status} · ${input.detail.trim()}` : status;

  const connection: DetailRow[] = [
    { key: 'transport', label: t('mobile.details.transport'), value: transportLabel(input.transport) },
    { key: 'server', label: t('mobile.details.server'), value: text(input.serverName) },
    {
      key: 'address',
      label: t('mobile.details.address'),
      value: text(input.address),
      mono: true,
      selectable: true,
    },
    {
      key: 'status',
      label:
        input.transport === 'relay'
          ? t('mobile.details.relayStatus')
          : t('mobile.details.status'),
      value: statusValue,
    },
  ];

  return {
    appearance,
    language: languageOptions(input.lang ?? 'system', input.systemLang ?? null),
    connection,
    workspace: {
      key: 'workspace',
      label: t('mobile.details.projectPath'),
      value: text(input.workspace),
      mono: true,
      selectable: true,
    },
  };
}
