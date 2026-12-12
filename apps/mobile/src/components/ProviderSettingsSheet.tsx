/**
 * Provider management (contract §26), on the phone.
 *
 * Same wizard as the web console's `ProviderDialog`: a list of saved rows, then
 * 「选预设 → 填表」 for a new one, plus edit / delete / set-default per row. The
 * phone had no way to add a provider at all — the model sheet could only pick
 * among what the daemon already had (`nini provider import` or hand-editing
 * `providers.json`), which is exactly the "多端设置要统一" gap.
 *
 * Credentials: the API key input is masked (`secureTextEntry`), is never
 * prefilled from `has_key`, and is dropped the moment the sheet closes — the
 * draft is rebuilt from `emptyDraft()` on open, and nothing here touches
 * AsyncStorage. The only persistence is the service's 0600 `providers.json`, and
 * every response the service returns says `has_key`, never the key.
 *
 * Rules (validation, payload shape, error copy, delete confirmation, the
 * test-connection target) live in `src/providers/setup.ts` so the node test
 * covers them; this file only renders and dispatches.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type {
  ProviderDeleteResult,
  ProviderInfo,
  ProviderModelInput,
  ProviderPreset,
  ProviderTestResult,
} from '../api/types';
import { t } from '../i18n';
import {
  addModelValue,
  buildProviderCreatePayload,
  buildProviderUpdatePayload,
  deletedDefaultToast,
  formHasErrors,
  mergeModels,
  modelsFromPreset,
  normalizeBaseUrl,
  providerDefaultAfterDelete,
  providerDefaultRef,
  providerErrorReason,
  providerFailure,
  providerPath,
  providerTestCopy,
  providerTestTarget,
  refreshProviderModels,
  requestProviderDelete,
  runProviderTest,
  settleProviderDelete,
  validateProviderForm,
  validateProviderProbe,
  type PendingDelete,
  type ProviderFormContext,
  type ProviderFormErrors,
  type ProviderFormValues,
} from '../providers/setup';
import { useStore } from '../store/StoreProvider';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

type Step = 'list' | 'choose' | 'form';

interface Draft extends ProviderFormValues {
  editing: boolean;
  id?: string;
  presetId: string | null;
  apiKeyRequired: boolean;
  hasKey: boolean;
  /** Where the form's 返回 goes. */
  origin: 'list' | 'choose';
}

