/**
 * 决策卡（`question` 工具）—— **内联**在对话流里该 tool 调用所在处。
 *
 * 不是模态（对照 `PermissionBar`）：审批要拦路，决策卡只是「这一轮在等你选
 * 一个」，用户可以随时滚走、等一会儿再回来（吸底条负责告诉他还剩几张，点一下
 * 滚回这张卡）。所以这里没有 backdrop、没有 focus trap，高度只跟着题目数走。
 *
 * 交互全部走 `store/questions.ts` 的状态机（单选点击即提交 / 多选确认 / 自己
 * 输入 / Esc 只收起）。组件自己的职责只有三件：
 *
 *   1. 把手势 / 输入翻成一条 `QuestionDraftEvent`；
 *   2. 把 `effect.submit` 交给 `onSubmit`（答案以服务端返回的为准，见 store）；
 *   3. 已答 / 已过期时画只读态（选中项 + 谁答的 / 已过期）。
 *
 * 键盘与滚动：`TextInput` 聚焦时通过 `QuestionFocusContext` 让屏幕把**这一行**
 * 滚进可见区（`scrollToIndex`，viewPosition 0.5），并且键盘弹起后列表的底部
 * padding 已经按 `keyboard.inset` 让出空间 —— 卡片不会被键盘盖住。
 */

import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { t } from '../i18n';
import {
  QUESTION_HIT_SIZE,
  hasDraftAnswer,
  initialDraftState,
  ownSubmitVisible,
  pickSubmits,
  questionFailureText,
  questionResolutionView,
  reduceQuestionDraft,
  type QuestionDraftEvent,
  type QuestionDraftState,
  type QuestionEntry,
} from '../store/questions';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { useQuestionHost } from './QuestionHost';

export interface QuestionCardProps {
  entry: QuestionEntry;
  /** 待答队列中的位置（`1/2`）；不是队头时为 `null`。 */
  position: { index: number; total: number } | null;
  /** 吸底条每点一次 +1：变化一次就展开并滚进来一次。 */
  focusTick?: number;
  onSubmit: (answers: string[][]) => void;
}

/**
 * 草稿缓存：`question id → 已选 / 已输入`。
 *
 * 卡片活在一个虚拟化列表里：用户滚远后行会被回收（组件卸载），局部
 * `useState` 会随卸载丢掉。草稿不落服务端（Esc / 收起都不提交），所以存在这个
 * 进程级 Map 里，重新挂载时按 id 取回；卡片一旦 resolved 就删掉这一项。
 */
const draftCache = new Map<string, QuestionDraftState>();

/** 侧栏小圆点：单选 / 多选的选中标记（只读态同形，颜色不同）。 */ function CheckMark({
  selected,
  multiple,
}: {
  selected: boolean;
  multiple: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View
      style={[
        styles.check,
        multiple ? styles.checkSquare : styles.checkRound,
        selected ? styles.checkOn : null,
      ]}
    >
      {selected ? <Text style={styles.checkGlyph}>✓</Text> : null}
    </View>
  );
}

