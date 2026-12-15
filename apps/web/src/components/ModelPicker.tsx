/**
 * Model picker in the top bar.
 *
 * The top bar used to show the model as plain text. It is now a button that
 * opens a grouped catalogue (`GET /api/providers`), marks the live selection,
 * and switches it:
 *
 *   - with a conversation open and the daemon advertising `sessions.model`,
 *     the pick is `PATCH /api/sessions/{id} {model}` (contract §35.5) — the
 *     model of the **open** conversation's future turns;
 *   - in the new-session state (or on an older daemon) it stays
 *     `PUT /api/providers/default`, which only aims **new** sessions at the
 *     model. An older daemon is told so explicitly, never shown a fake success.
 *
 * Keyboard: `/` (outside a text field) or `Ctrl/Cmd+P` opens the panel, `Esc`
 * closes it, typing filters, `Enter` picks the first match. The catalogue never
 * carries credentials; `has_key` is all we learn about a provider's secret.
 *
 * T818: this component is the **only** model selection control (and the only way
 * into `ProviderDialog`). It is mounted for the built-in engine and, since T1113,
 * for the echo demo too — otherwise the demo has no reachable provider setup.
 * An external agent gets a read-only line; echo picks aim `PUT
 * /api/providers/default` (there is no session model to PATCH).
 */

import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import { formatTokens } from '../lib/format';
import { isEchoEngine, sessionEngine } from '../lib/engine';
import { t } from '../lib/i18n';
import { hasSessionModelCapability, modelSwitchTarget } from '../lib/sessionModel';
import type { ProviderInfo, ProviderModelInfo } from '../lib/types';
import { useStore } from '../store/useStore';
import { ProviderDialog } from './ProviderDialog';

function isTextTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
}

function isTypingShortcut(event: KeyboardEvent): boolean {
  return event.key === '/' && !isTextTarget(event.target);
}

function matches(provider: ProviderInfo, model: ProviderModelInfo, query: string): boolean {
  if (!query) return true;
  const haystack = `${provider.id} ${provider.name} ${model.id} ${model.name}`.toLowerCase();
  return haystack.includes(query.toLowerCase());
}