function emptyDraft(): Draft {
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

/** Editing never carries a key back: `has_key` only decides if blank is legal. */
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

export interface ProviderSettingsSheetProps {
  visible: boolean;
  onClose: () => void;
}

export function ProviderSettingsSheet({ visible, onClose }: ProviderSettingsSheetProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { api, providers, providersError, loadProviders, providerId, setDefaultModel, refreshModelInfo } =
    useStore();

  const [step, setStep] = useState<Step>('list');
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [errors, setErrors] = useState<ProviderFormErrors>({});
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [presets, setPresets] = useState<ProviderPreset[] | null>(null);
  const [presetsError, setPresetsError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [modelInput, setModelInput] = useState('');
  /**
   * Which row gets the 默认 badge. Seeded from `/api/info` (the store's
   * `providerId`) and moved by the two writes that can change it: a successful
   * `PUT /api/providers/default`, and a `DELETE` of the default row (whose
   * response says which fallback the runtime took). The store is re-read too,
   * but this keeps the badge honest even if that re-read is slow or refused.
   */
  const [defaultId, setDefaultId] = useState<string | null>(providerId);
  useEffect(() => {
    setDefaultId(providerId);
  }, [providerId]);

  // The catalogue is read through a ref so the open-effect can seed its step
  // without depending on (and re-running for) every `providers` update.
  const providersRef = useRef(providers);
  providersRef.current = providers;
  const seenVisible = useRef(false);

  const request = useCallback(
    async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (!api) throw new Error(t('settings.notConnected'));
      return api.transport.request<T>(method, path, body);
    },
    [api],
  );

  const loadPresets = useCallback(async () => {
    try {
      const raw = await request<{ presets?: ProviderPreset[] }>('GET', '/api/providers/presets');
      setPresets(Array.isArray(raw.presets) ? raw.presets : []);
      setPresetsError(null);
    } catch (error) {
      // An older daemon has no preset route: the sheet still offers the custom
      // endpoint, and the note says why the cards are missing.
      setPresets([]);
      setPresetsError(providerErrorReason((error as { code?: string }).code ?? null));
    }
  }, [request]);

  // Opening starts from a clean slate (so a closed sheet never keeps a typed
  // key), and drops it again on close.
  useEffect(() => {
    if (visible && !seenVisible.current) {
      setDraft(emptyDraft());
      setErrors({});
      setNotice(null);
      setTestResult(null);
      setTesting(false);
      setSaving(false);
      setBusyId(null);
      setPendingDelete(null);
      setShowKey(false);
      setModelInput('');
      const known = providersRef.current;
      setStep(known && known.length > 0 ? 'list' : 'choose');
      void loadProviders();
      void loadPresets();
    }
    if (!visible) {
      setDraft(emptyDraft());
      setShowKey(false);
      setPendingDelete(null);
      setTestResult(null);
      setErrors({});
    }
    seenVisible.current = visible;
  }, [visible, loadProviders, loadPresets]);

  const close = () => {
    setDraft(emptyDraft());
    setPendingDelete(null);
    setShowKey(false);
    onClose();
  };

  const patchDraft = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));

  const openChoose = () => {
    setStep('choose');
    setErrors({});
    setNotice(null);
    setTestResult(null);
    void loadPresets();
  };

  const openCustom = () => {
    setDraft({ ...emptyDraft(), presetId: 'custom', origin: 'choose' });
    setErrors({});
    setNotice(null);
    setTestResult(null);
    setStep('form');
  };

  const pickPreset = (preset: ProviderPreset) => {
    setDraft(draftFromPreset(preset));
    setErrors({});
    setNotice(null);
    setTestResult(null);
    setStep('form');
  };

  const editProvider = (provider: ProviderInfo) => {
    setDraft(draftFromProvider(provider));
    setErrors({});
    setNotice(null);
    setTestResult(null);
    setStep('form');
  };

  const backFromForm = () => {
    setStep(draft.origin);
    setDraft(emptyDraft());
    setErrors({});
    setNotice(null);
    setTestResult(null);
  };

  const runTest = async () => {
    if (testing || saving) return;
    const nextErrors = validateProviderProbe(draft, contextOf(draft));
    if (formHasErrors(nextErrors)) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});
    setNotice(null);
    setTesting(true);
    setTestResult(null);
    try {
      // A saved row probes its own id; anything else goes through a throw-away
      // row, because `POST …/{id}/test` only accepts a saved id.
      const target = providerTestTarget({
        values: { ...draft, refreshModels: false },
        editingId: draft.editing ? draft.id : null,
      });
      const result = await runProviderTest({ transport: { request } }, target);
      setTestResult(result);
      if (result.ok && draft.refreshModels) {
        patchDraft({ models: mergeModels(draft.models, result.models.map((model) => model.id)) });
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
      setNotice(null);
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      if (draft.editing && draft.id) {
        const id = draft.id;
        const updated = await request<ProviderInfo>(
          'PATCH',
          providerPath(id),
          buildProviderUpdatePayload(draft),
        );
        // `PATCH` has no `refresh_models`; the probe is what makes the checkbox
        // mean something on an existing row (a failed probe keeps the save).
        if (draft.refreshModels) {
          await refreshProviderModels({ transport: { request } }, updated);
        }
        await loadProviders();
        setStep('list');
        setNotice({ ok: true, text: t('mobile.providers.toast.saved', { name: draft.name.trim() }) });
      } else {
        await request<ProviderInfo>('POST', '/api/providers', buildProviderCreatePayload(draft));
        await loadProviders();
        setStep('list');
        setNotice({
          ok: true,
          text: t('mobile.providers.toast.created', { name: draft.name.trim() }),
        });
      }
      setDraft(emptyDraft());
    } catch (error) {
      const failure = providerFailure(error);
      setNotice({ ok: false, text: providerErrorReason(failure.code, failure.status) });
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
    if (ok) {
      setDefaultId(provider.id);
      setNotice({ ok: true, text: t('mobile.providers.toast.defaultSet', { name: provider.name }) });
    } else {
      setNotice({ ok: false, text: t('mobile.providers.err.unknown') });
    }
  };

  const confirmDelete = async (provider: ProviderInfo) => {
    const wasDefault = defaultId === provider.id;
    setBusyId(provider.id);
    try {
      const result = await request<ProviderDeleteResult>('DELETE', providerPath(provider.id));
      if (wasDefault) {
        // The service already fell back (env > echo) and names the new default
        // ref in the same response; paint that, then re-read `/api/info` so the
        // model chip in the chat follows the fallback too.
        setDefaultId(providerDefaultAfterDelete(result));
        void refreshModelInfo();
        setNotice({
          ok: true,
          text: deletedDefaultToast(result.model ?? null, result.model_source ?? null),
        });
      } else {
        setNotice({ ok: true, text: t('mobile.providers.toast.deleted', { name: provider.name }) });
      }
      await loadProviders();
    } catch (error) {
      const failure = providerFailure(error);
      setNotice({ ok: false, text: providerErrorReason(failure.code, failure.status) });
    } finally {
      setBusyId(null);
      setPendingDelete(null);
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
  const anyBusy = busyId !== null || saving || testing;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <Pressable
        style={styles.backdrop}
        onPress={close}
        accessibilityLabel={t('mobile.modelSheet.close')}
      />
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.wrap}
      >
        <View
          style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, spacing.lg) }]}
          accessibilityViewIsModal
        >
          <View style={styles.grab} />
          <View style={styles.head}>
            {step !== 'list' && (
              <Pressable
                onPress={step === 'form' ? backFromForm : () => setStep('list')}
                hitSlop={12}
                accessibilityLabel={t('mobile.providers.action.back')}
              >
                <Text style={styles.back}>‹</Text>
              </Pressable>
            )}
            <Text style={styles.title}>
              {step === 'form'
                ? draft.editing
                  ? t('mobile.providers.form.editTitle', { name: draft.name || draft.id || '' })
                  : t('mobile.providers.form.addTitle', {
                      name: draft.name || t('mobile.providers.preset.custom.name'),
                    })
                : step === 'choose'
                  ? t('mobile.providers.choose.title')
                  : t('mobile.providers.title')}
            </Text>
            <Pressable
              onPress={close}
              hitSlop={12}
              accessibilityLabel={t('mobile.modelSheet.closeShort')}
            >
              <Text style={styles.close}>×</Text>
            </Pressable>
          </View>

          {notice && (
            <View
              style={[styles.notice, !notice.ok && styles.noticeBad]}
              testID="provider-settings-notice"
            >
              <Text style={[styles.noticeText, !notice.ok && styles.noticeTextBad]}>
                {notice.text}
              </Text>
            </View>
          )}

          {step === 'list' && (
            <>
              <Text style={styles.desc}>{t('mobile.providers.desc')}</Text>
              <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
                {providers === null && (
                  <View style={styles.empty}>
                    <ActivityIndicator color={colors.muted} />
                    <Text style={styles.emptyText}>{t('mobile.providers.loading')}</Text>
                  </View>
                )}
                {providers !== null && providersError && (
                  <View style={styles.empty}>
                    <Text style={styles.emptyText}>
                      {t('mobile.modelSheet.noCatalogue', { error: providersError })}
                    </Text>
                    <Text style={styles.hint}>{t('mobile.modelSheet.upgrade')}</Text>
                  </View>
                )}
                {providers !== null && !providersError && visibleProviders.length === 0 && (
                  <View style={styles.empty}>
                    <Text style={styles.emptyText}>{t('mobile.providers.empty.title')}</Text>
                    <Text style={styles.hint}>{t('mobile.providers.empty.body')}</Text>
                    <Pressable
                      onPress={openChoose}
                      style={({ pressed }) => [styles.btnPrimary, pressed && styles.pressed]}
                    >
                      <Text style={styles.btnPrimaryText}>
                        + {t('mobile.providers.addFirst')}
                      </Text>
                    </Pressable>
                  </View>
                )}
                {visibleProviders.map((provider) => {
                  const isDefault = defaultId === provider.id;
                  const confirming = pendingDelete?.id === provider.id;
                  return (
                    <View
                      key={provider.id}
                      style={styles.row}
                      testID={`provider-row-${provider.id}`}
                    >
                      <View style={styles.rowHead}>
                        <Text style={styles.rowName} numberOfLines={1}>
                          {provider.name}
                        </Text>
                        <Text style={styles.rowId} numberOfLines={1}>
                          {provider.id}
                        </Text>
                        {isDefault && (
                          <Text style={[styles.badge, styles.badgeOn]}>
                            {t('mobile.providers.action.default')}
                          </Text>
                        )}
                        <Text
                          style={[styles.badge, provider.has_key ? styles.badgeOn : styles.badgeOff]}
                          testID={`provider-key-${provider.has_key ? 'set' : 'none'}-${provider.id}`}
                        >
                          {provider.has_key
                            ? t('mobile.providers.status.keySet')
                            : t('mobile.providers.status.noKey')}
                        </Text>
                      </View>
                      <Text style={styles.rowUrl} numberOfLines={1}>
                        {provider.base_url || '—'}
                      </Text>
                      <Text style={styles.rowMeta}>
                        {t('mobile.providers.field.modelCount', { n: provider.models.length })}
                        {provider.models.length > 0
                          ? ` · ${provider.models
                              .slice(0, 3)
                              .map((model) => model.id)
                              .join(' · ')}${provider.models.length > 3 ? ' …' : ''}`
                          : ''}
                      </Text>
                      <View style={styles.rowActions}>
                        <Pressable
                          disabled={isDefault || provider.models.length === 0 || anyBusy}
                          onPress={() => void makeDefault(provider)}
                          style={({ pressed }) => [
                            styles.btnSmall,
                            (isDefault || provider.models.length === 0) && styles.btnDim,
                            pressed && styles.pressed,
                          ]}
                        >
                          <Text style={styles.btnSmallText}>
                            {isDefault
                              ? t('mobile.providers.action.default')
                              : t('mobile.providers.action.setDefault')}
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={anyBusy}
                          onPress={() => editProvider(provider)}
                          style={({ pressed }) => [styles.btnSmall, pressed && styles.pressed]}
                        >
                          <Text style={styles.btnSmallText}>
                            {t('mobile.providers.action.edit')}
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={anyBusy}
                          onPress={() => setPendingDelete(requestProviderDelete(provider))}
                          style={({ pressed }) => [
                            styles.btnSmall,
                            styles.btnDanger,
                            pressed && styles.pressed,
                          ]}
                        >
                          <Text style={styles.btnDangerText}>
                            {t('mobile.providers.action.delete')}
                          </Text>
                        </Pressable>
                      </View>

                      {confirming && (
                        <View
                          style={styles.confirm}
                          testID={`provider-delete-confirm-${provider.id}`}
                        >
                          <Text style={styles.confirmTitle}>
                            {t('mobile.providers.delete.confirm.title', { name: provider.name })}
                          </Text>
                          <Text style={styles.confirmBody}>
                            {t('mobile.providers.delete.confirm.body')}
                          </Text>
                          <View style={styles.confirmActions}>
                            <Pressable
                              disabled={anyBusy}
                              onPress={() =>
                                setPendingDelete(settleProviderDelete(pendingDelete, false).pending)
                              }
                              style={({ pressed }) => [styles.btnSmall, pressed && styles.pressed]}
                            >
                              <Text style={styles.btnSmallText}>{t('action.cancel')}</Text>
                            </Pressable>
                            <Pressable
                              disabled={anyBusy}
                              onPress={() => {
                                const outcome = settleProviderDelete(pendingDelete, true);
                                setPendingDelete(outcome.pending);
                                if (outcome.target) void confirmDelete(provider);
                              }}
                              style={({ pressed }) => [
                                styles.btnSmall,
                                styles.btnDanger,
                                pressed && styles.pressed,
                              ]}
                              testID={`provider-delete-yes-${provider.id}`}
                            >
                              <Text style={styles.btnDangerText}>
                                {busyId === provider.id
                                  ? t('mobile.providers.action.saving')
                                  : t('mobile.providers.delete.confirm.yes')}
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                      )}
                    </View>
                  );
                })}
              </ScrollView>
              <View style={styles.foot}>
                <Pressable onPress={() => void loadProviders()} hitSlop={8}>
                  <Text style={styles.footAction}>{t('mobile.providers.action.reload')}</Text>
                </Pressable>
                <Pressable
                  onPress={openChoose}
                  style={({ pressed }) => [styles.btnPrimary, pressed && styles.pressed]}
                >
                  <Text style={styles.btnPrimaryText}>+ {t('mobile.providers.add')}</Text>
                </Pressable>
              </View>
            </>
          )}

          {step === 'choose' && (
            <>
              <Text style={styles.desc}>
                {t('mobile.providers.choose.title')} · {t('mobile.providers.choose.hint')}
              </Text>
              <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
                {presets === null && (
                  <View style={styles.empty}>
                    <ActivityIndicator color={colors.muted} />
                    <Text style={styles.emptyText}>{t('mobile.providers.loadingPresets')}</Text>
                  </View>
                )}
                {presetsError && (
                  <View style={styles.empty}>
                    {/* A daemon without `/api/providers/presets` is the same one
                        without `/api/providers`: name the upgrade instead of
                        printing the mapped 404 sentence, which is about URLs. */}
                    <Text style={styles.emptyText}>
                      {providersError
                        ? t('mobile.modelSheet.noCatalogue', { error: providersError })
                        : presetsError}
                    </Text>
                    <Text style={styles.hint}>{t('mobile.modelSheet.upgrade')}</Text>
                  </View>
                )}
                {(presets ?? []).map((preset) => (
                  <Pressable
                    key={preset.id}
                    onPress={() => pickPreset(preset)}
                    style={({ pressed }) => [styles.preset, pressed && styles.pressed]}
                    testID={`provider-preset-${preset.id}`}
                  >
                    <View style={styles.presetHead}>
                      <Text style={styles.presetName}>{preset.name}</Text>
                      <Text
                        style={[styles.badge, preset.api_key_required ? styles.badgeWarn : styles.badgeOn]}
                      >
                        {preset.api_key_required
                          ? t('mobile.providers.preset.needsKey')
                          : t('mobile.providers.preset.noKey')}
                      </Text>
                    </View>
                    <Text style={styles.rowUrl} numberOfLines={1}>
                      {preset.base_url}
                    </Text>
                    {preset.notes ? <Text style={styles.hint}>{preset.notes}</Text> : null}
                    <Text style={styles.hint}>
                      {t('mobile.providers.preset.models', { n: preset.models.length })}
                    </Text>
                  </Pressable>
                ))}
                <Pressable
                  onPress={openCustom}
                  style={({ pressed }) => [styles.preset, pressed && styles.pressed]}
                  testID="provider-preset-custom"
                >
                  <View style={styles.presetHead}>
                    <Text style={styles.presetName}>
                      {t('mobile.providers.preset.custom.name')}
                    </Text>
                  </View>
                  <Text style={styles.hint}>{t('mobile.providers.preset.custom.note')}</Text>
                </Pressable>
              </ScrollView>
              <View style={styles.foot}>
                <Pressable onPress={() => setStep('list')} hitSlop={8}>
                  <Text style={styles.footAction}>{t('mobile.providers.action.back')}</Text>
                </Pressable>
              </View>
            </>
          )}

          {step === 'form' && (
            <>
              <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
                <Text style={styles.label}>{t('mobile.providers.field.name')}</Text>
                <TextInput
                  style={[styles.input, errors.name && styles.inputBad]}
                  value={draft.name}
                  onChangeText={(value) => patchDraft({ name: value })}
                  placeholder={t('mobile.providers.field.namePlaceholder')}
                  placeholderTextColor={colors.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  testID="provider-field-name"
                />
                {errors.name && <Text style={styles.fieldError}>{errors.name}</Text>}

                <Text style={styles.label}>{t('mobile.providers.field.baseUrl')}</Text>
                <TextInput
                  style={[styles.input, errors.baseUrl && styles.inputBad]}
                  value={draft.baseUrl}
                  onChangeText={(value) => patchDraft({ baseUrl: value })}
                  onBlur={() => patchDraft({ baseUrl: normalizeBaseUrl(draft.baseUrl) })}
                  placeholder={t('mobile.providers.field.baseUrlPlaceholder')}
                  placeholderTextColor={colors.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  testID="provider-field-base-url"
                />
                {errors.baseUrl && <Text style={styles.fieldError}>{errors.baseUrl}</Text>}

                <View style={styles.labelRow}>
                  <Text style={styles.label}>{t('mobile.providers.field.apiKey')}</Text>
                  <Pressable onPress={() => setShowKey((value) => !value)} hitSlop={8}>
                    <Text style={styles.labelAction}>
                      {showKey
                        ? t('mobile.providers.field.hideKey')
                        : t('mobile.providers.field.showKey')}
                    </Text>
                  </Pressable>
                </View>
                <TextInput
                  style={[styles.input, errors.apiKey && styles.inputBad]}
                  value={draft.apiKey}
                  onChangeText={(value) => patchDraft({ apiKey: value })}
                  placeholder={
                    draft.editing && draft.hasKey ? t('mobile.providers.field.apiKeyKeep') : 'sk-…'
                  }
                  placeholderTextColor={colors.faint}
                  // The key is masked unless the user asks to see it, and it is
                  // never populated from `has_key` — the service does not ship it.
                  secureTextEntry={!showKey}
                  autoCapitalize="none"
                  autoCorrect={false}
                  testID="provider-field-api-key"
                />
                <Text style={styles.hint}>
                  {draft.editing && draft.hasKey
                    ? t('mobile.providers.field.apiKeyKeep')
                    : draft.apiKeyRequired
                      ? t('mobile.providers.field.apiKeyRequiredHint')
                      : t('mobile.providers.field.apiKeyOptionalHint')}
                </Text>
                {errors.apiKey && <Text style={styles.fieldError}>{errors.apiKey}</Text>}

                <Text style={styles.label}>{t('mobile.providers.field.models')}</Text>
                {draft.models.length === 0 && (
                  <Text style={styles.hint}>{t('mobile.providers.field.noModels')}</Text>
                )}
                <View style={styles.chips}>
                  {draft.models.map((model: ProviderModelInput) => (
                    <View key={model.id} style={styles.chip} testID={`provider-model-${model.id}`}>
                      <Text style={styles.chipText} numberOfLines={1}>
                        {model.id}
                      </Text>
                      <Pressable
                        onPress={() =>
                          patchDraft({
                            models: draft.models.filter((item) => item.id !== model.id),
                          })
                        }
                        hitSlop={8}
                        accessibilityLabel={t('mobile.providers.field.removeModel', {
                          id: model.id,
                        })}
                      >
                        <Text style={styles.chipRemove}>×</Text>
                      </Pressable>
                    </View>
                  ))}
                </View>
                <View style={styles.modelAddRow}>
                  <TextInput
                    style={[styles.input, styles.inputInline]}
                    value={modelInput}
                    onChangeText={setModelInput}
                    placeholder={t('mobile.providers.field.modelPlaceholder')}
                    placeholderTextColor={colors.faint}
                    autoCapitalize="none"
                    autoCorrect={false}
                    onSubmitEditing={addModel}
                    returnKeyType="done"
                    testID="provider-field-model-input"
                  />
                  <Pressable
                    onPress={addModel}
                    disabled={!modelInput.trim()}
                    style={({ pressed }) => [
                      styles.btnSmall,
                      !modelInput.trim() && styles.btnDim,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.btnSmallText}>
                      {t('mobile.providers.field.addModel')}
                    </Text>
                  </Pressable>
                </View>
                {errors.models && <Text style={styles.fieldError}>{errors.models}</Text>}

                <Pressable
                  onPress={() => patchDraft({ refreshModels: !draft.refreshModels })}
                  style={styles.checkRow}
                  testID="provider-field-refresh-models"
                >
                  <Text style={styles.check}>
                    {draft.refreshModels ? '☑' : '☐'}
                  </Text>
                  <Text style={styles.checkText}>
                    {t('mobile.providers.field.refreshModels')}
                  </Text>
                </Pressable>
                <Text style={styles.hint}>
                  {t('mobile.providers.field.refreshModelsHint', {
                    base_url:
                      normalizeBaseUrl(draft.baseUrl) || t('mobile.providers.field.baseUrl'),
                  })}
                </Text>

                {(testing || testResult) && (
                  <View
                    style={[styles.testStrip, testCopy?.ok ? styles.testOk : styles.testBad]}
                    testID="provider-test-result"
                  >
                    <Text style={[styles.testText, testCopy?.ok ? styles.testTextOk : styles.testTextBad]}>
                      {testing ? t('mobile.providers.action.testing') : testCopy?.text}
                    </Text>
                  </View>
                )}
              </ScrollView>

              <View style={styles.foot}>
                <Pressable onPress={backFromForm} hitSlop={8}>
                  <Text style={styles.footAction}>{t('mobile.providers.action.back')}</Text>
                </Pressable>
                <View style={styles.footRight}>
                  <Pressable
                    disabled={testing || saving}
                    onPress={() => void runTest()}
                    style={({ pressed }) => [
                      styles.btnSmall,
                      (testing || saving) && styles.btnDim,
                      pressed && styles.pressed,
                    ]}
                    testID="provider-test-btn"
                  >
                    <Text style={styles.btnSmallText}>
                      {testing
                        ? t('mobile.providers.action.testing')
                        : t('mobile.providers.action.test')}
                    </Text>
                  </Pressable>
                  <Pressable
                    disabled={testing || saving}
                    onPress={() => void save()}
                    style={({ pressed }) => [
                      styles.btnPrimary,
                      (testing || saving) && styles.btnDim,
                      pressed && styles.pressed,
                    ]}
                    testID="provider-save-btn"
                  >
                    <Text style={styles.btnPrimaryText}>
                      {saving
                        ? t('mobile.providers.action.saving')
                        : t('action.save')}
                    </Text>
                  </Pressable>
                </View>
              </View>
            </>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.72)',
    },
    wrap: { flex: 1, justifyContent: 'flex-end' },
    sheet: {
      maxHeight: '92%',
      backgroundColor: colors.elevated,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
    },
    grab: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      marginTop: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: colors.lineStrong,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
    },
    back: { fontSize: 22, lineHeight: 24, color: colors.muted },
    title: { flex: 1, fontSize: 15, fontWeight: '700', color: colors.text },
    close: { fontSize: 22, lineHeight: 22, color: colors.muted },
    desc: {
      marginHorizontal: spacing.lg,
      marginTop: spacing.sm,
      fontSize: 11,
      color: colors.muted,
      lineHeight: 16,
    },
    notice: {
      marginHorizontal: spacing.lg,
      marginTop: spacing.sm,
      padding: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    noticeBad: { borderColor: colors.error },
    noticeText: { fontSize: 11, color: colors.muted, lineHeight: 16 },
    noticeTextBad: { color: colors.error },
    body: { marginTop: spacing.sm, paddingHorizontal: spacing.md },
    empty: { padding: spacing.lg, alignItems: 'center', gap: spacing.sm },
    emptyText: { fontSize: 12, color: colors.muted, textAlign: 'center', lineHeight: 18 },
    hint: { fontSize: 10, color: colors.faint, lineHeight: 15 },
    pressed: { opacity: 0.7 },

    row: {
      padding: spacing.sm,
      marginBottom: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    rowHead: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
    rowName: { flexShrink: 1, fontSize: 13, fontWeight: '600', color: colors.text },
    rowId: { flexShrink: 1, fontFamily: mono, fontSize: 10, color: colors.faint },
    rowUrl: { marginTop: 2, fontFamily: mono, fontSize: 10, color: colors.muted },
    rowMeta: { marginTop: 2, fontSize: 10, color: colors.faint },
    rowActions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
    badge: {
      fontSize: 9,
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    badgeOn: { color: colors.indigoText, borderColor: colors.indigo },
    badgeOff: { color: colors.faint, borderColor: colors.lineStrong },
    badgeWarn: { color: colors.warn, borderColor: colors.warn },

    confirm: {
      marginTop: spacing.sm,
      padding: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.error,
      backgroundColor: colors.bg,
      gap: 4,
    },
    confirmTitle: { fontSize: 12, fontWeight: '600', color: colors.text },
    confirmBody: { fontSize: 10, color: colors.muted, lineHeight: 15 },
    confirmActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm, marginTop: 4 },

    preset: {
      padding: spacing.md,
      marginBottom: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
      gap: 4,
    },
    presetHead: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
    presetName: { flex: 1, fontSize: 13, fontWeight: '600', color: colors.text },

    label: { marginTop: spacing.md, fontSize: 11, color: colors.muted },
    labelRow: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
    labelAction: { fontSize: 11, color: colors.indigoText },
    input: {
      marginTop: 4,
      paddingHorizontal: spacing.md,
      height: 38,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.bg,
      color: colors.text,
      fontFamily: mono,
      fontSize: 12,
    },
    inputInline: { flex: 1, marginTop: 0 },
    inputBad: { borderColor: colors.error },
    fieldError: { marginTop: 2, fontSize: 10, color: colors.error },
    modelAddRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.sm },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: 4 },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      borderRadius: radius.sm,
      backgroundColor: colors.inlineCodeBg,
      maxWidth: '100%',
    },
    chipText: { fontFamily: mono, fontSize: 10, color: colors.text, flexShrink: 1 },
    chipRemove: { fontSize: 13, color: colors.muted },
    checkRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.md },
    check: { fontSize: 14, color: colors.indigoText },
    checkText: { fontSize: 11, color: colors.muted },

    testStrip: {
      marginTop: spacing.md,
      padding: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
    },
    testOk: { borderColor: colors.mint, backgroundColor: colors.surface },
    testBad: { borderColor: colors.error, backgroundColor: colors.surface },
    testText: { fontSize: 11, lineHeight: 16 },
    testTextOk: { color: colors.text },
    testTextBad: { color: colors.error },

    foot: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    footRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    footAction: { fontSize: 11, color: colors.indigoText },
    btnPrimary: {
      paddingHorizontal: spacing.md,
      paddingVertical: 7,
      borderRadius: radius.sm,
      backgroundColor: colors.primary,
    },
    btnPrimaryText: { fontSize: 12, fontWeight: '600', color: colors.onPrimary },
    btnSmall: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 5,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    btnSmallText: { fontSize: 11, color: colors.text },
    btnDim: { opacity: 0.4 },
    btnDanger: { borderColor: colors.error },
    btnDangerText: { fontSize: 11, color: colors.error },
  });