export function QuestionCard({ entry, position, focusTick = 0, onSubmit }: QuestionCardProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const host = useQuestionHost();
  const requestFocus = host?.focusQuestion;
  const request = entry.request;
  const [draft, setDraft] = useState<QuestionDraftState>(
    () => draftCache.get(request.id) ?? initialDraftState(request),
  );
  const draftRef = useRef(draft);
  const resolution = entry.resolution;
  const submitting = entry.submitting === true;

  /** Keep a ref mirror so a fast retry reads the latest draft. */
  const commitDraft = (next: QuestionDraftState) => {
    draftRef.current = next;
    draftCache.set(request.id, next);
    setDraft(next);
  };

  // 已答 / 已过期：草稿不再需要，删掉缓存（同一 id 不会再来一张新卡）。
  useEffect(() => {
    if (resolution) draftCache.delete(request.id);
  }, [resolution, request.id]);

  /**
   * One gesture / keystroke → one state-machine event.
   *
   * `submitting` 作为 `locked` 传进去：提交在飞时选项与按键都不能再发第二次
   * 答案（选项本身已经 `disabled`，这条捷径也必须堵上），Esc 仍然只收起。
   */
  const send = (event: QuestionDraftEvent): boolean => {
    const result = reduceQuestionDraft(draftRef.current, event, request, submitting);
    if (result.state !== draftRef.current) commitDraft(result.state);
    if (result.effect) onSubmit(result.effect.answers);
    return result.handled;
  };

  // 吸底条 / 屏幕重新打开：展开并滚进视野（用户的意图是「我不是要丢掉这张卡」）。
  // 用 ref 拿最新的 `send`，effect 只跟 `focusTick` 走 —— 否则输入每个字符都会
  // 重新触发一次滚动。
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (!focusTick || resolution) return;
    sendRef.current({ type: 'expand' });
    requestFocus?.(request.id);
  }, [focusTick, request.id, requestFocus, resolution]);

  /* ------------------------------------------------------------ read-only */

  if (resolution) {
    const status = questionResolutionView(entry);
    return (
      <View
        style={styles.card}
        testID={`question-card-${request.id}`}
        accessibilityLabel={t('question.aria')}
      >
        <View style={styles.head}>
          <Text style={styles.glyph}>?</Text>
          <Text style={styles.eyebrow} numberOfLines={1}>
            {t('question.eyebrow')}
          </Text>
          <Text
            style={[
              styles.status,
              status.tone === 'expired'
                ? { color: colors.faint }
                : status.tone === 'own'
                  ? { color: colors.successMuted }
                  : { color: colors.warn },
            ]}
            testID={`question-status-${request.id}`}
          >
            {status.text}
          </Text>
        </View>
        {status.detail ? <Text style={styles.reason}>{status.detail}</Text> : null}
        {request.questions.map((item, index) => {
          const answers = resolution.answers[index] ?? [];
          return (
            <View key={`${request.id}-${index}`} style={styles.item}>
              <View style={styles.itemHead}>
                {item.header ? <Text style={styles.tag}>{item.header}</Text> : null}
                <Text style={styles.questionText}>{item.question}</Text>
              </View>
              {item.options.map((option) => {
                const chosen = answers.includes(option.label);
                if (!chosen) return null;
                return (
                  <View key={option.label} style={styles.optionStatic}>
                    <CheckMark selected multiple={item.multiple} />
                    <View style={styles.optionBody}>
                      <Text style={styles.optionLabel}>{option.label}</Text>
                      {option.description ? (
                        <Text style={styles.optionDesc}>{option.description}</Text>
                      ) : null}
                    </View>
                  </View>
                );
              })}
              {/* 自己输入的那段文本是契约里「append 进该题数组」的最后一项。 */}
              {answers
                .filter((answer) => !item.options.some((option) => option.label === answer))
                .map((answer) => (
                  <View key={`own-${answer}`} style={styles.optionStatic}>
                    <CheckMark selected multiple={item.multiple} />
                    <View style={styles.optionBody}>
                      <Text style={styles.optionLabel}>{answer}</Text>
                      <Text style={styles.optionDesc}>{t('question.own.value')}</Text>
                    </View>
                  </View>
                ))}
              {answers.length === 0 ? (
                <Text style={styles.unanswered}>{t('question.unanswered')}</Text>
              ) : null}
            </View>
          );
        })}
      </View>
    );
  }

  if (draft.collapsed) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('question.collapsed')}
        onPress={() => send({ type: 'expand' })}
        style={({ pressed }) => [styles.card, styles.collapsed, pressed ? styles.pressed : null]}
        testID={`question-collapsed-${request.id}`}
      >
        <Text style={styles.glyph}>?</Text>
        <Text style={styles.eyebrow} numberOfLines={1}>
          {request.questions[0]?.header || t('question.eyebrow')}
        </Text>
        <Text style={styles.collapsedText}>{t('question.collapsed')}</Text>
      </Pressable>
    );
  }

  const confirmable = !pickSubmits(request);
  const canSubmit = hasDraftAnswer(draft) && !submitting;
  const confirmLabel =
    request.questions.length > 1 ? t('question.submitAll') : t('question.confirm');

  return (
    <View
      style={styles.card}
      testID={`question-card-${request.id}`}
      accessibilityLabel={t('question.aria')}
    >
      <View style={styles.head}>
        <Text style={styles.glyph}>?</Text>
        <Text style={styles.eyebrow}>{t('question.eyebrow')}</Text>
        {position && position.total > 1 ? (
          <Text style={styles.position} testID="question-position">
            {t('question.queue', { index: position.index, total: position.total })}
          </Text>
        ) : null}
        {submitting ? (
          <View style={styles.submittingRow} testID="question-submitting">
            <ActivityIndicator size="small" color={colors.muted} />
            <Text style={styles.submitting}>{t('question.submitting')}</Text>
          </View>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('question.collapse')}
          onPress={() => send({ type: 'collapse' })}
          style={({ pressed }) => [styles.collapseButton, pressed ? styles.pressed : null]}
          testID="question-collapse"
        >
          <Text style={styles.collapseGlyph}>⌄</Text>
        </Pressable>
      </View>

      {request.questions.map((item, index) => {
        const chosen = draft.chosen[index] ?? [];
        const typing = draft.typing === index;
        const typed = draft.text[index] ?? '';
        return (
          <View
            key={`${request.id}-${index}`}
            style={[styles.item, draft.active === index ? styles.itemActive : null]}
          >
            <View style={styles.itemHead}>
              {item.header ? <Text style={styles.tag}>{item.header}</Text> : null}
              <Text style={styles.questionText}>{item.question}</Text>
              {item.multiple ? <Text style={styles.multiple}>{t('question.multiple')}</Text> : null}
            </View>

            {item.options.map((option) => {
              const selected = chosen.includes(option.label);
              return (
                <Pressable
                  key={option.label}
                  accessibilityRole={item.multiple ? 'checkbox' : 'radio'}
                  accessibilityState={{ checked: selected, disabled: submitting }}
                  accessibilityLabel={option.label}
                  disabled={submitting}
                  onPress={() => send({ type: 'pick', question: index, label: option.label })}
                  style={({ pressed }) => [
                    styles.option,
                    selected ? styles.optionOn : null,
                    pressed ? styles.pressed : null,
                  ]}
                  testID={`question-option-${request.id}-${index}-${option.label}`}
                >
                  <CheckMark selected={selected} multiple={item.multiple} />
                  <View style={styles.optionBody}>
                    <Text style={styles.optionLabel}>{option.label}</Text>
                    {option.description ? (
                      <Text style={styles.optionDesc}>{option.description}</Text>
                    ) : null}
                  </View>
                </Pressable>
              );
            })}

            {typing ? (
              <View style={styles.ownWrap}>
                <TextInput
                  value={typed}
                  multiline
                  autoFocus
                  placeholder={t('question.own.placeholder')}
                  placeholderTextColor={colors.faint}
                  accessibilityLabel={t('question.own.placeholder')}
                  onChangeText={(value) => send({ type: 'text', question: index, value })}
                  onFocus={() => requestFocus?.(request.id)}
                  onKeyPress={(event) => {
                    // 硬件键盘的 Esc：只收起输入框，**不提交**（契约 §40.8）。
                    if (event.nativeEvent.key === 'Escape') {
                      send({ type: 'key', key: 'Escape', shift: false, typing: true });
                    }
                  }}
                  style={styles.ownInput}
                  testID={`question-own-input-${request.id}-${index}`}
                />
                {ownSubmitVisible(request) ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('question.own.submit')}
                    disabled={submitting || typed.trim() === ''}
                    onPress={() => send({ type: 'confirm' })}
                    style={({ pressed }) => [
                      styles.ownSubmit,
                      submitting || typed.trim() === '' ? styles.disabled : null,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    {submitting ? (
                      <ActivityIndicator size="small" color={colors.onPrimary} />
                    ) : (
                      <Text style={styles.primaryText}>{t('question.own.submit')}</Text>
                    )}
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={typed.trim() === '' ? t('question.own.add') : typed}
                disabled={submitting}
                onPress={() => send({ type: 'own-open', question: index })}
                style={({ pressed }) => [
                  styles.own,
                  typed.trim() !== '' ? styles.ownOn : null,
                  pressed ? styles.pressed : null,
                ]}
                testID={`question-own-${request.id}-${index}`}
              >
                <Text style={styles.ownGlyph}>✎</Text>
                <Text style={styles.ownLabel} numberOfLines={2}>
                  {typed.trim() === ''
                    ? t('question.own.add')
                    : `${t('question.own.value')}: ${typed}`}
                </Text>
              </Pressable>
            )}
          </View>
        );
      })}

      {confirmable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={confirmLabel}
          accessibilityState={{ disabled: !canSubmit }}
          disabled={!canSubmit}
          onPress={() => send({ type: 'confirm' })}
          style={({ pressed }) => [
            styles.confirm,
            canSubmit ? null : styles.disabled,
            pressed ? styles.pressed : null,
          ]}
          testID="question-confirm"
        >
          {submitting ? (
            <ActivityIndicator size="small" color={colors.onPrimary} />
          ) : (
            <Text style={styles.primaryText}>{confirmLabel}</Text>
          )}
        </Pressable>
      ) : null}

      {entry.error ? (
        <View style={styles.errorBox} testID="question-error">
          <Text style={styles.errorText}>{questionFailureText(entry.error)}</Text>
          <Pressable
            accessibilityRole="button"
            disabled={submitting}
            onPress={() => send({ type: 'confirm' })}
            style={({ pressed }) => [styles.retry, pressed ? styles.pressed : null]}
          >
            <Text style={styles.retryText}>{t('question.retry')}</Text>
          </Pressable>
        </View>
      ) : null}

      <Text style={styles.hint}>{t('question.hint')}</Text>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    card: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.md,
      padding: spacing.md,
      gap: spacing.xs,
      borderRadius: radius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minHeight: QUESTION_HIT_SIZE,
    },
    glyph: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.primary,
    },
    eyebrow: {
      flexShrink: 1,
      fontSize: 11,
      fontWeight: '700',
      letterSpacing: 0.4,
      textTransform: 'uppercase',
      color: colors.muted,
    },
    position: {
      fontSize: 11,
      color: colors.faint,
    },
    status: {
      marginLeft: 'auto',
      fontSize: 11,
      fontWeight: '700',
    },
    reason: {
      fontSize: 10,
      color: colors.faint,
    },
    submittingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    submitting: {
      fontSize: 10,
      color: colors.faint,
    },
    collapseButton: {
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: QUESTION_HIT_SIZE,
      minHeight: QUESTION_HIT_SIZE,
      marginLeft: 'auto',
    },
    collapseGlyph: {
      fontSize: 16,
      color: colors.faint,
    },
    collapsed: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minHeight: QUESTION_HIT_SIZE,
    },
    collapsedText: {
      marginLeft: 'auto',
      fontSize: 11,
      color: colors.faint,
    },
    item: {
      gap: spacing.xs,
      paddingTop: spacing.xs,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
    },
    itemActive: {
      borderTopColor: colors.lineStrong,
    },
    itemHead: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    tag: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.sm,
      backgroundColor: colors.selected,
      fontSize: 10,
      fontWeight: '600',
      color: colors.muted,
    },
    questionText: {
      flexShrink: 1,
      fontSize: 13,
      lineHeight: 18,
      color: colors.text,
    },
    multiple: {
      fontSize: 10,
      color: colors.faint,
    },
    option: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      // 契约要求所有可点区域 ≥44pt（`scripts/questions.test.mjs` 钉住）。
      minHeight: QUESTION_HIT_SIZE,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.elevated,
    },
    optionOn: {
      borderColor: colors.primary,
      backgroundColor: colors.selected,
    },
    optionStatic: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.md,
      backgroundColor: colors.selected,
    },
    optionBody: {
      flexShrink: 1,
      gap: 1,
    },
    optionLabel: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.text,
    },
    optionDesc: {
      fontSize: 11,
      lineHeight: 15,
      color: colors.muted,
    },
    unanswered: {
      fontSize: 11,
      color: colors.faint,
      paddingHorizontal: spacing.sm,
    },
    check: {
      width: 18,
      height: 18,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    checkRound: {
      borderRadius: 9,
    },
    checkSquare: {
      borderRadius: radius.sm,
    },
    checkOn: {
      borderColor: colors.primary,
      backgroundColor: colors.primary,
    },
    checkGlyph: {
      fontSize: 11,
      fontWeight: '700',
      color: colors.onPrimary,
    },
    own: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minHeight: QUESTION_HIT_SIZE,
      paddingHorizontal: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderStyle: 'dashed',
      borderColor: colors.lineStrong,
    },
    ownOn: {
      borderStyle: 'solid',
      borderColor: colors.primary,
    },
    ownGlyph: {
      fontSize: 12,
      color: colors.muted,
    },
    ownLabel: {
      flexShrink: 1,
      fontSize: 12,
      color: colors.muted,
    },
    ownWrap: {
      gap: spacing.xs,
    },
    ownInput: {
      minHeight: QUESTION_HIT_SIZE,
      maxHeight: 120,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.primary,
      backgroundColor: colors.bg,
      fontSize: 13,
      color: colors.text,
      textAlignVertical: 'top',
    },
    ownSubmit: {
      minHeight: QUESTION_HIT_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    confirm: {
      minHeight: QUESTION_HIT_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: spacing.xs,
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    primaryText: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.onPrimary,
    },
    disabled: {
      opacity: 0.5,
    },
    errorBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      padding: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.selected,
    },
    errorText: {
      flexShrink: 1,
      fontSize: 11,
      lineHeight: 15,
      color: colors.error,
    },
    retry: {
      minHeight: QUESTION_HIT_SIZE,
      minWidth: QUESTION_HIT_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.error,
    },
    retryText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.error,
    },
    hint: {
      fontSize: 10,
      lineHeight: 14,
      color: colors.faint,
    },
    pressed: {
      opacity: 0.75,
    },
  });