export function ModelPicker() {
  const server = useStore((state) => state.server);
  const providers = useStore((state) => state.providers);
  const providersDefault = useStore((state) => state.providersDefault);
  const providersError = useStore((state) => state.providersError);
  const loadProviders = useStore((state) => state.loadProviders);
  const setDefaultModel = useStore((state) => state.setDefaultModel);
  const setSessionModel = useStore((state) => state.setSessionModel);
  const notify = useStore((state) => state.notify);
  const activeSessionId = useStore((state) => state.activeSessionId);
  // The row's own `model` (a `provider/model` ref) is what each turn routes on.
  const sessionRow = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const sessionModel = sessionRow?.model ?? null;
  // T1113 — an echo conversation has no model to switch: a pick there aims the
  // default for new sessions (`PUT /api/providers/default`), never `PATCH …`.
  const echoSession = isEchoEngine(sessionEngine(sessionRow));

  const [open, setOpen] = useState(false);
  const [providerOpen, setProviderOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Contract §35.5: with an open conversation on a capable daemon, a pick is a
  // session write; otherwise it is the default for new sessions (old behaviour).
  // T1113: an echo conversation is always the default-target case.
  const sessionSwitch = hasSessionModelCapability(server?.capabilities) && !echoSession;
  const target = echoSession
    ? 'default'
    : modelSwitchTarget(server?.capabilities, activeSessionId);
  const defaultModel = server?.model ?? null;
  // Show what the *open conversation* uses when the daemon can switch it; the
  // legacy daemon keeps showing `info.model` (the default) exactly as before.
  const sessionRef: string | null = target === 'session' ? sessionModel : null;
  const model = sessionRef ?? defaultModel;
  const source = server?.model_source ?? (model ? 'file' : 'echo');
  const isEcho = source === 'echo';
  // `provider_from_env` reports an env-resolved model with `provider_id=null`;
  // a real file selection always carries the provider id. Treat that as env.
  const isEnv = source === 'env' || (source === 'file' && Boolean(model) && !server?.provider_id);
  const shortName = model ? (model.split('/').pop() ?? model) : t('model.choose');

  const currentRef = useMemo(() => {
    if (target === 'session') {
      return sessionModel && sessionModel.includes('/') ? sessionModel : null;
    }
    if (source !== 'file' || !server?.provider_id || !model) return null;
    return `${server.provider_id}/${model}`;
  }, [target, sessionModel, source, server?.provider_id, model]);

  const openPanel = useCallback(() => {
    setQuery('');
    setOpen(true);
    void loadProviders();
  }, [loadProviders]);

  const closePanel = useCallback(() => setOpen(false), []);

  const openProviderSettings = useCallback(() => {
    setOpen(false);
    setProviderOpen(true);
  }, []);

  // Global shortcuts: `/` while reading, `Ctrl/Cmd+P` anywhere (the browser's
  // print dialog is never what a console user wants).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const ctrlP = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p';
      if (ctrlP) {
        event.preventDefault();
        setOpen((value) => {
          if (value) return false;
          setQuery('');
          void loadProviders();
          return true;
        });
        return;
      }
      if (isTypingShortcut(event)) {
        event.preventDefault();
        setQuery('');
        setOpen(true);
        void loadProviders();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [loadProviders]);

  // The composer's `/model` command opens this panel the same way the button does.
  useEffect(() => {
    const onOpen = () => openPanel();
    window.addEventListener('nini:open-model', onOpen);
    return () => window.removeEventListener('nini:open-model', onOpen);
  }, [openPanel]);

  // Escape + outside click while the panel is open; focus the search box.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
    };
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
      window.cancelAnimationFrame(frame);
    };
  }, [open]);

  const groups = useMemo(() => {
    if (!providers) return [];
    return providers
      .map((provider) => ({
        provider,
        models: provider.models.filter((model) => matches(provider, model, query.trim())),
      }))
      .filter((group) => group.models.length > 0);
  }, [providers, query]);

  const flat = useMemo(() => groups.flatMap((group) => group.models), [groups]);
  const hasAnyModel = (providers ?? []).some((provider) => provider.models.length > 0);

  const pick = async (ref: string) => {
    if (saving) return;
    setSaving(ref);
    // §35.5: the open conversation is a session write; the new-session state (or
    // an older daemon) keeps `PUT /api/providers/default`.
    const ok =
      target === 'session' && activeSessionId
        ? (await setSessionModel(activeSessionId, ref)).ok
        : await setDefaultModel(ref);
    setSaving(null);
    if (!ok) return;
    setOpen(false);
    // An older daemon can only write the default: say so instead of leaving the
    // user believing the open conversation just changed.
    if (target !== 'session' && activeSessionId) {
      notify(t('model.defaultOnlyDone', { model: ref }), 'info');
    }
  };

  const onSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    const first = flat[0];
    const provider = groups.find((group) => group.models.includes(first))?.provider;
    if (first && provider) {
      event.preventDefault();
      void pick(`${provider.id}/${first.id}`);
    }
  };

  const pickable = providers !== null;

  return (
    <div className="model-picker" ref={rootRef}>
      <button
        type="button"
        className={clsx('model-trigger', isEcho && 'is-demo')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('model.currentAria', { model: model ?? t('model.none') })}
        title={
          model
            ? `${currentRef ?? model}${isEcho ? ` · ${t('status.modelEcho')}` : isEnv ? ` · ${t('model.envSuffix')}` : ''}`
            : t('model.choose')
        }
        onClick={() => (open ? closePanel() : openPanel())}
      >
        <span className="model-trigger-glyph" aria-hidden="true">
          ◆
        </span>
        <span className="model-trigger-name">{shortName}</span>
        {isEcho && <span className="model-tag">{t('model.demoTag')}</span>}
        <span className="model-trigger-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        <div className="model-pop" role="dialog" aria-label={t('model.choose')}>
          <div className="model-pop-head">
            <input
              ref={inputRef}
              className="model-search"
              type="search"
              placeholder={t('model.search')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKey}
              aria-label={t('model.searchAria')}
            />
            <span className="model-pop-hint">{t('model.keys')}</span>
          </div>

          {isEcho && (
            <div className="model-note" role="status">
              {t('model.echoTitle')}
              <div className="model-note-hint">
                {t('model.echo.body')}
                {t('model.importProvider.before')}
                <code>nini provider import opencode</code>
                {t('model.importProvider.after')}
              </div>
            </div>
          )}

          {activeSessionId && !sessionSwitch && (
            <div className="model-note" role="status" data-testid="model-session-only">
              {t('model.sessionOnlyNote')}
            </div>
          )}

          {isEnv && (
            <div className="model-note" role="status">
              {t('model.envNote.before')}
              <code>NINI_BASE_URL / NINI_API_KEY / NINI_MODEL</code>
              {t('model.envNote.after')}
            </div>
          )}

          <div className="model-pop-body">
            {!pickable && <p className="model-empty">{t('model.loading')}</p>}

            {pickable && providersError && (
              <p className="model-empty">
                {t('model.noCatalogue', { error: providersError })}
                <br />
                {t('model.upgrade.before')}
                <code>nini provider import opencode</code>
                {t('model.upgrade.after')}
              </p>
            )}

            {pickable && !providersError && !hasAnyModel && (
              <p className="model-empty">
                {t('empty.models.title')}
                <br />
                {t('model.importHint.before')}
                <code>nini provider import opencode</code>
                {t('model.importHint.middle')}
                <code>~/.nini/providers.json</code>
                {t('model.importHint.after')}
              </p>
            )}

            {pickable && hasAnyModel && groups.length === 0 && (
              <p className="model-empty">{t('empty.models.search', { query: query.trim() })}</p>
            )}

            {groups.map(({ provider, models }) => (
              <section className="model-group" key={provider.id} aria-label={provider.name}>
                <header className="model-group-head">
                  <span className="model-group-name">{provider.name}</span>
                  <span className="model-group-id">{provider.id}</span>
                  {!provider.has_key && (
                    <span className="model-group-warn" title={t('model.noKeyTitle')}>
                      {t('model.noKey')}
                    </span>
                  )}
                </header>
                {models.map((item) => {
                  const ref = `${provider.id}/${item.id}`;
                  const current = currentRef === ref;
                  return (
                    <button
                      type="button"
                      key={ref}
                      className={clsx('model-row', current && 'is-current')}
                      aria-current={current ? 'true' : undefined}
                      disabled={saving !== null}
                      onClick={() => void pick(ref)}
                      title={ref}
                    >
                      <span className="model-check" aria-hidden="true">
                        {current ? '✓' : ''}
                      </span>
                      <span className="model-row-main">
                        <span className="model-row-name">{item.name}</span>
                        <span className="model-row-id">{item.id}</span>
                      </span>
                      <span className="model-row-meta">
                        {saving === ref
                          ? t('model.switching')
                          : `${formatTokens(item.context)} ctx · ${formatTokens(item.output)} out${
                              item.reasoning ? ` · ${t('model.reasoning')}` : ''
                            }`}
                      </span>
                    </button>
                  );
                })}
              </section>
            ))}
          </div>

          <footer className="model-pop-foot">
            <button type="button" className="model-add-provider" onClick={openProviderSettings}>
              <span aria-hidden="true">+</span>
              {t('provider.add')}
            </button>
            <span>
              default: <code>{providersDefault ?? t('model.unset')}</code>
            </span>
            <span className="model-pop-hint">{t('model.footerNote')}</span>
          </footer>
        </div>
      )}

      <ProviderDialog open={providerOpen} onClose={() => setProviderOpen(false)} />
    </div>
  );
}
