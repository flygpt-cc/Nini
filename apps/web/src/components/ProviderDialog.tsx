/**
 * Provider settings dialog (contract §26).
 *
 * Two steps — pick a preset, fill the form — plus a management list for rows
 * that already exist. The top-bar model picker only ever shows models, so the
 * whole add/edit/delete/default/enabled lifecycle lives here.
 *
 * Credentials: the API key input is `type="password"`, is never prefilled, and
 * is dropped the moment the dialog closes. Nothing is written to localStorage;
 * the only persistence is the service's 0600 `providers.json`, and every
 * payload the service returns says `has_key` — never the key. Testing unsaved
 * values uses `probeProvider`, which creates a throw-away row because
 * `POST /api/providers/{id}/test` only accepts a saved id.
 */

import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import {
  addModelValue,
  buildProviderCreatePayload,
  buildProviderUpdatePayload,
  deletedDefaultToast,
  formHasErrors,
  mergeModels,
  modelsFromPreset,
  normalizeBaseUrl,
  providerDefaultRef,
  providerErrorReason,
  providerTestCopy,
  requestProviderDelete,
  settleProviderDelete,
  validateProviderForm,
  validateProviderProbe,
  type ProviderFormContext,
  type ProviderFormErrors,
  type ProviderFormValues,
  type PendingDelete,
} from '../lib/providerSetup';
import { modelSwitchTarget } from '../lib/sessionModel';
import type {
  ProviderInfo,
  ProviderModelInput,
  ProviderPreset,
  ProviderTestResult,
} from '../lib/types';
import { useStore } from '../store/useStore';

type Step = 'list' | 'choose' | 'form';

interface Draft extends ProviderFormValues {
  editing: boolean;
  id?: string;
  presetId: string | null;
  apiKeyRequired: boolean;
  hasKey: boolean;
  /** Where the form's 返回 button goes back to. */
  origin: 'list' | 'choose';
}

export function emptyDraft(): Draft {
  return {
    editing: false,
    presetId: null,
    apiKeyRequired: false,
    hasKey: false,
    origin: 'choose',
    name: '',
    baseUrl: '',
    apiKey: '',
    models: [],
    refreshModels: false,
  };
}

function draftFromPreset(preset: ProviderPreset): Draft {
  return {
    ...emptyDraft(),
    presetId: preset.id,
    apiKeyRequired: preset.api_key_required,
    name: preset.name,
    baseUrl: preset.base_url,
    models: modelsFromPreset(preset.models),
    origin: 'choose',
  };
}

function draftFromProvider(provider: ProviderInfo): Draft {
  return {
    ...emptyDraft(),
    editing: true,
    id: provider.id,
    hasKey: provider.has_key,
    origin: 'list',
    name: provider.name,
    baseUrl: provider.base_url ?? '',
    models: provider.models.map((model) => ({
      id: model.id,
      ...(model.name && model.name !== model.id ? { name: model.name } : {}),
    })),
  };
}

function contextOf(draft: Draft): ProviderFormContext {
  return {
    apiKeyRequired: draft.apiKeyRequired,
    editing: draft.editing,
    hasKey: draft.hasKey,
  };
}

interface ProviderDialogProps {
  open: boolean;
  onClose: () => void;
}

