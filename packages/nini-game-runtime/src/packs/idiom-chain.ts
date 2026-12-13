/**
 * D 对手 · 成语接龙（§4.1 "接龙：`bind_input + starts_with/ends_with`"）。
 *
 * Six rounds on a curated ladder, so the game is winnable with **zero** model
 * calls. The rule check is the runtime's, not the model's:
 *
 *   `bind_input: 'answer'` puts the typed text into a declared string var, and
 *   `turn.then` decides with two predicates — `starts_with` (must begin on the
 *   previous idiom's tail) and `ends_with` (must end on the next rung's head).
 *
 * Before T810 this pack asked a `host` judge on every typed word and only
 * advanced when the judge said yes ("模型会放水", design §4.1). The predicates
 * replace that call: a click on a bank idiom and the same idiom typed by hand
 * now take the exact same code path. The buttons stay as shortcuts — they just
 * `set answer` and let the same branch judge them.
 */

import type { Choice, GamePack } from '../types';

/** One rung: the required leading character, the bank answer, the next one. */
const RUNGS = [
  { from: '意', idiom: '意气风发', to: '发', decoys: ['三心二意', '半途而废', '画蛇添足'] },
  { from: '发', idiom: '发扬光大', to: '大', decoys: ['一鸣惊人', '兴致勃勃', '大器晚成'] },
  { from: '大', idiom: '大器晚成', to: '成', decoys: ['小题大做', '成年累月', '成竹在胸'] },
  { from: '成', idiom: '成千上万', to: '万', decoys: ['一日三秋', '万紫千红', '万众一心'] },
  { from: '万', idiom: '万象更新', to: '新', decoys: ['千军万马', '新陈代谢', '新仇旧恨'] },
  { from: '新', idiom: '新陈代谢', to: '谢', decoys: ['旧地重游', '谢天谢地', '雨后春笋'] },
] as const;

const scenes: GamePack['scenes'] = {};
RUNGS.forEach((rung, index) => {
  const next = index + 1 < RUNGS.length ? `r${index + 2}` : 'clear';
  const sceneId = `r${index + 1}`;
  const prefix = index === 0 ? '开局词是「一心一意」。' : `上一步已经接上了。`;
  scenes[sceneId] = {
    narration: `${prefix}轮到你：接「${rung.from}」。`,
    turn: {
      kind: 'text',
      label: `接一个以「${rung.from}」开头、以「${rung.to}」结尾的四字成语`,
      placeholder: '四个字',
      max_chars: 12,
      bind_input: 'answer',
      then: [
        {
          op: 'branch',
          if: { left: 'answer', op: 'starts_with', right: rung.from },
          then: [
            {
              op: 'branch',
              if: { left: 'answer', op: 'ends_with', right: rung.to },
              then: [
                { op: 'add', var: 'score', by: 10 },
                { op: 'set', var: 'last_char', value: rung.to },
                { op: 'goto', scene: next },
              ],
              else: [
                { op: 'add', var: 'strikes', by: 1 },
                { op: 'narrate', text: `「{{answer}}」接不上「${rung.from}」。` },
              ],
            },
          ],
          else: [
            { op: 'add', var: 'strikes', by: 1 },
            { op: 'narrate', text: `「{{answer}}」接不上「${rung.from}」。` },
          ],
        },
      ],
    },
    // Shortcuts only: each one writes the word into `answer` and lets the
    // branch above be the single judge (no scoring lives in a choice).
    choices: [
      {
        id: 'right',
        label: rung.idiom,
        match: [rung.idiom],
        ops: [{ op: 'set', var: 'answer', value: rung.idiom }],
      },
      ...rung.decoys.map(
        (idiom, decoyIndex): Choice => ({
          id: `no${decoyIndex + 1}`,
          label: idiom,
          match: [idiom],
          when: { left: 'strikes', op: 'lt', right: 3 },
          ops: [{ op: 'set', var: 'answer', value: idiom }],
        }),
      ),
    ],
    timeout: {
      seconds: 90,
      ops: [{ op: 'narrate', text: `（你盯着「${rung.from}」这个字，没想出来。）` }],
    },
  };
});

scenes.clear = {
  narration: '六步接完。对面的人把茶推到你面前：「收工。」',
  on_enter: [{ op: 'end', outcome: 'clear' }],
};

export const idiomChain: GamePack = {
  dsl: 'nini.game/1',
  id: 'idiom-chain',
  version: 1,
  class: 'D',
  title: '成语接龙',
  // T880: the card must not sell an "AI judge" it no longer has. The whole
  // ladder is offline (requires_model: false), and the first/last character is
  // judged locally by `starts_with` / `ends_with`.
  tagline: '离线成语接龙：接住上一个成语的尾巴，首尾字自动判定。',
  objective: '连续接上六个成语，接不上三次就输。',
  mood: '一壶茶，两张纸，对面的人写字很慢。',
  tags: ['文字', '接龙'],
  minutes: 8,
  difficulty: 'normal',
  locale: 'zh',
  // Rule-checked, not judged: the whole ladder needs no model call at all.
  requires_model: false,
  estimate: { turns: 8 },
  players: { min: 1, max: 1, seats: [] },
  vars: {
    strikes: { type: 'int', init: 0, scope: 'public', min: 0, max: 3 },
    score: { type: 'int', init: 0, scope: 'public', min: 0, max: 60 },
    last_char: { type: 'string', init: '意', scope: 'public', max_chars: 4 },
    /** `bind_input` target: the word being judged this turn. */
    answer: { type: 'string', init: '', scope: 'public', max_chars: 12 },
  },
  start: 'r1',
  scenes,
  endings: [
    { id: 'stuck', when: { left: 'strikes', op: 'gte', right: 3 } },
  ],
  outcomes: {
    clear: { title: '接完了', text: '六个成语，一个没断。', tone: 'win' },
    stuck: { title: '接不上了', text: '三次接不上，这局到这儿。', tone: 'lose' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
