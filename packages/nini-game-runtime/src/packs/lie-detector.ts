/**
 * D 对手 · 谁在说谎（§4.1 "说谎：`offer + compare + end`"）。
 *
 * Three statements, exactly one of them false. The model writes a fresh puzzle
 * into `host` variables (one call); if it is unavailable the pack's own written
 * puzzle stays in place, because the `init` values *are* the fallback. That is
 * the whole degradation story for this pack: same rules, canned content.
 */

import type { GamePack } from '../types';

export const lieDetector: GamePack = {
  dsl: 'nini.game/1',
  id: 'lie-detector',
  version: 1,
  class: 'D',
  title: '谁在说谎',
  tagline: '三个人各说一句话，只有一个人说的是假话。',
  objective: '在三个人里指出说谎的那一个。',
  mood: '深夜的值班室，三个人被分开问话，回来时各说了一句。',
  tags: ['推理', '识谎'],
  minutes: 3,
  difficulty: 'easy',
  locale: 'zh',
  requires_model: true,
  estimate: { turns: 1, chars_per_call: 1200 },
  model_policy: {
    calls_cap: 4,
    timeout_s: 45,
    max_retries: 0,
    concurrency: 1,
    on_error: 'fallback',
  },
  players: { min: 1, max: 1, seats: [] },
  vars: {
    picked: { type: 'int', init: 0, scope: 'public', min: 0, max: 3 },
    solved: { type: 'bool', init: false, scope: 'public' },
    s1: { type: 'string', init: '我一直在楼下抽烟。', scope: 'host', max_chars: 120 },
    s2: { type: 'string', init: '我听见二楼有人在走动。', scope: 'host', max_chars: 120 },
    s3: { type: 'string', init: '我十点就睡了，什么都没听见。', scope: 'host', max_chars: 120 },
    liar: { type: 'int', init: 2, scope: 'host', min: 1, max: 3 },
  },
  start: 'brief',
  scenes: {
    brief: {
      narration: '值班室只有一盏灯。三个人依次开口，其中只有一个人在说谎。',
      turn: {
        kind: 'auto',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt:
              '写一个三句话的识谎小谜题：三个人甲乙丙各说一句话，只有一个在说谎，' +
              '而且要能靠语句之间的矛盾推出来（不要靠常识外的知识）。\n' +
              'liar 用 1 / 2 / 3 表示谁说谎。每句话不超过 40 字。只返回 JSON。',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['s1', 's2', 's3', 'liar'],
              properties: {
                s1: { type: 'string', maxLength: 60 },
                s2: { type: 'string', maxLength: 60 },
                s3: { type: 'string', maxLength: 60 },
                liar: { type: 'integer', minimum: 1, maximum: 3 },
              },
            },
            bind: [
              { var: 's1', path: 's1' },
              { var: 's2', path: 's2' },
              { var: 's3', path: 's3' },
              { var: 'liar', path: 'liar' },
            ],
            then: [
              { op: 'narrate', text: '甲：{{s1}}' },
              { op: 'narrate', text: '乙：{{s2}}' },
              { op: 'narrate', text: '丙：{{s3}}' },
              { op: 'goto', scene: 'pick' },
            ],
            on_error: [
              { op: 'narrate', text: '（出题的人没说话。桌上留着一张写好的记录。）' },
              { op: 'narrate', text: '甲：{{s1}}' },
              { op: 'narrate', text: '乙：{{s2}}' },
              { op: 'narrate', text: '丙：{{s3}}' },
              { op: 'goto', scene: 'pick' },
            ],
          },
        },
      },
    },
    pick: {
      narration: '谁说的是假话？',
      turn: {
        kind: 'choice',
        label: '指出说谎的人',
        choices: [
          { id: 'a', label: '甲', ops: [{ op: 'set', var: 'picked', value: 1 }, { op: 'goto', scene: 'judge' }] },
          { id: 'b', label: '乙', ops: [{ op: 'set', var: 'picked', value: 2 }, { op: 'goto', scene: 'judge' }] },
          { id: 'c', label: '丙', ops: [{ op: 'set', var: 'picked', value: 3 }, { op: 'goto', scene: 'judge' }] },
        ],
      },
      timeout: {
        seconds: 90,
        ops: [{ op: 'narrate', text: '（三个人都等着你开口。）' }],
      },
    },
    judge: {
      narration: '你指着其中一个人。',
      on_enter: [
        {
          op: 'branch',
          if: { left: 'picked', op: 'eq', right_var: 'liar' },
          then: [
            { op: 'set', var: 'solved', value: true },
            { op: 'narrate', text: '说对了。另外两句话互相印证，剩下那句站不住。' },
            { op: 'end', outcome: 'right' },
          ],
          else: [
            { op: 'narrate', text: '不是你指的那个。第 {{liar}} 个人的话才是假的。' },
            { op: 'end', outcome: 'wrong' },
          ],
        },
      ],
    },
  },
  endings: [{ id: 'solved', when: { left: 'solved', op: 'eq', right: true } }],
  outcomes: {
    right: { title: '揪出来了', text: '你说对了说谎的那一个。', tone: 'win' },
    wrong: { title: '指错了', text: '假话在另一个人嘴里。', tone: 'lose' },
    budget: { title: '本局到上限', text: '模型调用达到上限，本局到此为止。', tone: 'neutral' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
