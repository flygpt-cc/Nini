/**
 * T820 — `prompt()` 的等待分层。
 *
 * 老 daemon 的 prompt 响应里没有 `message_id`（当前 adapter 会拒答，但历史版本 / 别的
 * agent 实现会），于是 `waitForTurn` 只剩「见过 running」一个判据：
 *
 *   - 极快回合（start 与 finish 落在两次轮询之间）→ 永远见不到 running → 白等 15 分钟；
 *   - 真正卡住的回合 → 也要等 15 分钟才报错。
 *
 * 现在的口径：
 *   - 有 `message_id`：长超时（1800 s，daemon 自己的单回合上限），判据是
 *     「在 message_id 之后出现了 assistant 文本」；
 *   - 没有 `message_id`：**短兜底 120 s**，判据是「assistant 文本条数比发 prompt 前多」，
 *     超时错误必须带 `no_message_id` 这个可读诊断。
 */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';

installWatchdog();

const outDir = buildPackage();
const creative = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/** 可读的假时钟：`sleep` 推进它，所以 120 s / 1800 s 的等待不花真实时间。 */
function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    at: () => t,
  };
}

const assistant = (id, text = '写好了。') => ({
  id,
  role: 'assistant',
  parts: [{ id: `${id}-p`, type: 'text', text }],
});
const user = (id) => ({ id, role: 'user', parts: [] });
const idle = (messages, status = 'idle') => ({ session: { id: 'ses_1', status }, messages });

test('a fast turn on an old daemon (no message_id) finishes instead of waiting 15 minutes', async () => {
  const clock = fakeClock();
  let polls = 0;

  const result = await creative.waitForTurnEnd({
    messageId: null,
    baseline: 0,
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 500,
    // The turn started and finished between the POST and the first poll: the
    // session is never seen `running`, but one assistant text appeared.
    snapshot: async () => {
      polls += 1;
      return idle([user('m1'), assistant('m2')]);
    },
    abort: async () => assert.fail('a finished turn must not be aborted'),
  });

  assert.equal(polls, 1, 'the first poll already shows the reply: nothing to wait for');
  assert.equal(result.timeoutMs, 120_000);
  assert.equal(result.diagnostic, 'no_message_id');
  assert.equal(clock.at(), 0, 'no sleeping on the happy path');
});

test('no message_id and the turn never runs: the 120 s fallback fails with a readable reason', async () => {
  const clock = fakeClock();
  let polls = 0;
  let aborts = 0;

  await assert.rejects(
    creative.waitForTurnEnd({
      messageId: null,
      baseline: 1,
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 500,
      // Only the previous turn's reply is there: the count never grows.
      snapshot: async () => {
        polls += 1;
        return idle([user('m0'), assistant('m1', '上一章的正文。')]);
      },
      abort: async () => {
        aborts += 1;
      },
    }),
    (error) => {
      assert.match(error.message, /no_message_id/);
      assert.match(error.message, /120000 ms/);
      return true;
    },
  );

  assert.equal(aborts, 1, 'the stuck turn is aborted before giving up');
  assert.equal(polls, 241, '120 s / 500 ms + the poll that hits the deadline');
  assert.ok(clock.at() <= 120_500, `gave up at ${clock.at()} ms, not at the 15 min ceiling`);
});

test('a message_id keeps the long ceiling and needs no baseline', async () => {
  const plan = creative.planTurnWait({ messageId: 'msg_1' });
  assert.equal(plan.timeoutMs, 1_800_000);
  assert.equal(plan.diagnostic, null);
  assert.equal(plan.fastTurn, 'replied_after_message_id');

  const fallback = creative.planTurnWait({ messageId: '' });
  assert.equal(fallback.timeoutMs, 120_000, 'an empty id is a missing id');
  assert.equal(fallback.diagnostic, 'no_message_id');
  assert.equal(fallback.fastTurn, 'assistant_message_count');
});

test('a slow turn with a message_id may take minutes and still ends as soon as the reply lands', async () => {
  const clock = fakeClock();
  const messages = [user('m0'), assistant('m1', '上一章。')];
  let landed = false;

  const result = await creative.waitForTurnEnd({
    messageId: 'msg_2',
    now: clock.now,
    sleep: async (ms) => {
      await clock.sleep(ms);
      if (!landed && clock.at() >= 240_000) {
        landed = true;
        messages.push(user('msg_2'), assistant('m3', '第四章写完了。'));
      }
    },
    pollMs: 1_000,
    snapshot: async () => idle(messages),
    abort: async () => assert.fail('four minutes is well inside the 15 minute ceiling'),
  });

  assert.equal(result.timeoutMs, 1_800_000);
  assert.equal(result.diagnostic, null);
  assert.ok(clock.at() <= 242_000, `finished at ${clock.at()} ms, not at the ceiling`);
});

