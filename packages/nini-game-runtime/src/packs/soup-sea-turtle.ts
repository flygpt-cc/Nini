/**
 * B 主持人 · 海龟汤（§4.1 / §4.2）。
 *
 * Shape: one text turn whose handler asks the host for a three-valued verdict,
 * plus two escape hatches (a hint ladder and "give up"). The truth lives in a
 * `host` variable, so no view ever receives it until `reveal` copies it into a
 * public variable — the UI cannot leak what it was never given.
 *
 * Offline: `ask.on_error` narrates a fixed line and nothing else, so the run
 * keeps going instead of stalling (§6.3 "功能降级 = 少一个数字，不是点了报错").
 */

import type { GamePack } from '../types';

export const soupSeaTurtle: GamePack = {
  dsl: 'nini.game/1',
  id: 'soup-sea-turtle',
  version: 1,
  class: 'B',
  title: '一碗汤',
  tagline: '他喝了一口汤，问了一句话，然后走了。',
  objective: '在 20 次提问内还原那碗汤的来历。',
  mood: '下雨的深夜，餐厅只剩两个人，汤还冒着热气。',
  tags: ['推理', '海龟汤'],
  minutes: 12,
  difficulty: 'normal',
  locale: 'zh',
  requires_model: true,
  estimate: { turns: 18, chars_per_call: 1100 },
  model_policy: {
    calls_cap: 40,
    timeout_s: 60,
    max_retries: 0,
    concurrency: 1,
    on_error: 'fallback',
  },
  players: { min: 1, max: 1, seats: [] },
  vars: {
    asked: { type: 'int', init: 0, scope: 'public', min: 0, max: 40 },
    solved: { type: 'bool', init: false, scope: 'public' },
    hint_level: { type: 'int', init: 0, scope: 'public', min: 0, max: 3 },
    verdict: {
      type: 'string',
      init: '',
      scope: 'public',
      max_chars: 20,
      enum: ['yes', 'no', 'irrelevant', 'solved'],
    },
    host_reply: { type: 'string', init: '', scope: 'public', max_chars: 200 },
    answer: { type: 'string', init: '', scope: 'public', max_chars: 500 },
    truth: {
      type: 'string',
      init: '他曾遭遇海难，同伴说给他吃的是海龟汤；他今天吃到真正的海龟汤，才明白当年吃的是同伴的肉，而同伴已经死了。',
      scope: 'host',
      max_chars: 200,
    },
  },
  start: 'table',
  scenes: {
    table: {
      narration: '餐厅的灯很亮。他面前是一碗还在冒热气的汤。',
      turn: {
        kind: 'text',
        label: '问一个问题（只能得到 是 / 否 / 无关）',
        placeholder: '比如：他认识汤里的人吗？',
        max_chars: 120,
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt:
              '你是海龟汤主持人。玩家只能得到 是 / 否 / 无关 三种回答，不能透露谜底，不能补充剧情。\n' +
              '谜底（绝不可直接说出）：{{truth}}\n已提问 {{asked}} 次。\n玩家的问题：{{input}}\n' +
              '如果玩家已经完整说出谜底，返回 verdict=solved。回答尽量短。只返回 JSON。',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['verdict', 'reply'],
              properties: {
                verdict: { enum: ['yes', 'no', 'irrelevant', 'solved'] },
                reply: { type: 'string', maxLength: 60 },
              },
            },
            bind: [
              { var: 'verdict', path: 'verdict' },
              { var: 'host_reply', path: 'reply' },
            ],
            then: [
              { op: 'add', var: 'asked', by: 1 },
              { op: 'narrate', text: '{{host_reply}}' },
              {
                op: 'branch',
                if: { left: 'verdict', op: 'eq', right: 'solved' },
                then: [
                  { op: 'set', var: 'solved', value: true },
                  { op: 'end', outcome: 'solved' },
                ],
                else: [],
              },
            ],
            on_error: [
              { op: 'add', var: 'asked', by: 1 },
              { op: 'narrate', text: '（主持人没有回答，只是低头搅了搅汤。）' },
            ],
          },
        },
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
          label: '放弃，直接看答案',
          ops: [
            { op: 'reveal', from: 'truth', to: 'answer' },
            { op: 'narrate', text: '{{answer}}' },
            { op: 'end', outcome: 'giveup' },
          ],
        },
      ],
      timeout: {
        seconds: 240,
        ops: [{ op: 'narrate', text: '（没有人说话。汤凉了。）' }],
      },
    },
    hint: {
      narration: '（主持人放下笔。）',
      on_enter: [{ op: 'add', var: 'hint_level', by: 1 }],
      turn: {
        kind: 'auto',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt:
              '用一句不超过 40 字的话给提示，不能说出谜底，也不能说出"人"字以外的关键名词。\n' +
              '谜底：{{truth}}\n这是第 {{hint_level}} 个提示。只返回 JSON。',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['hint'],
              properties: { hint: { type: 'string', maxLength: 60 } },
            },
            bind: [{ var: 'host_reply', path: 'hint' }],
            then: [
              { op: 'narrate', text: '{{host_reply}}' },
              { op: 'goto', scene: 'table' },
            ],
            on_error: [
              { op: 'narrate', text: '（主持人摇了摇头，把笔放下了。）' },
              { op: 'goto', scene: 'table' },
            ],
          },
        },
      },
    },
  },
  endings: [
    { id: 'solved', when: { left: 'solved', op: 'eq', right: true } },
    { id: 'out', when: { left: 'asked', op: 'gte', right: 20 } },
  ],
  outcomes: {
    solved: { title: '猜中了', text: '你拼出了那碗汤的来历。', tone: 'win' },
    out: { title: '问满二十次', text: '二十个问题用完了，谜底还差一点。', tone: 'lose' },
    giveup: { title: '公布答案', text: '答案已经写在最后一段叙述里。', tone: 'neutral' },
    budget: { title: '本局到上限', text: '模型调用达到上限，本局到此为止。', tone: 'neutral' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
