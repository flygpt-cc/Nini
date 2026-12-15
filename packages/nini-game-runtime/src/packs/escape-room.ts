/**
 * B 主持人 · 密室（§4.1 "密室：`+ set/toggle/goto`"）。
 *
 * A three-room map with an item gate, a three-digit lock and one seeded dice
 * roll for the final stairway. The host only speaks when asked for a hint, and
 * a missing answer keeps the room playable (`on_error` → fixed line).
 *
 * T810 wired the state primitives into the map: the wall switch is `toggle`,
 * the brass key goes into `bag` with `push`, and using it takes it back out
 * with `pop` — the inventory is real state, not a narration-only prop.
 */

import type { GamePack } from '../types';

export const escapeRoom: GamePack = {
  dsl: 'nini.game/1',
  id: 'escape-room',
  version: 1,
  class: 'B',
  title: '密室',
  tagline: '门锁着，桌上有一张字条，地毯下面有东西在响。',
  objective: '找到钥匙、试对号码，从门后的楼梯离开。',
  mood: '旧楼的三层储藏室，灯泡每隔十秒闪一下。',
  tags: ['解谜', '密室'],
  minutes: 15,
  difficulty: 'normal',
  locale: 'zh',
  requires_model: true,
  estimate: { turns: 10, chars_per_call: 900 },
  model_policy: {
    calls_cap: 20,
    timeout_s: 45,
    max_retries: 0,
    concurrency: 1,
    on_error: 'fallback',
  },
  players: { min: 1, max: 1, seats: [] },
  vars: {
    has_key: { type: 'bool', init: false, scope: 'public' },
    note_read: { type: 'bool', init: false, scope: 'public' },
    clue: { type: 'int', init: 0, scope: 'public', min: 0, max: 9 },
    open: { type: 'bool', init: false, scope: 'public' },
    tries: { type: 'int', init: 0, scope: 'public', min: 0, max: 3 },
    luck: { type: 'int', init: 0, scope: 'public', min: 0, max: 20 },
    reply: { type: 'string', init: '', scope: 'public', max_chars: 200 },
    /** `toggle` target: the bulb over the workbench. */
    lamp: { type: 'bool', init: true, scope: 'public' },
    /** `push` / `pop` target: what you are actually carrying. */
    bag: { type: 'list', init: [], scope: 'public', of: 'string', max_items: 5 },
  },
  start: 'hall',
  scenes: {
    hall: {
      narration:
        '你在一间没有窗的储藏室里醒来。铁门上有一把挂锁和一个小号码盘，桌上一张字条，地毯一角翘着。',
      turn: {
        kind: 'choice',
        label: '先做什么？',
        choices: [
          {
            id: 'note',
            label: '看桌上的字条',
            when: { left: 'note_read', op: 'eq', right: false },
            ops: [{ op: 'goto', scene: 'note' }],
          },
          {
            id: 'rug',
            label: '掀开地毯',
            when: { left: 'has_key', op: 'eq', right: false },
            ops: [
              { op: 'set', var: 'has_key', value: true },
              { op: 'push', var: 'bag', value: '黄铜钥匙' },
              { op: 'narrate', text: '地毯下面压着一把黄铜钥匙。你把它收进口袋。' },
            ],
          },
          {
            id: 'lamp',
            label: '拨一下墙上的开关',
            ops: [
              { op: 'toggle', var: 'lamp' },
              {
                op: 'branch',
                if: { left: 'lamp', op: 'eq', right: true },
                then: [{ op: 'narrate', text: '灯亮了。墙皮上的裂缝看得很清楚。' }],
                else: [{ op: 'narrate', text: '灯灭了。只有地毯下面那个声音还在响。' }],
              },
            ],
          },
          { id: 'door', label: '走到铁门前', ops: [{ op: 'goto', scene: 'door' }] },
          { id: 'hint', label: '问主持人要一句提示', ops: [{ op: 'goto', scene: 'hint' }] },
        ],
      },
      timeout: {
        seconds: 180,
        ops: [{ op: 'narrate', text: '（灯泡又闪了一下。你还站在原地。）' }],
      },
    },
    note: {
      narration: '字条上是铅笔写的一行字：「三位数，第一位是七。别按错第三次。」',
      on_enter: [{ op: 'set', var: 'note_read', value: true }],
      turn: {
        kind: 'choice',
        label: '记下它',
        choices: [
          {
            id: 'remember',
            label: '记下「第一位是七」',
            ops: [
              { op: 'set', var: 'clue', value: 7 },
              { op: 'narrate', text: '你把「七」记在心里。' },
              { op: 'goto', scene: 'hall' },
            ],
          },
          { id: 'leave', label: '放下字条', ops: [{ op: 'goto', scene: 'hall' }] },
        ],
      },
    },
    door: {
      narration: '挂锁扣着门环。号码盘上只有 0 到 9 三个磨损得最厉害的键。',
      turn: {
        kind: 'choice',
        label: '试哪个数字？',
        choices: [
          {
            id: 'seven',
            label: '按 7',
            ops: [
              { op: 'set', var: 'open', value: true },
              { op: 'narrate', text: '锁舌弹开了。' },
              { op: 'goto', scene: 'stair' },
            ],
          },
          {
            id: 'three',
            label: '按 3',
            ops: [
              { op: 'add', var: 'tries', by: 1 },
              { op: 'narrate', text: '号码盘空转了一下。不对。' },
            ],
          },
          {
            id: 'nine',
            label: '按 9',
            ops: [
              { op: 'add', var: 'tries', by: 1 },
              { op: 'narrate', text: '号码盘空转了一下。不对。' },
            ],
          },
          {
            id: 'unlock',
            label: '把口袋里的钥匙插进锁孔',
            when: { left: 'has_key', op: 'eq', right: true },
            ops: [
              { op: 'pop', var: 'bag' },
              { op: 'set', var: 'has_key', value: false },
              {
                op: 'narrate',
                text: '你用口袋里的黄铜钥匙打开了门锁——门后就是通往楼下的楼梯。钥匙留在了锁孔里。',
              },
              { op: 'goto', scene: 'stair' },
            ],
          },
          { id: 'back', label: '先回房间看看', ops: [{ op: 'goto', scene: 'hall' }] },
        ],
      },
      timeout: {
        seconds: 120,
        ops: [{ op: 'narrate', text: '（你盯着号码盘，没有按下去。）' }],
      },
    },
    stair: {
      narration: '门后是一段没有灯的楼梯，往下走三步就看不见脚了。',
      turn: {
        kind: 'choice',
        label: '下不下？',
        choices: [
          {
            id: 'descend',
            label: '摸黑往下走',
            ops: [
              { op: 'roll', var: 'luck', dice: { count: 1, sides: 20 } },
              { op: 'narrate', text: '你数着台阶往下走，掷出了 {{luck}}。' },
              {
                op: 'branch',
                if: { left: 'luck', op: 'gte', right: 10 },
                then: [
                  { op: 'narrate', text: '第十级台阶踩实了，下面是一扇开着的安全门。' },
                  { op: 'end', outcome: 'escape' },
                ],
                else: [
                  { op: 'narrate', text: '第九级台阶是空的。你抓住了扶手，但门在楼上关上了。' },
                  { op: 'end', outcome: 'fall' },
                ],
              },
            ],
          },
          { id: 'wait', label: '先站在门口', ops: [{ op: 'narrate', text: '你站在门口听了一会儿。' }] },
        ],
      },
    },
    hint: {
      narration: '（主持人的声音从墙里传出来。）',
      turn: {
        kind: 'auto',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt:
              '你在给一间密室游戏的玩家一句提示。不直接给答案，不超过 30 字。\n' +
              '已知：钥匙在地毯下（{{has_key}}），字条说第一位是七（已读：{{note_read}}）。\n' +
              '只返回 JSON。',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['hint'],
              properties: { hint: { type: 'string', maxLength: 40 } },
            },
            bind: [{ var: 'reply', path: 'hint' }],
            then: [
              { op: 'narrate', text: '{{reply}}' },
              { op: 'goto', scene: 'hall' },
            ],
            on_error: [
              { op: 'narrate', text: '（墙里没有声音。你只能自己找。）' },
              { op: 'goto', scene: 'hall' },
            ],
          },
        },
      },
    },
  },
  endings: [{ id: 'guard', when: { left: 'tries', op: 'gte', right: 3 } }],
  outcomes: {
    escape: { title: '出去了', text: '你从安全门走进了雨里。', tone: 'win' },
    fall: { title: '楼梯的尽头', text: '门在身后合上，楼梯没有尽头。', tone: 'lose' },
    guard: { title: '按错了三次', text: '号码盘锁死了，灯也灭了。', tone: 'lose' },
    budget: { title: '本局到上限', text: '模型调用达到上限，本局到此为止。', tone: 'neutral' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
