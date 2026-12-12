/**
 * D 对手 · 成语接龙（§4.1 "接龙：`bind_input + starts_with/ends_with + ask(host)`"）。
 *
 * Six rounds on a curated ladder, so the game is winnable with **zero** model
 * calls: each round lists the one bank idiom that both starts with the required
 * character and ends on the next round's character. Typing anything else goes
 * through the judge (one call); when the judge is unavailable the fixed line
 * says so and the bank is still there (`on_error`).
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
      handler: {
        kind: 'ask',
        ask: {
          actor: 'host',
          prompt:
            '你在当成语接龙的裁判。玩家要接一个四字成语：第一个字必须是「{{last_char}}」，' +
            `最后一个字必须是「${rung.to}」。只判断规则是否成立（是不是四字成语、首尾字对不对），不评判文采。\n` +
            '玩家的输入：{{input}}\n只返回 JSON。',
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['ok'],
            properties: { ok: { type: 'boolean' } },
          },
          then: [
            { op: 'add', var: 'score', by: 10 },
            { op: 'set', var: 'last_char', value: rung.to },
            { op: 'narrate', text: '接上了。' },
            { op: 'goto', scene: next },
          ],
          on_error: [
            { op: 'narrate', text: '（裁判没听见。你只能从下面的选项里挑一个。）' },
          ],
        },
      },
    },
    choices: [
      {
        id: 'right',
        label: rung.idiom,
        match: [rung.idiom],
        ops: [
          { op: 'add', var: 'score', by: 10 },
          { op: 'set', var: 'last_char', value: rung.to },
          { op: 'goto', scene: next },
        ],
      },
      ...rung.decoys.map(
        (idiom, decoyIndex): Choice => ({
          id: `no${decoyIndex + 1}`,
          label: idiom,
          when: { left: 'strikes', op: 'lt', right: 3 },
          ops: [
            { op: 'add', var: 'strikes', by: 1 },
            { op: 'narrate', text: `「${idiom}」接不上「${rung.from}」。` },
          ],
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
  tagline: '接住上一个成语的尾巴，六步接完算你赢。',
  objective: '连续接上六个成语，接不上三次就输。',
  mood: '一壶茶，两张纸，对面的人写字很慢。',
  tags: ['文字', '接龙'],
  minutes: 8,
  difficulty: 'normal',
  locale: 'zh',
  requires_model: true,
  estimate: { turns: 8, chars_per_call: 900 },
  model_policy: {
    calls_cap: 16,
    timeout_s: 45,
    max_retries: 0,
    concurrency: 1,
    on_error: 'fallback',
  },
  players: { min: 1, max: 1, seats: [] },
  vars: {
    strikes: { type: 'int', init: 0, scope: 'public', min: 0, max: 3 },
    score: { type: 'int', init: 0, scope: 'public', min: 0, max: 60 },
    last_char: { type: 'string', init: '意', scope: 'public', max_chars: 4 },
  },
  start: 'r1',
  scenes,
  endings: [
    { id: 'stuck', when: { left: 'strikes', op: 'gte', right: 3 } },
  ],
  outcomes: {
    clear: { title: '接完了', text: '六个成语，一个没断。', tone: 'win' },
    stuck: { title: '接不上了', text: '三次接不上，这局到这儿。', tone: 'lose' },
    budget: { title: '本局到上限', text: '模型调用达到上限，本局到此为止。', tone: 'neutral' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
