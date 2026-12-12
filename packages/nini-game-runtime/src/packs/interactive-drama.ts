/**
 * E 编剧 · 互动剧（§4.1 "互动剧：`goto + offer + narrate + set + end`"）。
 *
 * Pure branch-and-read: **zero** model calls (`requires_model: false`), five
 * endings. This is the pack that keeps the entertainment tab playable with no
 * daemon, no network and no model at all (§5.1 退出条件).
 */

import type { GamePack } from '../types';

export const interactiveDrama: GamePack = {
  dsl: 'nini.game/1',
  id: 'interactive-drama',
  version: 1,
  class: 'E',
  title: '雨夜列车',
  tagline: '末班车只剩两个人，窗外下着雨。',
  objective: '做几个选择，走向五个结局之一。',
  mood: '绿皮车厢，日光灯有一支在闪，雨点斜着打在玻璃上。',
  tags: ['叙事', '互动剧'],
  minutes: 7,
  difficulty: 'easy',
  locale: 'zh',
  requires_model: false,
  estimate: { turns: 1, chars_per_call: 200 },
  model_policy: {
    calls_cap: 2,
    timeout_s: 30,
    max_retries: 0,
    concurrency: 1,
    on_error: 'fallback',
  },
  players: { min: 1, max: 1, seats: [] },
  vars: {
    met: { type: 'bool', init: false, scope: 'public' },
    name_known: { type: 'bool', init: false, scope: 'public' },
  },
  start: 'carriage',
  scenes: {
    carriage: {
      narration: '车厢里只剩你和斜对面的一位老太太。她把一只旧布袋抱在怀里，看着窗外的雨。',
      turn: { kind: 'choice', label: '这一路怎么过' },
      choices: [
        { id: 'talk', label: '走过去和她说句话', ops: [{ op: 'goto', scene: 'talk' }] },
        { id: 'window', label: '看着窗外的雨', ops: [{ op: 'goto', scene: 'window' }] },
        { id: 'sleep', label: '闭上眼睛睡一会儿', ops: [{ op: 'goto', scene: 'sleep' }] },
      ],
    },
    talk: {
      narration:
        '老太太抬起头。她说她在等一个人，那个人已经不会再来了，可她还是每周坐这趟车。',
      on_enter: [{ op: 'set', var: 'met', value: true }],
      turn: { kind: 'choice', label: '你' },
      choices: [
        { id: 'ask', label: '问她等的是谁', ops: [{ op: 'goto', scene: 'talk2' }] },
        { id: 'quiet', label: '什么也不问，陪她坐着', ops: [{ op: 'goto', scene: 'carriage' }] },
      ],
    },
    talk2: {
      narration: '她念出一个名字。那个名字你也认识——是你母亲年轻时的名字。',
      on_enter: [{ op: 'set', var: 'name_known', value: true }],
      turn: { kind: 'choice', label: '你要开口吗' },
      choices: [
        { id: 'say', label: '说：这个名字我认识', ops: [{ op: 'goto', scene: 'truth' }] },
        { id: 'leave', label: '起身走到车厢另一头', ops: [{ op: 'goto', scene: 'end_leave' }] },
      ],
    },
    truth: {
      narration: '她笑了，说：那就好。她把布袋递给你，里面是一把旧伞和一张车票。',
      turn: { kind: 'choice', label: '到站了' },
      choices: [
        { id: 'umbrella', label: '把伞留给她，自己走进雨里', ops: [{ op: 'goto', scene: 'end_kindly' }] },
        { id: 'take', label: '接过伞和车票，下车', ops: [{ op: 'goto', scene: 'end_rain' }] },
      ],
    },
    window: {
      narration: '雨水把窗外的灯拉成一条条竖线。你看见站台上有个人一直没上车。',
      turn: { kind: 'choice', label: '车停了' },
      choices: [
        { id: 'out', label: '下车，走到站台上', ops: [{ op: 'goto', scene: 'platform' }] },
        { id: 'back', label: '坐回座位', ops: [{ op: 'goto', scene: 'carriage' }] },
      ],
    },
    platform: {
      narration: '站台上没有人。雨落在铁皮顶棚上，声音很大。',
      turn: { kind: 'choice', label: '你' },
      choices: [
        { id: 'rain', label: '走进雨里', ops: [{ op: 'goto', scene: 'end_rain' }] },
        { id: 'again', label: '回到车上', ops: [{ op: 'goto', scene: 'carriage' }] },
      ],
    },
    sleep: {
      narration: '你睡着了。醒来时车已经停在终点站，日光灯全都亮着，那位老太太不见了。',
      turn: { kind: 'choice', label: '你' },
      choices: [
        { id: 'down', label: '下车，走到站外', ops: [{ op: 'goto', scene: 'end_dawn' }] },
        { id: 'stay', label: '把外套盖在身上，继续睡', ops: [{ op: 'goto', scene: 'end_dream' }] },
      ],
    },
    end_rain: {
      narration: '雨很大。你站在站外的屋檐下，手里握着那张车票，直到字迹被水泡开。',
      on_enter: [{ op: 'end', outcome: 'rain' }],
    },
    end_dawn: {
      narration: '天快亮了。站外的早点摊刚支起来，你坐下要了一碗热的东西。',
      on_enter: [{ op: 'end', outcome: 'dawn' }],
    },
    end_dream: {
      narration: '车又开了。你听见有人在你对面坐下，布袋放在膝盖上，发出很轻的一声响。',
      on_enter: [{ op: 'end', outcome: 'dream' }],
    },
    end_leave: {
      narration: '你走到车厢另一头。回头看时，那个座位是空的，布袋也不在了。',
      on_enter: [{ op: 'end', outcome: 'leave' }],
    },
    end_kindly: {
      narration: '你把伞留在她怀里，自己下了车。身后传来一句很轻的谢谢，雨声盖过了大半。',
      on_enter: [{ op: 'end', outcome: 'kindly' }],
    },
  },
  endings: [],
  outcomes: {
    rain: { title: '雨里', text: '你带着一张泡开的车票回到城里。', tone: 'neutral' },
    dawn: { title: '天快亮了', text: '一碗热的东西，把这一夜收住了。', tone: 'win' },
    dream: { title: '还没醒', text: '这趟车好像永远不到站。', tone: 'draw' },
    leave: { title: '空了', text: '你什么也没问，座位就空了。', tone: 'lose' },
    kindly: { title: '把伞留下', text: '你没带走任何东西，除了那句话。', tone: 'win' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