test('with a message_id the 15 minute ceiling is still a ceiling', async () => {
  const clock = fakeClock();
  let aborts = 0;

  await assert.rejects(
    creative.waitForTurnEnd({
      messageId: 'msg_9',
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 60_000,
      snapshot: async () => idle([user('m0')]),
      abort: async () => {
        aborts += 1;
      },
    }),
    (error) => {
      assert.match(error.message, /1800000 ms/);
      assert.doesNotMatch(error.message, /no_message_id/);
      return true;
    },
  );

  assert.equal(aborts, 1);
  assert.equal(clock.at(), 1_800_000);
});

test('an unknown baseline falls back to `running`: an old session is never mistaken for a reply', async () => {
  const clock = fakeClock();
  let calls = 0;

  await assert.rejects(
    creative.waitForTurnEnd({
      messageId: null,
      baseline: Number.POSITIVE_INFINITY,
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 60_000,
      // Three replies from earlier turns, and this turn never starts.
      snapshot: async () => {
        calls += 1;
        return idle([user('m0'), assistant('m1'), user('m2'), assistant('m3')]);
      },
      abort: async () => undefined,
    }),
    /no_message_id/,
  );

  assert.equal(calls, 3, '120 s / 60 s + the poll that hits the deadline');
});

test('a transient snapshot failure is not a finished turn', async () => {
  const clock = fakeClock();
  let calls = 0;

  const result = await creative.waitForTurnEnd({
    messageId: null,
    baseline: 0,
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 500,
    snapshot: async () => {
      calls += 1;
      if (calls === 1) throw new Error('network down');
      if (calls === 2) return idle([], 'running');
      return idle([user('m1'), assistant('m2')], 'idle');
    },
    abort: async () => assert.fail('the turn did finish'),
  });

  assert.equal(calls, 3);
  assert.equal(result.polls, 3);
});

test('the assistant text counter ignores tool-only messages and blank text', async () => {
  const snapshot = idle([
    user('m1'),
    { id: 'm2', role: 'assistant', parts: [{ id: 'p', type: 'tool', name: 'read' }] },
    { id: 'm3', role: 'assistant', parts: [{ id: 'p2', type: 'text', text: '   ' }] },
    assistant('m4'),
    assistant('m5'),
  ]);

  assert.equal(creative.countAssistantText(snapshot), 2);
  assert.equal(creative.repliedAfter(snapshot, 'm1'), true);
  assert.equal(creative.repliedAfter(snapshot, 'm4'), true);
  assert.equal(creative.repliedAfter(snapshot, 'm5'), false, 'nothing follows the last reply');
  assert.equal(creative.repliedAfter(snapshot, 'missing'), false);
  assert.equal(creative.repliedAfter(snapshot, ''), false);
});


/* ── T883 — 脏读 baseline（少回 1 条）不能误判完成 ───────────────────────── */

test('a dirty baseline (snapshot under-reports one assistant) does not finish early', async () => {
  const clock = fakeClock();
  // Before the prompt the snapshot missed `old1` (dirty read): baseline count is 1
  // while the session really holds 2 assistant messages. The old `count > baseline`
  // signal would resolve on the first poll, while the new turn has not replied yet.
  const before = idle([user('u0'), assistant('old2')]);
  const baseline = creative.countAssistantText(before);
  assert.equal(baseline, 1);
  let poll = 0;
  const result = await creative.waitForTurnEnd({
    messageId: null,
    baseline,
    baselineUserIds: ['u0'],
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 500,
    snapshot: async () => {
      poll += 1;
      const messages = [user('u0'), assistant('old1'), assistant('old2'), user('u1')];
      if (poll >= 2) messages.push(assistant('a_new', '写好了。'));
      return idle(messages);
    },
    abort: async () => assert.fail('the new turn does finish on the second poll'),
  });

  assert.equal(poll, 2, 'the first poll (2 assistants > baseline 1) must NOT count as done');
  assert.equal(clock.at(), 500);
  assert.equal(result.diagnostic, 'no_message_id');
});

test('without a new user message a grown assistant count never ends the turn', async () => {
  const clock = fakeClock();
  await assert.rejects(
    creative.waitForTurnEnd({
      messageId: null,
      baseline: 1,
      baselineUserIds: ['u0'],
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 60_000,
      snapshot: async () => idle([user('u0'), assistant('old1'), assistant('old2')]),
      abort: async () => undefined,
    }),
    /no_message_id/,
  );
  assert.ok(clock.at() === 120_000);
});
