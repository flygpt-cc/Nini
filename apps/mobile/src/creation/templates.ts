/**
 * The five 创作 forms and what each one can honestly promise on this machine.
 *
 * Three of them are **text** forms and map 1:1 onto a `@nini/creative` work
 * form (novel / podcast-script / storyboard). The other two are **media** forms:
 * their audio/images come from a local generator (§3.6 L1), and v1 does not
 * create media works from the phone. So they are listed — a user must be able to
 * see *why* music cannot run — but they are not creatable, and the copy says
 * 「本机未配置音乐生成器」 instead of offering a fake 「开始」.
 *
 * No React, no i18n import, no request: `scripts/creation.test.mjs` compiles
 * this file with the workspace `tsc` and asserts the table.
 */
import type { MediaGenerator, WorkForm } from '@nini/creative';

export const CREATION_FORMS = ['novel', 'podcast-script', 'storyboard', 'image', 'music'] as const;
export type CreationForm = (typeof CREATION_FORMS)[number];

/** The three form ids the picker can actually create a work for. */
export const TEXT_FORMS: readonly CreationForm[] = ['novel', 'podcast-script', 'storyboard'];

export const LENGTH_IDS = ['short', 'medium', 'long'] as const;
export type LengthId = (typeof LENGTH_IDS)[number];

export interface LengthOption {
  id: LengthId;
  /** Units (chapters / episodes / pages of boards) the template plans. */
  units: number;
  labelKey: string;
}

export interface CreationTemplate {
  form: CreationForm;
  /** `null` for a media form: `@nini/creative` has no music/image work kind yet. */
  workForm: WorkForm | null;
  labelKey: string;
  hintKey: string;
  /** What one unit is called (章 / 集 / 话). */
  unitLabelKey: string;
  /** Target output characters per unit — the "字符量" half of the estimate. */
  charsPerUnit: number;
  /** Generator kind a media form needs; `null` for text forms. */
  generatorKind: MediaGenerator['kind'] | null;
  lengths: LengthOption[];
}

const CHAPTER_LENGTHS: LengthOption[] = [
  { id: 'short', units: 3, labelKey: 'creation.length.short' },
  { id: 'medium', units: 12, labelKey: 'creation.length.medium' },
  { id: 'long', units: 30, labelKey: 'creation.length.long' },
];

const EPISODE_LENGTHS: LengthOption[] = [
  { id: 'short', units: 1, labelKey: 'creation.length.one' },
  { id: 'medium', units: 6, labelKey: 'creation.length.six' },
  { id: 'long', units: 12, labelKey: 'creation.length.twelve' },
];

const BOARD_LENGTHS: LengthOption[] = [
  { id: 'short', units: 1, labelKey: 'creation.length.one' },
  { id: 'medium', units: 3, labelKey: 'creation.length.three' },
  { id: 'long', units: 6, labelKey: 'creation.length.six' },
];

export const TEMPLATES: readonly CreationTemplate[] = [
  {
    form: 'novel',
    workForm: 'novel',
    labelKey: 'creation.form.novel',
    hintKey: 'creation.form.novelHint',
    unitLabelKey: 'creation.unit.chapter',
    charsPerUnit: 3000,
    generatorKind: null,
    lengths: CHAPTER_LENGTHS,
  },
  {
    form: 'podcast-script',
    workForm: 'podcast-script',
    labelKey: 'creation.form.podcast',
    hintKey: 'creation.form.podcastHint',
    unitLabelKey: 'creation.unit.episode',
    charsPerUnit: 2000,
    generatorKind: null,
    lengths: EPISODE_LENGTHS,
  },
  {
    form: 'storyboard',
    workForm: 'storyboard',
    labelKey: 'creation.form.storyboard',
    hintKey: 'creation.form.storyboardHint',
    unitLabelKey: 'creation.unit.board',
    charsPerUnit: 1200,
    generatorKind: null,
    lengths: BOARD_LENGTHS,
  },
  {
    form: 'image',
    workForm: null,
    labelKey: 'creation.form.image',
    hintKey: 'creation.form.imageHint',
    unitLabelKey: 'creation.unit.image',
    charsPerUnit: 0,
    generatorKind: 'image',
    lengths: CHAPTER_LENGTHS,
  },
  {
    form: 'music',
    workForm: null,
    labelKey: 'creation.form.music',
    hintKey: 'creation.form.musicHint',
    unitLabelKey: 'creation.unit.track',
    charsPerUnit: 0,
    generatorKind: 'music',
    lengths: EPISODE_LENGTHS,
  },
];

export function templateOf(form: CreationForm): CreationTemplate {
  const found = TEMPLATES.find((template) => template.form === form);
  if (!found) throw new Error(`unknown creation form: ${form}`);
  return found;
}

export function lengthOf(template: CreationTemplate, id: LengthId): LengthOption {
  return template.lengths.find((length) => length.id === id) ?? template.lengths[0];
}

/** `null` for `template-pack`, which the picker does not offer. */
export function creationFormOfWork(form: WorkForm): CreationForm {
  if (form === 'novel' || form === 'podcast-script' || form === 'storyboard') return form;
  return 'novel';
}

export interface FormAvailability {
  /** The picker may start a run: a text work form exists. */
  creatable: boolean;
  /** A media form's generator answered `available: true`; text forms are always true. */
  available: boolean;
  /** i18n key explaining a non-creatable row (`null` when nothing is missing). */
  reasonKey: string | null;
}

/**
 * Whether a form can run on this machine (§3.6: 先探测再承诺).
 *
 * A text form needs nothing, so it is always creatable. A media form is listed
 * with the generator's own verdict: `available:false` (or the capability bit
 * missing, which reads as "no generators") becomes 「本机未配置…生成器」 — never
 * a 「生成」 button that would fail after spending.
 */
export function formAvailability(
  template: CreationTemplate,
  generators: readonly MediaGenerator[],
): FormAvailability {
  if (template.workForm !== null) {
    return { creatable: true, available: true, reasonKey: null };
  }
  const kind = template.generatorKind;
  const generator = kind
    ? generators.find((item) => item.kind === kind && item.available === true)
    : undefined;
  const available = Boolean(generator);
  return {
    creatable: false,
    available,
    reasonKey: available
      ? 'creation.form.textOnly'
      : kind === 'music'
        ? 'creation.form.musicMissing'
        : kind === 'image'
          ? 'creation.form.imageMissing'
          : 'creation.form.videoMissing',
  };
}