export function ProviderDialog({ open, onClose }: ProviderDialogProps) {
  const providers = useStore((state) => state.providers);
  const providersDefault = useStore((state) => state.providersDefault);
  const presets = useStore((state) => state.providerPresets);
  const server = useStore((state) => state.server);
  const loadProviders = useStore((state) => state.loadProviders);
  const loadProviderPresets = useStore((state) => state.loadProviderPresets);
  const setDefaultModel = useStore((state) => state.setDefaultModel);
  const setSessionModel = useStore((state) => state.setSessionModel);
  const activeSessionId = useStore((state) => state.activeSessionId);
  const sessionModel = useStore((state) =>
    state.activeSessionId ? (state.sessions[state.activeSessionId]?.model ?? null) : null,
  );
  const createProvider = useStore((state) => state.createProvider);
  const updateProvider = useStore((state) => state.updateProvider);
  const deleteProvider = useStore((state) => state.deleteProvider);
  const probeProvider = useStore((state) => state.probeProvider);
  const notify = useStore((state) => state.notify);

  const [step, setStep] = useState<Step>('choose');
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [errors, setErrors] = useState<ProviderFormErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [modelInput, setModelInput] = useState('');
  const firstField = useRef<HTMLInputElement | null>(null);

  const defaultProviderId = useMemo(
    () => providersDefault?.split('/')[0] ?? server?.provider_id ?? null,
    [providersDefault, server?.provider_id],
  );

  // Contract §35.5: "use in this chat" exists only when the daemon can write a
  // session row and a conversation is open; otherwise the row offers the
  // default-model button only (the pre-§35.5 UI, unchanged).
  const usesSession = modelSwitchTarget(server?.capabilities, activeSessionId) === 'session';

  // Opening always starts from a clean slate. The list is preferred whenever a
  // catalogue exists; first-time users land straight on the preset cards.
  useEffect(() => {
    if (!open) return;
    setDraft(emptyDraft());
    setErrors({});
    setServerError(null);
    setTestResult(null);
    setTesting(false);
    setSaving(false);
    setBusyId(null);
    setPendingDelete(null);
    setShowKey(false);
    setModelInput('');
    const known = useStore.getState().providers;
    setStep(known && known.length > 0 ? 'list' : 'choose');
    void loadProviders();
    void loadProviderPresets();
  }, [open, loadProviders, loadProviderPresets]);

  // Escape: first cancel a delete confirmation, then back out of the form, then
  // close. Never closes a half-filled form straight to the console.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (pendingDelete) {
        setPendingDelete(null);
        return;
      }
      if (step === 'form') {
        setStep(draft.origin);
        setErrors({});
        setServerError(null);
        setTestResult(null);
        setDraft(emptyDraft());
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, step, draft.origin, pendingDelete, onClose]);

  useEffect(() => {
    if (open && step === 'form') {
      const frame = window.requestAnimationFrame(() => firstField.current?.focus());
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [open, step, draft.editing]);

  if (!open) return null;

  const openChoose = () => {
    setStep('choose');
    setErrors({});
    setServerError(null);
    setTestResult(null);
  };

  const openCustom = () => {
    setDraft({ ...emptyDraft(), presetId: 'custom', origin: 'choose' });
    setErrors({});
    setServerError(null);
    setTestResult(null);
    setStep('form');
  };

  const pickPreset = (preset: ProviderPreset) => {
    setDraft(draftFromPreset(preset));
    setErrors({});
    setServerError(null);
    setTestResult(null);
    setStep('form');
  };

  const editProvider = (provider: ProviderInfo) => {
    setDraft(draftFromProvider(provider));
    setErrors({});
    setServerError(null);
    setTestResult(null);
    setStep('form');
  };

  const backFromForm = () => {
    setStep(draft.origin);
    setDraft(emptyDraft());
    setErrors({});
    setServerError(null);
    setTestResult(null);
  };

  const patchDraft = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));

  const runTest = async () => {
    if (testing || saving) return;
    const nextErrors = validateProviderProbe(draft, contextOf(draft));
    if (formHasErrors(nextErrors)) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});
    setServerError(null);
    setTesting(true);
    setTestResult(null);
    try {
      const result = await probeProvider(
        buildProviderCreatePayload({ ...draft, refreshModels: false }),
      );
      setTestResult(result);
      if (result.ok && draft.refreshModels) {
        setDraft((current) => ({
          ...current,
          models: mergeModels(
            current.models,
            result.models.map((model) => model.id),
          ),
        }));
      }
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    if (saving || testing) return;
    const nextErrors = validateProviderForm(draft, contextOf(draft));
    setErrors(nextErrors);
    if (formHasErrors(nextErrors)) {
      setServerError(null);
      return;
    }
    setSaving(true);
    setServerError(null);
    try {
      const result =
        draft.editing && draft.id
          ? await updateProvider(draft.id, buildProviderUpdatePayload(draft), {
              refreshModels: draft.refreshModels,
            })
          : await createProvider(buildProviderCreatePayload(draft));
      if (!result.ok) {
        // Never show the raw service message: it may quote a URL.
        setServerError(providerErrorReason(result.code));
        return;
      }
      notify(
        t(draft.editing ? 'provider.toast.saved' : 'provider.toast.created', {
          name: draft.name.trim(),
        }),
        'success',
      );
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const makeDefault = async (provider: ProviderInfo) => {
    if (busyId) return;
    const ref = providerDefaultRef(provider);
    if (!ref) return;
    setBusyId(provider.id);
    const ok = await setDefaultModel(ref);
    setBusyId(null);
    if (ok) notify(t('provider.toast.defaultSet', { name: provider.name }), 'success');
  };

  // §35.5: "use this provider here" writes the **open session's** row, so the
  // next turn routes to it. Only offered when the daemon advertises
  // `sessions.model` and a conversation is open; otherwise the entry stays the
  // default-model button above (an older daemon cannot switch a row at all).
  const applyInSession = async (provider: ProviderInfo) => {
    if (busyId || !activeSessionId) return;
    const ref = providerDefaultRef(provider);
    if (!ref) return;
    setBusyId(provider.id);
    const ok = (await setSessionModel(activeSessionId, ref)).ok;
    setBusyId(null);
    if (ok) notify(t('provider.toast.sessionModelSet', { model: ref }), 'success');
  };

  const toggleEnabled = async (provider: ProviderInfo) => {
    if (busyId) return;
    setBusyId(provider.id);
    const result = await updateProvider(provider.id, { enabled: provider.enabled === false });
    setBusyId(null);
    if (!result.ok) notify(providerErrorReason(result.code), 'error');
  };

  const confirmDelete = async (provider: ProviderInfo) => {
    const wasDefault = defaultProviderId === provider.id;
    setBusyId(provider.id);
    const result = await deleteProvider(provider.id);
    setBusyId(null);
    setPendingDelete(null);
    if (!result.ok) {
      notify(providerErrorReason(result.code), 'error');
      return;
    }
    if (wasDefault) {
      notify(
        deletedDefaultToast(result.result?.model ?? null, result.result?.model_source ?? null),
        'info',
      );
    } else {
      notify(t('provider.toast.deleted', { name: provider.name }), 'success');
    }
  };

  const addModel = () => {
    const next = addModelValue(draft.models, modelInput);
    if (next.length !== draft.models.length) {
      patchDraft({ models: next });
      setModelInput('');
    }
  };

  const testCopy = testResult ? providerTestCopy(testResult) : null;
  const visibleProviders = providers ?? [];

  return (
    <div
      className="modal-backdrop provider-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="modal provider-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="provider-dialog-title"
      >
        <header className="provider-head">
          <div>
            <div className="modal-eyebrow">{t('provider.eyebrow')}</div>
            <h2 id="provider-dialog-title">{t('provider.title')}</h2>
          </div>
          <button
            type="button"
            className="provider-close"
            onClick={onClose}
            aria-label={t('action.close')}
          >
            ×
          </button>
        </header>

        {step === 'list' && (
          <>
            <p className="provider-desc">{t('provider.desc')}</p>
            <div className="provider-list">
              {providers === null && <p className="provider-muted">{t('model.loading')}</p>}
              {providers !== null && visibleProviders.length === 0 && (
                <div className="provider-empty">
                  <strong>{t('provider.empty.title')}</strong>
                  <span>{t('provider.empty.body')}</span>
                  <button
                    type="button"
                    className="btn primary provider-add-first"
                    onClick={openChoose}
                  >
                    + {t('provider.addFirst')}
                  </button>
                </div>
              )}
              {visibleProviders.map((provider) => {
                const isDefault = defaultProviderId === provider.id;
                const enabled = provider.enabled !== false;
                const confirming = pendingDelete?.id === provider.id;
                // §35.5: with an open conversation on a capable daemon, this row
                // can also *point the conversation at* its first model.
                const usedHere =
                  usesSession && Boolean(sessionModel?.startsWith(`${provider.id}/`));
                return (
                  <div
                    className={clsx(
                      'provider-row',
                      isDefault && 'is-default',
                      !enabled && 'is-off',
                    )}
                    key={provider.id}
                    data-provider-id={provider.id}
                  >
                    <div className="provider-row-main">
                      <div className="provider-row-title">
                        <span className="provider-row-name">{provider.name}</span>
                        <span className="provider-row-id">{provider.id}</span>
                        {isDefault && (
                          <span className="provider-badge is-default">
                            {t('provider.action.default')}
                          </span>
                        )}
                        <span
                          className={clsx('provider-badge', enabled ? 'is-on' : 'is-off')}
                          data-provider-enabled={enabled ? 'true' : 'false'}
                        >
                          {enabled ? t('provider.status.enabled') : t('provider.status.disabled')}
                        </span>
                        <span
                          className={clsx('provider-badge', provider.has_key ? 'is-on' : 'is-off')}
                          data-provider-key={provider.has_key ? 'true' : 'false'}
                        >
                          {provider.has_key
                            ? t('provider.status.keySet')
                            : t('provider.status.noKey')}
                        </span>
                      </div>
                      <div className="provider-row-url">{provider.base_url || '—'}</div>
                      <div className="provider-row-meta">
                        {t('provider.field.modelCount', { n: provider.models.length })}
                        {provider.models.length > 0 && (
                          <span className="provider-row-model-list">
                            {provider.models
                              .slice(0, 4)
                              .map((model) => model.id)
                              .join(' · ')}
                            {provider.models.length > 4 ? ' …' : ''}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="provider-row-actions">
                      {usesSession && (
                        <button
                          type="button"
                          className="btn small provider-session-btn"
                          disabled={usedHere || provider.models.length === 0 || busyId !== null}
                          onClick={() => void applyInSession(provider)}
                        >
                          {usedHere
                            ? t('provider.action.inSession')
                            : t('provider.action.useInSession')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn small provider-default-btn"
                        disabled={isDefault || provider.models.length === 0 || busyId !== null}
                        onClick={() => void makeDefault(provider)}
                      >
                        {isDefault ? t('provider.action.default') : t('provider.action.setDefault')}
                      </button>
                      <button
                        type="button"
                        className="btn small provider-toggle"
                        disabled={busyId !== null}
                        onClick={() => void toggleEnabled(provider)}
                      >
                        {enabled ? t('provider.toggle.disable') : t('provider.toggle.enable')}
                      </button>
                      <button
                        type="button"
                        className="btn small provider-edit"
                        disabled={busyId !== null}
                        onClick={() => editProvider(provider)}
                      >
                        {t('provider.action.edit')}
                      </button>
                      <button
                        type="button"
                        className="btn small danger provider-delete"
                        disabled={busyId !== null}
                        onClick={() => setPendingDelete(requestProviderDelete(provider))}
                      >
                        {t('provider.action.delete')}
                      </button>
                    </div>

                    {confirming && (
                      <div className="provider-delete-confirm" role="alert">
                        <div className="provider-delete-copy">
                          <strong>
                            {t('provider.delete.confirm.title', { name: provider.name })}
                          </strong>
                          <span>{t('provider.delete.confirm.body')}</span>
                        </div>
                        <div className="provider-delete-actions">
                          <button
                            type="button"
                            className="btn small provider-delete-confirm-no"
                            onClick={() =>
                              setPendingDelete(settleProviderDelete(pendingDelete, false).pending)
                            }
                          >
                            {t('action.cancel')}
                          </button>
                          <button
                            type="button"
                            className="btn small danger provider-delete-confirm-yes"
                            disabled={busyId !== null}
                            onClick={() => {
                              const outcome = settleProviderDelete(pendingDelete, true);
                              setPendingDelete(outcome.pending);
                              if (outcome.target) void confirmDelete(provider);
                            }}
                          >
                            {t('provider.delete.confirm.yes')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <footer className="provider-foot">
              <span className="provider-foot-note">{t('model.footerNote')}</span>
              <button type="button" className="btn primary provider-add" onClick={openChoose}>
                + {t('provider.add')}
              </button>
            </footer>
          </>
        )}

        {step === 'choose' && (
          <>
            <p className="provider-desc">
              <strong>{t('provider.choose.title')}</strong> · {t('provider.choose.hint')}
            </p>
            <div className="provider-presets">
              {presets === null && <p className="provider-muted">{t('provider.loadingPresets')}</p>}
              {(presets ?? []).map((preset) => (
                <button
                  type="button"
                  className="provider-preset"
                  key={preset.id}
                  data-preset-id={preset.id}
                  onClick={() => pickPreset(preset)}
                >
                  <span className="provider-preset-head">
                    <span className="provider-preset-name">{preset.name}</span>
                    <span
                      className={clsx(
                        'provider-badge',
                        preset.api_key_required ? 'is-key' : 'is-on',
                      )}
                    >
                      {preset.api_key_required
                        ? t('provider.preset.needsKey')
                        : t('provider.preset.noKey')}
                    </span>
                  </span>
                  <span className="provider-preset-url">{preset.base_url}</span>
                  {preset.notes && <span className="provider-preset-notes">{preset.notes}</span>}
                  <span className="provider-preset-meta">
                    {t('provider.preset.models', { n: preset.models.length })}
                  </span>
                </button>
              ))}
              <button
                type="button"
                className="provider-preset is-custom"
                data-preset-id="custom"
                onClick={openCustom}
              >
                <span className="provider-preset-head">
                  <span className="provider-preset-name">{t('provider.preset.custom.name')}</span>
                </span>
                <span className="provider-preset-url">{t('provider.preset.custom.note')}</span>
                <span className="provider-preset-meta">Base URL + model id</span>
              </button>
            </div>
            <footer className="provider-foot">
              <button
                type="button"
                className="btn ghost provider-back"
                onClick={() => setStep('list')}
              >
                {t('provider.action.back')}
              </button>
            </footer>
          </>
        )}

        {step === 'form' && (
          <>
            <h3 className="provider-form-title">
              {draft.editing
                ? t('provider.form.editTitle', { name: draft.name || draft.id || '' })
                : t('provider.form.addTitle', {
                    name: draft.name || t('provider.preset.custom.name'),
                  })}
            </h3>
            <div className="provider-form">
              <label className="provider-field">
                <span className="provider-label">{t('provider.field.name')}</span>
                <input
                  ref={firstField}
                  className="provider-input"
                  name="providerName"
                  value={draft.name}
                  placeholder={t('provider.field.namePlaceholder')}
                  onChange={(event) => patchDraft({ name: event.target.value })}
                  autoComplete="off"
                  aria-invalid={Boolean(errors.name)}
                />
                {errors.name && (
                  <span className="provider-field-error" data-error-for="name">
                    {errors.name}
                  </span>
                )}
              </label>

              <label className="provider-field">
                <span className="provider-label">{t('provider.field.baseUrl')}</span>
                <input
                  className="provider-input"
                  name="providerBaseUrl"
                  value={draft.baseUrl}
                  placeholder={t('provider.field.baseUrlPlaceholder')}
                  onChange={(event) => patchDraft({ baseUrl: event.target.value })}
                  onBlur={() => patchDraft({ baseUrl: normalizeBaseUrl(draft.baseUrl) })}
                  spellCheck={false}
                  autoComplete="off"
                  aria-invalid={Boolean(errors.baseUrl)}
                />
                {errors.baseUrl && (
                  <span className="provider-field-error" data-error-for="baseUrl">
                    {errors.baseUrl}
                  </span>
                )}
              </label>

              <div className="provider-field">
                <label className="provider-label" htmlFor="provider-api-key">
                  {t('provider.field.apiKey')}
                </label>
                <div className="provider-key-row">
                  <input
                    id="provider-api-key"
                    className="provider-input"
                    name="providerApiKey"
                    type={showKey ? 'text' : 'password'}
                    value={draft.apiKey}
                    placeholder={
                      draft.editing && draft.hasKey ? t('provider.field.apiKeyKeep') : 'sk-…'
                    }
                    onChange={(event) => patchDraft({ apiKey: event.target.value })}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={Boolean(errors.apiKey)}
                  />
                  <button
                    type="button"
                    className="btn small provider-key-toggle"
                    aria-pressed={showKey}
                    onClick={() => setShowKey((value) => !value)}
                  >
                    {showKey ? t('provider.field.hideKey') : t('provider.field.showKey')}
                  </button>
                </div>
                <span className="provider-hint">
                  {draft.editing && draft.hasKey
                    ? t('provider.field.apiKeyKeep')
                    : draft.apiKeyRequired
                      ? t('provider.field.apiKeyRequiredHint')
                      : t('provider.field.apiKeyOptionalHint')}
                </span>
                {errors.apiKey && (
                  <span className="provider-field-error" data-error-for="apiKey">
                    {errors.apiKey}
                  </span>
                )}
              </div>

              <div className="provider-field">
                <span className="provider-label">{t('provider.field.models')}</span>
                <div className="provider-model-list">
                  {draft.models.length === 0 && (
                    <span className="provider-hint">{t('provider.field.noModels')}</span>
                  )}
                  {draft.models.map((model: ProviderModelInput) => (
                    <span className="provider-model-chip" data-model-id={model.id} key={model.id}>
                      <span>{model.id}</span>
                      <button
                        type="button"
                        className="provider-model-remove"
                        aria-label={t('provider.field.removeModel', { id: model.id })}
                        onClick={() =>
                          patchDraft({
                            models: draft.models.filter((item) => item.id !== model.id),
                          })
                        }
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
                <div className="provider-model-add-row">
                  <input
                    className="provider-input"
                    name="providerModelInput"
                    value={modelInput}
                    placeholder={t('provider.field.modelPlaceholder')}
                    onChange={(event) => setModelInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter') return;
                      event.preventDefault();
                      addModel();
                    }}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="btn small provider-model-add"
                    onClick={addModel}
                    disabled={!modelInput.trim()}
                  >
                    {t('provider.field.addModel')}
                  </button>
                </div>
                {errors.models && (
                  <span className="provider-field-error" data-error-for="models">
                    {errors.models}
                  </span>
                )}
                <label className="provider-check">
                  <input
                    type="checkbox"
                    name="providerRefreshModels"
                    checked={draft.refreshModels}
                    onChange={(event) => patchDraft({ refreshModels: event.target.checked })}
                  />
                  <span>{t('provider.field.refreshModels')}</span>
                </label>
                <span className="provider-hint">
                  {t('provider.field.refreshModelsHint', {
                    base_url: normalizeBaseUrl(draft.baseUrl) || t('provider.field.baseUrl'),
                  })}
                </span>
              </div>

              {serverError && (
                <p className="provider-error" role="alert">
                  {serverError}
                </p>
              )}

              {(testing || testResult) && (
                <div
                  className={clsx(
                    'provider-test-result',
                    testing ? 'is-pending' : testResult?.ok ? 'is-ok' : 'is-bad',
                  )}
                  role="status"
                >
                  {testing ? t('provider.action.testing') : testCopy?.text}
                </div>
              )}
            </div>

            <footer className="provider-foot">
              <button type="button" className="btn ghost provider-back" onClick={backFromForm}>
                {t('provider.action.back')}
              </button>
              <div className="provider-foot-right">
                <button
                  type="button"
                  className="btn provider-test"
                  disabled={testing || saving}
                  onClick={() => void runTest()}
                >
                  {testing ? t('provider.action.testing') : t('provider.action.test')}
                </button>
                <button
                  type="button"
                  className="btn primary provider-save"
                  disabled={testing || saving}
                  onClick={() => void save()}
                >
                  {saving ? t('provider.action.saving') : t('action.save')}
                </button>
              </div>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
