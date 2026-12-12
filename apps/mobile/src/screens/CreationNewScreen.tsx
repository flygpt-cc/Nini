import AsyncStorage from '@react-native-async-storage/async-storage';
import { createWork } from '@nini/creative';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { formatChars, formatTokens, planCreation } from '../creation/estimate';
import { createRecentStore } from '../creation/recent';
import { createDaemonTransport, readGenerators, type RequestFn } from '../creation/transport';
import {
  TEMPLATES,
  formAvailability,
  lengthOf,
  templateOf,
  type CreationForm,
  type LengthId,
  type LengthOption,
} from '../creation/templates';
import { slugFor, type WorkHandle } from '../creation/works';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

/**
 * 新建作品 (P2): 选模板 → 填 brief → 看预估 → 确认开始。
 *
 * The estimate is computed **locally** (`planCreation`, calls × chars) and shown
 * above the button. Nothing is written and nothing is sent until that button is
 * pressed: no work directory, no session, no prompt. That is the whole point of
 * the cost gate — the first request of a new work is the one the user asked for.
 *
 * A media form (image / music) has no `@nini/creative` work form in v1, so it is
 * not creatable here; the row says which generator is missing instead of
 * offering a run that would fail after spending.
 */
export function CreationNewScreen({
  initialForm,
  onCancel,
  onCreated,
}: {
  initialForm: CreationForm;
  onCancel: () => void;
  onCreated(work: WorkHandle): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const store = useStore();
  const recent = useMemo(() => createRecentStore(AsyncStorage), []);

  const [form, setForm] = useState<CreationForm>(initialForm);
  const [titleText, setTitleText] = useState('');
  const [briefText, setBriefText] = useState('');
  const [lengthId, setLengthId] = useState<LengthId>('medium');
  const [generators, setGenerators] = useState<Awaited<ReturnType<typeof readGenerators>>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const template = templateOf(form);
  const availability = formAvailability(template, generators);
  const plan = template.workForm ? planCreation({ form, lengthId, brief: briefText }) : null;
  const length = lengthOf(template, lengthId);

  // The transport method is bound to its client: passing the bare function
  // reference would lose `this` (the store's transport is a class instance).
  const request = useMemo<RequestFn | undefined>(() => {
    const http = store.api;
    if (!http) return undefined;
    return (method, path, body) => http.transport.request(method, path, body);
  }, [store.api]);

  // The generator probe runs **only when a media form is selected** (and
  // `readGenerators` itself checks the `media.jobs` bit), so creating a text
  // work sends nothing at all before the confirm button.
  useEffect(() => {
    if (!template.generatorKind) return () => undefined;
    let cancelled = false;
    if (!request) {
      setGenerators([]);
      return () => undefined;
    }
    void readGenerators({ request, capabilities: store.capabilities }).then((rows) => {
      if (!cancelled) setGenerators(rows);
    });
    return () => {
      cancelled = true;
    };
  }, [request, store.capabilities, template.generatorKind]);

  const start = async (): Promise<void> => {
    if (busy) return;
    const workForm = template.workForm;
    if (!workForm) return;
    const title = titleText.trim();
    if (!title) {
      setError(t('creation.new.titleMissing'));
      return;
    }
    if (!request) {
      setError(t('creation.new.needConnection'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Workspace: from `server.hello` (already in memory) or the one read the
      // store caches. Never a request before the button.
      const workspace =
        (store.state.hello?.workspace ?? '').trim() ||
        (await store.ensureWorkspaceRoots())?.workspace ||
        '';
      if (!workspace) {
        setError(t('creation.new.needConnection'));
        setBusy(false);
        return;
      }
      const planned = planCreation({ form, lengthId, brief: briefText });
      const slug = slugFor(title, new Date());
      const transport = createDaemonTransport({
        request,
        workspace,
        slug,
        title: `创作 · ${title}`,
      });
      // The brief rides in `work.json.outline` — the one field every chapter
      // prompt carries (`buildChapterPrompt` prints the beats), so the agent sees
      // the premise on every turn without a new file format. The contract line
      // goes with it because chapters are pre-planned here: the runtime never
      // sends its own outline turn, and `CONTRACT.md` must still be read once.
      const premise = briefText.trim() || title;
      const outlineBeat = `${premise}（开工先读 CONTRACT.md：一次只写一章，写完即停，正文落文件）`;
      const chapters = Array.from({ length: planned.units }, (_, index) => ({
        index: index + 1,
      }));
      const created = await createWork({
        transport,
        workspace,
        slug,
        title,
        form: workForm,
        outline: [outlineBeat],
        chapters,
        budget: { tokens: planned.budgetTokens },
        now: () => new Date(),
      });
      await recent.remember({
        slug,
        workspace,
        title,
        form: workForm,
        units: created.work.chapters.length,
        chaptersDone: 0,
        tokens: 0,
        updatedAt: created.meta.updated_at,
      });
      onCreated({ slug, workspace, title, form: workForm });
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      setError(t('creation.new.failed', { reason }));
      setBusy(false);
    }
  };

  return (
    <ScrollView
      testID="creation-new"
      style={styles.root}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.header}>
        <Pressable testID="creation-new-cancel" onPress={onCancel} accessibilityRole="button">
          <Text style={styles.headerAction}>{t('creation.new.cancel')}</Text>
        </Pressable>
        <Text style={styles.headerTitle}>{t('creation.new.title')}</Text>
        <Text style={styles.headerAction}> </Text>
      </View>

      <Text style={styles.section}>{t('creation.new.form')}</Text>
      <View style={styles.chips}>
        {TEMPLATES.map((item) => {
          const state = formAvailability(item, generators);
          const selected = item.form === form;
          return (
            <Pressable
              key={item.form}
              testID={`creation-form-${item.form}`}
              style={[styles.chip, selected ? styles.chipOn : null]}
              onPress={() => {
                setForm(item.form);
                setLengthId(item.lengths[1]?.id ?? item.lengths[0].id);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected }}
            >
              <Text style={[styles.chipText, selected ? styles.chipTextOn : null]}>
                {t(item.labelKey)}
              </Text>
              <Text style={styles.chipHint}>
                {state.creatable ? t(item.hintKey) : t(state.reasonKey ?? item.hintKey)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={styles.section}>{t('creation.new.titleLabel')}</Text>
      <TextInput
        testID="creation-title-input"
        style={styles.input}
        value={titleText}
        onChangeText={setTitleText}
        placeholder={t('creation.new.titlePlaceholder')}
        placeholderTextColor={colors.faint}
        editable={!busy}
      />

      <Text style={styles.section}>{t('creation.new.brief')}</Text>
      <TextInput
        testID="creation-brief"
        style={[styles.input, styles.multiline]}
        value={briefText}
        onChangeText={setBriefText}
        placeholder={t('creation.new.briefPlaceholder')}
        placeholderTextColor={colors.faint}
        multiline
        editable={!busy}
      />

      <Text style={styles.section}>{t('creation.new.length')}</Text>
      <View style={styles.chips}>
        {template.lengths.map((option: LengthOption) => {
          const selected = option.id === lengthId;
          return (
            <Pressable
              key={option.id}
              testID={`creation-length-${option.id}`}
              style={[styles.pill, selected ? styles.chipOn : null]}
              onPress={() => setLengthId(option.id)}
              accessibilityRole="button"
              accessibilityState={{ selected }}
            >
              <Text style={[styles.chipText, selected ? styles.chipTextOn : null]}>
                {t(option.labelKey)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {plan ? (
        <View testID="creation-estimate" style={styles.estimate}>
          <Text style={styles.estimateTitle}>{t('creation.new.estimate')}</Text>
          <Text style={styles.estimateLine}>
            {t('creation.new.estimateCalls', {
              calls: plan.calls,
              chars: formatChars(plan.charsPerUnit),
            })}
          </Text>
          <Text style={styles.estimateLine}>
            {t('creation.new.estimateRange', {
              low: formatTokens(plan.lowIn),
              high: formatTokens(plan.highIn),
              lowOut: formatTokens(plan.lowOut),
              highOut: formatTokens(plan.highOut),
            })}
          </Text>
          <Text style={styles.estimateNote}>{t('creation.new.estimateNote')}</Text>
        </View>
      ) : null}

      {availability.creatable ? (
        <View testID="creation-confirm" style={styles.confirm}>
          <Text style={styles.confirmLine}>
            {t('creation.new.confirmLine', {
              count: plan?.calls ?? length.units,
              unit: t(template.unitLabelKey),
            })}
          </Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <Pressable
            testID="creation-start"
            style={[styles.primary, busy ? styles.primaryBusy : null]}
            onPress={() => void start()}
            disabled={busy}
            accessibilityRole="button"
          >
            <Text style={styles.primaryText}>{t('creation.new.confirm')}</Text>
          </Pressable>
        </View>
      ) : (
        <Text testID="creation-unavailable" style={styles.unavailable}>
          {t(availability.reasonKey ?? 'creation.form.textOnly')}
        </Text>
      )}
    </ScrollView>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    content: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.xs },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: spacing.sm,
    },
    headerAction: { fontSize: 13, color: colors.indigoText },
    headerTitle: { fontSize: 15, fontWeight: '600', color: colors.text },
    section: { marginTop: spacing.md, fontSize: 11, color: colors.faint },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
    chip: {
      minWidth: 100,
      flexGrow: 1,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      backgroundColor: colors.surface,
      gap: 2,
    },
    chipOn: { borderColor: colors.lineStrong, backgroundColor: colors.selected },
    chipText: { fontSize: 13, fontWeight: '600', color: colors.text },
    chipTextOn: { color: colors.indigoText },
    chipHint: { fontSize: 10, color: colors.faint },
    pill: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    input: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      fontSize: 13,
      color: colors.text,
      backgroundColor: colors.surface,
    },
    multiline: { minHeight: 72, textAlignVertical: 'top' },
    estimate: {
      marginTop: spacing.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      padding: spacing.md,
      backgroundColor: colors.surface,
      gap: 4,
    },
    estimateTitle: { fontSize: 13, fontWeight: '600', color: colors.text },
    estimateLine: { fontSize: 12, color: colors.muted },
    estimateNote: { fontSize: 11, lineHeight: 17, color: colors.faint },
    confirm: { marginTop: spacing.lg, gap: spacing.sm },
    confirmLine: { fontSize: 12, lineHeight: 18, color: colors.muted },
    error: { fontSize: 12, color: colors.warn },
    unavailable: { marginTop: spacing.lg, fontSize: 12, lineHeight: 18, color: colors.warn },
    primary: {
      alignSelf: 'flex-start',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    primaryBusy: { opacity: 0.6 },
    primaryText: { fontSize: 13, fontWeight: '600', color: colors.onPrimary },
  });
