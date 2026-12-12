/**
 * E 编剧 · 谜题集（§4.1 "谜题集：`compare + offer`"）。
 *
 * Three riddles, three options each, no model call at all. A wrong pick keeps
 * the riddle open (up to three misses); the ending is chosen by `endings`
 * predicates over the score, never by the UI.
 */

import type { GamePack } from '../types';

export const riddleSet: GamePack = {
  dsl: 'nini.game/1',
  id: 'riddle-set',
  version: 1,
  class: 'E',
  title: '谜题集',
  tagline: '三道谜题，答对几道，结局就走到哪里。',
  objective: '在三次失误之内答出三道谜题。',
  mood: '图书馆闭馆前最后十分钟，桌上放着一张写了三道题的卡片。',
  tags: ['谜题', '文字'],
  minutes: 6,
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
    score: { type: 'int', init: 0, scope: 'public', min: 0, max: 3 },
    misses: { type: 'int', init: 0, scope: 'public', min: 0, max: 3 },
  },
  start: 'q1',
  scenes: {
    q1: {
      narration: '第一题：越洗越脏的东西是什么？',
      turn: { kind: 'choice', label: '选一个' },
      choices: [
        { id: 'water', label: '水', ops: [{ op: 'add', var: 'score', by: 1 }, { op: 'goto', scene: 'q2' }] },
        { id: 'cloth', label: '抹布', ops: [{ op: 'add', var: 'misses', by: 1 }, { op: 'narrate', text: '抹布是越洗越干净的。下一题。' }, { op: 'goto', scene: 'q2' }] },
        { id: 'window', label: '窗玻璃', ops: [{ op: 'add', var: 'misses', by: 1 }, { op: 'narrate', text: '窗玻璃擦完只会更亮。下一题。' }, { op: 'goto', scene: 'q2' }] },
      ],
    },
    q2: {
      narration: '第二题：一个人从十米高的梯子上跳下来，为什么一点事也没有？',
      turn: { kind: 'choice', label: '选一个' },
      choices: [
        { id: 'bottom', label: '因为他是从最下面一级跳下来的', ops: [{ op: 'add', var: 'score', by: 1 }, { op: 'goto', scene: 'q3' }] },
        { id: 'soft', label: '因为下面有垫子', ops: [{ op: 'add', var: 'misses', by: 1 }, { op: 'narrate', text: '题目没提垫子。下一题。' }, { op: 'goto', scene: 'q3' }] },
        { id: 'wing', label: '因为他是鸟', ops: [{ op: 'add', var: 'misses', by: 1 }, { op: 'narrate', text: '「一个人」就不会是鸟。下一题。' }, { op: 'goto', scene: 'q3' }] },
      ],
    },
    q3: {
      narration: '第三题：什么东西你只能左手拿，右手永远拿不到？',
      turn: { kind: 'choice', label: '选一个' },
      choices: [
        { id: 'right', label: '右手肘', ops: [{ op: 'add', var: 'score', by: 1 }, { op: 'goto', scene: 'result' }] },
        { id: 'left', label: '左手', ops: [{ op: 'add', var: 'misses', by: 1 }, { op: 'narrate', text: '左手两只手都拿得到。看结果。' }, { op: 'goto', scene: 'result' }] },
        { id: 'shadow', label: '影子', ops: [{ op: 'add', var: 'misses', by: 1 }, { op: 'narrate', text: '影子跟的是你，不是手。看结果。' }, { op: 'goto', scene: 'result' }] },
        { id: 'skip', label: '跳过这一题', ops: [{ op: 'add', var: 'misses', by: 1 }, { op: 'goto', scene: 'result' }] },
      ],
    },
    result: {
      narration: '卡片背面写着评分：三道全对、两道、或者更少，各有一句结语。',
      on_enter: [
        {
          op: 'branch',
          if: { left: 'score', op: 'gte', right: 3 },
          then: [{ op: 'end', outcome: 'perfect' }],
          else: [
            {
              op: 'branch',
              if: { left: 'score', op: 'gte', right: 2 },
              then: [{ op: 'end', outcome: 'good' }],
              else: [{ op: 'end', outcome: 'fair' }],
            },
          ],
        },
      ],
    },
  },
  endings: [{ id: 'missed', when: { left: 'misses', op: 'gte', right: 3 } }],
  outcomes: {
    perfect: { title: '全对', text: '三道全中，卡片背面的字是「你早就知道」。', tone: 'win' },
    good: { title: '对了两道', text: '差一点点。最后那句结语留给了下一位。', tone: 'draw' },
    fair: { title: '只对一道', text: '卡片背面的字是「明天再来」。', tone: 'lose' },
    missed: { title: '错满三次', text: '图书馆要闭馆了，卡片被收走。', tone: 'lose' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};
