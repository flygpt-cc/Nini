/**
 * D 对手 · 猜词（§4.1 "猜词：`ask(host) + add + compare`"）。
 *
 * The exact-match check runs in `turn.then`, so it works **with or without** a
 * model: the host's reply is flavour ("冷 / 热"), the win condition is a plain
 * variable comparison. Ten tries, three pack-authored hints, and a surrender
 * path that reveals the word through `reveal`.
 */

import type { GamePack } from '../types';

export const wordGuess: GamePack = {
  dsl: 'nini.game/1',
  id: 'word-guess',
  version: 1,
  class: 'D',
  title: '猜词',
  tagline: '一个两个字的东西，我只能说冷或热。',
  objective: '在 10 次猜测内说出那个词。',
  mood: '夜里的厨房，对面的人把答案写在手心里。',
  tags: ['文字', '猜谜'],
  minutes: 6,
  difficulty: 'easy',
  locale: 'zh',
  requires_model: true,
  estimate: { turns: 8, chars_per_call: 900 },
  model_policy: {
    calls_cap: 20,
    timeout_s: 45,
    max_retries: 0,
    concurrency: 1,
    on_error: 'fallback',
  },
  players: { min: 1, max: 1, seats: [] },
  vars: {
    tries: { type: 'int', init: 0, scope: 'public', min: 0, max: 10 },
    hint_level: { type: 'int', init: 0, scope: 'public', min: 0, max: 3 },
    solved: { type: 'bool', init: false, scope: 'public' },
    guess: { type: 'string', init: '', scope: 'public', max_chars: 20 },
    reply: { type: 'string', init: '', scope: 'public', max_chars: 200 },
    answer: { type: 'string', init: '', scope: 'public', max_chars: 40 },
    truth: { type: 'string', init: '月亮', scope: 'host', max_chars: 40 },
  },
  start: 'ask',
  scenes: {
    ask: {
      narration: '对面的人说：我心里有一个词，两个字。你猜，我只说冷或热。',
      turn: {
        kind: 'text',
        label: '猜一个词',
        placeholder: '两个字',
        max_chars: 12,
        bind_input: 'guess',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt:
              '你在玩猜词。你心里的词是：{{truth}}。\n' +
              '玩家猜：{{input}}。已猜 {{tries}} 次。\n' +
              '只回一句极短的话，说明冷 / 有点接近 / 很热，绝对不能说出答案。只返回 JSON。',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['reply'],
              properties: { reply: { type: 'string', maxLength: 40 } },
            },
            bind: [{ var: 'reply', path: 'reply' }],
            then: [{ op: 'narrate', text: '{{reply}}' }],
            on_error: [{ op: 'narrate', text: '（对面的人没有回应。）' }],
          },
        },
        then: [
          { op: 'add', var: 'tries', by: 1 },
          {
            op: 'branch',
            if: { left: 'guess', op: 'eq', right_var: 'truth' },
            then: [
              { op: 'set', var: 'solved', value: true },
              { op: 'narrate', text: '「{{guess}}」——对了。' },
              { op: 'end', outcome: 'solved' },
            ],
            else: [],
          },
          {
            op: 'branch',
            if: { left: 'tries', op: 'gte', right: 10 },
            then: [
              { op: 'narrate', text: '十次猜完了。答案先扣在桌上。' },
              { op: 'end', outcome: 'out' },
            ],
            else: [],
          },
        ],
      },
      choices: [
        {
          id: 'hint',
          label: '要一个提示',
          when: { left: 'hint_level', op: 'lt', right: 3 },
          ops: [{ op: 'goto', scene: 'hint' }],
        },
        {
          id: 'giveup',
          label: '我认输，看答案',
          ops: [
            { op: 'reveal', from: 'truth', to: 'answer' },
            { op: 'narrate', text: '答案：{{answer}}' },
            { op: 'end', outcome: 'giveup' },
          ],
        },
      ],
      timeout: {
        seconds: 120,
        ops: [{ op: 'narrate', text: '（你想了一会儿，没开口。）' }],
      },
    },
    hint: {
      narration: '（对面的人想了想，决定给你一点线索。）',
      on_enter: [
        { op: 'add', var: 'hint_level', by: 1 },
        {
          op: 'branch',
          if: { left: 'hint_level', op: 'lte', right: 1 },
          then: [{ op: 'narrate', text: '第一个字是「月」。' }],
          else: [
            {
              op: 'branch',
              if: { left: 'hint_level', op: 'lte', right: 2 },
              then: [{ op: 'narrate', text: '晚上的时候，它常常在天上。' }],
              else: [{ op: 'narrate', text: '两个字，合起来是夜里最亮的那样东西。' }],
            },
          ],
        },
      ],
      turn: { kind: 'auto', next: 'ask' },
    },
  },
  endings: [
    { id: 'solved', when: { left: 'solved', op: 'eq', right: true } },
    { id: 'out', when: { left: 'tries', op: 'gte', right: 10 } },
  ],
  outcomes: {
    solved: { title: '猜中了', text: '你猜到了那个词。', tone: 'win' },
    out: { title: '次数用完', text: '十次猜完，答案还没说出口。', tone: 'lose' },
    giveup: { title: '公布答案', text: '答案已经写在最后一段叙述里。', tone: 'neutral' },
    budget: { title: '本局到上限', text: '模型调用达到上限，本局到此为止。', tone: 'neutral' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
