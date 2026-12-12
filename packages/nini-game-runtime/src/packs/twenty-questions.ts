/**
 * B 主持人 · 二十问（§4.1 / §4.2）。
 *
 * The host holds a secret thing in a `host` variable and only ever answers
 * yes / no / sort-of. Twenty questions — then a forced reveal. The player may
 * jump straight to a guess; that guess gets its own one-call judgement.
 */

import type { GamePack } from '../types';

export const twentyQuestions: GamePack = {
  dsl: 'nini.game/1',
  id: 'twenty-questions',
  version: 1,
  class: 'B',
  title: '二十问',
  tagline: '二十个只能答是或否的问题，猜出我心里那样东西。',
  objective: '在 20 个问题内猜出对方心里的事物。',
  mood: '一间安静的屋子，对面的人把答案写在一张纸上，扣在桌面。',
  tags: ['推理', '问答'],
  minutes: 10,
  difficulty: 'normal',
  locale: 'zh',
  requires_model: true,
  estimate: { turns: 16, chars_per_call: 1000 },
  model_policy: {
    calls_cap: 40,
    timeout_s: 60,
    max_retries: 0,
    concurrency: 1,
    on_error: 'fallback',
  },
  players: { min: 1, max: 1, seats: [] },
  vars: {
    asked: { type: 'int', init: 0, scope: 'public', min: 0, max: 20 },
    solved: { type: 'bool', init: false, scope: 'public' },
    verdict: {
      type: 'string',
      init: '',
      scope: 'public',
      max_chars: 20,
      enum: ['yes', 'no', 'sorta', 'solved'],
    },
    guessed: { type: 'bool', init: false, scope: 'public' },
    reply: { type: 'string', init: '', scope: 'public', max_chars: 200 },
    guess: { type: 'string', init: '', scope: 'public', max_chars: 40 },
    answer: { type: 'string', init: '', scope: 'public', max_chars: 200 },
    subject: {
      type: 'string',
      init: '一把只在雨天用的旧伞，伞骨上缠着一圈红绳',
      scope: 'host',
      max_chars: 200,
    },
  },
  start: 'ask',
  scenes: {
    ask: {
      narration: '对面的人说：我心里有一样东西，你问吧，我只回答 是 / 否 / 有点像。',
      turn: {
        kind: 'text',
        label: '问一个只能答是或否的问题',
        placeholder: '比如：这样东西能拿在手里吗？',
        max_chars: 100,
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt:
              '你在玩二十问。你心里想的东西是：{{subject}}。\n' +
              '玩家只能得到 是 / 否 / 有点像 三种回答，不能补充线索，不能说出答案。\n' +
              '已提问 {{asked}} 次。玩家的问题：{{input}}\n' +
              '如果玩家已经说出答案，返回 verdict=solved。只返回 JSON。',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['verdict', 'reply'],
              properties: {
                verdict: { enum: ['yes', 'no', 'sorta', 'solved'] },
                reply: { type: 'string', maxLength: 60 },
              },
            },
            bind: [
              { var: 'verdict', path: 'verdict' },
              { var: 'reply', path: 'reply' },
            ],
            then: [
              { op: 'add', var: 'asked', by: 1 },
              { op: 'narrate', text: '{{reply}}' },
              {
                op: 'branch',
                if: { left: 'verdict', op: 'eq', right: 'solved' },
                then: [
                  { op: 'set', var: 'solved', value: true },
                  { op: 'end', outcome: 'solved' },
                ],
                else: [],
              },
              {
                op: 'branch',
                if: { left: 'asked', op: 'gte', right: 20 },
                then: [
                  { op: 'narrate', text: '二十个问题用完了。' },
                  { op: 'end', outcome: 'out' },
                ],
                else: [],
              },
            ],
            on_error: [
              { op: 'add', var: 'asked', by: 1 },
              { op: 'narrate', text: '（对方没有回答，只是看着那张扣着的纸。）' },
            ],
          },
        },
      },
      choices: [
        { id: 'guess', label: '直接说出答案', ops: [{ op: 'goto', scene: 'guess' }] },
        {
          id: 'giveup',
          label: '我猜不到，看答案',
          ops: [
            { op: 'reveal', from: 'subject', to: 'answer' },
            { op: 'narrate', text: '{{answer}}' },
            { op: 'end', outcome: 'giveup' },
          ],
        },
      ],
      timeout: {
        seconds: 180,
        ops: [{ op: 'narrate', text: '（沉默有点久了。对面的人把纸又压平了一点。）' }],
      },
    },
    guess: {
      narration: '你把答案说了出来。',
      turn: {
        kind: 'text',
        label: '说出你的答案',
        placeholder: '我觉得是……',
        max_chars: 40,
        bind_input: 'guess',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt:
              '你在玩二十问。你心里想的东西是：{{subject}}。\n' +
              '玩家直接猜：{{input}}\n只判断是否算猜中（同义表达也算中）。只返回 JSON。',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['correct', 'reply'],
              properties: {
                correct: { type: 'boolean' },
                reply: { type: 'string', maxLength: 60 },
              },
            },
            bind: [
              { var: 'guessed', path: 'correct' },
              { var: 'reply', path: 'reply' },
            ],
            then: [
              {
                op: 'branch',
                if: { left: 'guessed', op: 'eq', right: true },
                then: [
                  { op: 'set', var: 'solved', value: true },
                  { op: 'narrate', text: '猜中了：{{subject}}' },
                  { op: 'end', outcome: 'solved' },
                ],
                else: [
                  { op: 'narrate', text: '{{reply}}' },
                  { op: 'goto', scene: 'ask' },
                ],
              },
            ],
            on_error: [
              { op: 'narrate', text: '（对方没有回应。你只能回到提问。）' },
              { op: 'goto', scene: 'ask' },
            ],
          },
        },
      },
      choices: [{ id: 'back', label: '还是继续提问', ops: [{ op: 'goto', scene: 'ask' }] }],
    },
  },
  endings: [
    { id: 'solved', when: { left: 'solved', op: 'eq', right: true } },
    { id: 'out', when: { left: 'asked', op: 'gte', right: 20 } },
  ],
  outcomes: {
    solved: { title: '猜中了', text: '你说出了那样东西。', tone: 'win' },
    out: { title: '问满二十次', text: '二十个问题用完了，答案还没出现。', tone: 'lose' },
    giveup: { title: '公布答案', text: '答案已经写在最后一段叙述里。', tone: 'neutral' },
    budget: { title: '本局到上限', text: '模型调用达到上限，本局到此为止。', tone: 'neutral' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
