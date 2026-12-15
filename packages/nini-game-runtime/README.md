# `@nini/game-runtime`

Deterministic, pure-TypeScript runtime for the `nini.game/1` pack DSL described
in `~/skill-workstation/docs/nini/design/20261212-entertainment-platform.md`
(§2 架构, §3 DSL, §4.3 扩展, §7 安全).

Everything here is **data + pure functions**:

- no DOM / React / React Native / network / filesystem;
- no `Date.now()` / `Math.random()` / `eval` / `new Function`;
- no runtime dependencies (the only devDependency is `typescript`);
- the same seed + the same input sequence always produce the same state,
  narration and hash.

## Package layout

| file                 | responsibility                                                                          |
| -------------------- | --------------------------------------------------------------------------------------- |
| `src/types.ts`       | DSL types + `LIMITS` (the one place every limit lives)                                  |
| `src/validate.ts`    | structural + semantic pack validation, `validatePack` / `assertValidPack` / `PackError` |
| `src/answers.ts`     | closed whitelist subset of JSON Schema for `ask.schema`, `validateAnswer`               |
| `src/ops.ts`         | the 15 atoms + model-answer bindings (atomic plan/apply)                                |
| `src/predicates.ts`  | 11 predicates, `right_var`, `#alive:<team>`                                             |
| `src/engine.ts`      | `startRun` / `step` / `snapshotState` / `restoreState`                                  |
| `src/view.ts`        | `scope` projection (`projectView`) and visible choices                                  |
| `src/replay.ts`      | run logs, `hash_n = sha256(prev + canonical(turn))`, `playTurn` / `verifyRunLog`        |
| `src/hash.ts`        | pack / state / turn hashes                                                              |
| `src/canonical.ts`   | byte-stable canonical JSON + hand-rolled UTF-8                                          |
| `src/sha256.ts`      | SHA-256 in pure TS (no platform crypto)                                                 |
| `src/rng.ts`         | deterministic dice from `(seed, turn, counter)`                                         |
| `src/template.ts`    | `{{var}}` substitution only (no expressions)                                            |
| `scripts/*.test.mjs` | `node:test` suites (pack, ops, round/view, replay, security, packs behaviour)           |
| `fixtures/*.json`    | the two example packs from the design doc, verbatim                                     |

## Quick start

```ts
import { assertValidPack, startRun, step, projectView } from '@nini/game-runtime';

const pack = assertValidPack(JSON.parse(rawPackJson)); // throws PackError with `issues`
const start = startRun(pack, { seed: 42 });

let state = start.state;
let pending = start.pending; // {kind:'text'|'choice'|'auto'|'round'}

// The host calls the model (AgentPort) OUTSIDE the engine and passes the
// answer in. The engine never performs I/O.
const result = step(pack, state, {
  kind: 'text',
  text: userText,
  answer: { ok: true, data: modelJson },
});
state = result.state;
const viewerView = projectView(pack, state, { kind: 'public' });
```

### Input contract

| turn kind | `StepInput`                                             | notes                                                                                          |
| --------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `choice`  | `{ kind:'choice', id }`                                 | accepted on any turn kind when the scene also offers choices (the soup pack does exactly this) |
| `text`    | `{ kind:'text', text, answer? }`                        | `text` is truncated to `turn.max_chars`; `answer` is required iff `handler.kind === 'ask'`     |
| `auto`    | `{ kind:'auto', answer? }`                              | the host drives auto turns; an `ask` needs `answer`                                            |
| `round`   | `{ kind:'round', answers: Record<seatId, AskOutcome> }` | dead seats are skipped; a missing answer takes that seat's `on_error`                          |
| `timeout` | `{ kind:'timeout' }`                                    | the engine has no clock; the host decides when the timer fired                                 |

`AskOutcome` is `{ ok:true, data: unknown }` or `{ ok:false, error? }`. Invalid
answers take `ask.on_error`; with no `on_error` the turn simply continues
(never stalls). Bindings are planned atomically: one bad field applies none.

## Determinism

- `roll` derives each die from `sha256(seed, turn, counter)`; the counter is
  part of `GameState.rng` (i.e. part of the save snapshot and of the state hash).
- `step` never mutates its arguments. It returns a fresh state object; every
  write copies the previous value/array.
- `tally(mode)` tie-break is deterministic: declared seat order when the values
  are seat ids, otherwise numeric/lexicographic order.
- The engine never reads `pack.class`; all five game classes go through the
  same `step`.

## Replay / save

```ts
const { log } = createRunLog(pack, { seed: 42 });
const next = playTurn(pack, log, input); // does not mutate `log`
const check = verifyRunLog(pack, next.log); // chain + re-execution
const json = snapshotState(next.result.state); // save
const restored = restoreState(pack, json); // rejects a different pack hash
```

`verifyRunLog` first recomputes every link, then re-executes the recorded inputs
(model answers are embedded in `input`, so the model is never called again) and
compares state hashes and narration. The hash chain proves "the file was not
casually edited"; because SHA-256 is unkeyed, it is **not** a signature — the
re-execution is what catches a forger who recomputes the hashes.

## 原语表 (§3.3：15 个原子 + 11 个谓词)

包数据只能由这张表拼出来；表外的东西校验器一律拒绝（不是"没实现"，是"不允许"）。

| 原子 | 字段 | 语义 / 边界 |
| --- | --- | --- |
| `set` | `var, value` | 类型化写入；list 收数组字面量并按 `max_items` 截断 |
| `add` / `sub` | `var, by` | 仅 int；写入按 `[min, max]` 夹取并发出 `clamp` 事件 |
| `toggle` | `var` | **仅 bool**：取反；非 bool 是 no-op + `warn` |
| `push` | `var, value` | 仅 list：尾部追加（元素按 `of` 归一化）；满 `max_items` → no-op + `list-full` |
| `pop` | `var, [index]` | 仅 list：默认删末尾，`index` 支持负数；越界是 **静默 no-op + warn**，空列表直接 no-op |
| `tally` | `var, from, agg` | `sum/max/min/count/any/all/mode`；`mode` 平票按座位声明序或字典序 |
| `roll` | `var, dice{count,sides}, [modifier]` | 仅由 `(seed, turn, counter)` 派生，counter 进存档与状态哈希 |
| `goto` | `scene` | 每回合一次；重复是 no-op + `goto-budget` |
| `narrate` | `text` | 只做 `{{var}}` 替换（无表达式），单次渲染 ≤2000 字 |
| `reveal` | `from, to` | 跨 scope 复制变量，并发 `reveal` 事件 |
| `offer` | `option{id,label,when}` | 本回合选项，≤6/turn |
| `end` | `outcome, [reason]` | 立即停止当前 op 列表 |
| `kill` | `var` | 变量必须指向 seat；已死 / 未知座位是 no-op |
| `branch` | `if, then, else` | 嵌套深度 ≤3；`then` / `else` 共用 16 op 的回合预算 |

| 谓词 | 说明 |
| --- | --- |
| `eq` `ne` `lt` `lte` `gt` `gte` | 标量比较；`lt…gte` 只吃有限数字，类型不符 → `false` |
| `in` | 右操作数是数组时做成员判断；两边都是字符串时退化为「右包含左」 |
| `contains` | list 含元素 / 字符串含子串 |
| `empty` | 一元谓词：空串 / 空列表 / 未定义 → `true` |
| `starts_with` `ends_with` | **纯字符串前后缀**（无正则）；两侧都必须是 string，否则 `false` |

右操作数可以是字面量 `right`，也可以是 `right_var`（变量对变量）；左操作数
额外支持运行期派生的 `#alive:<team>` / `#alive:all`（int）。求值总是全函数：
类型不符或标识符缺失返回 `false`，不会抛异常。

接龙类（D）就用 `bind_input` + `starts_with` / `ends_with` 判定首尾字，不需要
每回合调一次模型裁判；状态类玩法（密室）用 `toggle` / `push` / `pop` 管开关与
背包。这五个原语在 `src/packs/` 里都有真实落点，`scripts/packs.test.mjs` 会断言
"没有任何内置包用到它" 这种回退不会悄悄发生。

## Pack limits (validated, not just documented)

`pack ≤256 KiB` (canonical JSON bytes) · scenes ≤200 · vars ≤40 · flatten ops per
turn ≤16 · branch depth ≤3 · seats ≤8 · choices ≤6 · offers/turn ≤6 · endings ≤12
· outcomes ≤12 · `ask.bind` ≤8 · JSON depth ≤20.

Rejected outright: unknown fields/ops, an `ask` inside `ops`, undeclared
variables, missing `goto` targets, regex/`pattern`/`anyOf`/`$ref` in answer
schemas, URL schemes, absolute paths, `../` traversal, control characters,
script tags, strings over their documented length.

## Pack author requirements: declare `requires_model` explicitly

Every pack — built-in or external — **must** set `requires_model` to an explicit
`true` or `false`:

- `true`: the pack has a model path (`ask` / model-bound answers);
- `false`: the pack is fully local (for example `idiom-chain` after T810).

Omitting the field is **not** a neutral default. Card/cost code treats
`requires_model === false` as the only "offline" signal (so an omitted field
behaves as "needs a model"), while the anti-drift tests pin the equivalence in
both directions with strict equality: `card.calls > 0 ⇔ requires_model === true`
and `card.offline ⇔ requires_model === false`. Those tests live in
`apps/web/scripts/entertainment.test.mjs` and
`apps/mobile/scripts/entertainment.test.mjs` (T880/T900). A pack that omits
`requires_model` therefore makes them fail — that is **deliberate**: it forces
an explicit statement and prevents a pack from claiming to be offline while
calling a model (or the reverse). Do not loosen the assertion to `!= false`;
declare the field in the pack instead. The runtime types/validator keep the
field optional so old fixtures still parse — this is a pack-author contract, not
a parse-time check.

## Design-doc differences (implementation decisions)

The doc is the source of truth; where it contradicts itself or the schema, the
implementation follows the doc's _intent_ and this list records the delta.

1. **`set` with an array literal.** §3.2 types `set.value` as scalar only, but
   the §3.6 werewolf example uses `{"op":"set","var":"votes","value":[]}`.
   Implementation: list variables accept an array literal (elements type-checked);
   scalars are still rejected for list vars and vice-versa.
2. **`empty` is unary.** §3.2's `oneOf` forces `right`/`right_var` on every
   predicate, but `empty` has no right operand. Implementation: `empty` takes
   neither (and rejects extra operands).
3. **Choices may live on the turn.** §3.2 puts `choices` on the scene, yet the
   §3.6 werewolf example declares `turn.choices`. Implementation: both are
   accepted and merged (deduped by id, `when` honoured).
4. **Ops may write hidden variables.** §3.3's "明确不在白名单里" line forbids
   writes to hidden variables, but the werewolf example writes `seer_result`
   (`seat:p3`) and `wolf_target` (`host`) via `set`/`tally`. Implementation:
   `scope` governs _visibility only_; `reveal` stays host/seat → public and
   one-way, and `reveal` never targets hidden variables.
5. **`round` / `auto` answers come from the caller.** The engine is pure, so it
   cannot call a model. `input.answers` / `input.answer` carry the already
   validated raw JSON; `pending` tells the host what to ask. This is the
   `AgentPort` boundary from §2.2.
6. **Timeouts are an explicit input.** No clock in the engine (page-hidden
   pause, backgrounding, etc. are host concerns): `{kind:'timeout'}` runs
   `scene.timeout.ops`.
7. **`turn.next`.** The field exists in the schema but has no stated semantics.
   Implemented as a fallback jump after `turn.then` when no op called `goto`.
8. **RNG derivation.** §3.3 says seed = `run.seed + turn`; implementation hashes
   `(seed, turn, counter)` so two rolls in one turn also differ. Same guarantee
   (same seed ⇒ same dice), stronger collision behaviour.
9. **Answer schemas are a whitelist, not full JSON Schema.** `pattern`,
   `format`, `$ref`, `anyOf`, `oneOf`, `allOf`, `not`, `if/then/else` are
   rejected because the design forbids regex/expressions (§3.3) and they are a
   ReDoS / type-confusion surface. Allowed: `type`, `properties`, `required`,
   `additionalProperties:false`, `enum`, `const`, length/min/max bounds, `items`.
10. **Per-turn op budget.** Beyond the per-array `maxItems:16`, one scene's
    worst-case ops (`on_enter` + `turn.then` + ask `then`/`on_error` + phase
    `after` + choices + timeout) must also be ≤16. This is the strict reading of
    "单回合总 op > 16 → 拒绝".
11. **Identifier safety.** `..` and path separators are rejected in identifiers
    (var/scene/bind paths), while free text additionally rejects URL schemes,
    absolute paths, backslashes, `<script` and control characters. This avoids
    rejecting legitimate Chinese narration that merely contains `/` or `...`.
12. **Ending ids vs outcomes.** `end` must name an outcome declared in
    `outcomes` (as the doc says). `endings[].id` may be absent from `outcomes`;
    the view then falls back to the ending id and `outcome.text` is unavailable.
13. **Empty aggregations.** Doc is silent: `sum`/`count` ⇒ 0, `any` ⇒ false,
    `all` ⇒ true, `max`/`min`/`mode` ⇒ no-op. All deterministic.
14. **`scene.final`** is treated as terminal (no turn required): the run
    finishes with the first matching ending, or with `reason:"final-scene"`.
15. **Seat visibility.** Spectators and other seats see names + alive state;
    `role`/`team` are only in the seat's own view (and host/judge), because team
    membership leaks the werewolf role.
16. **Safety nets.** A scene with no turn, a choice turn whose options are all
    filtered out, and a round with no living actors finish the run with a
    `reason` (`no-turn` / `no-choices` / `no-actors`) instead of hanging.

## Tests

```bash
pnpm -C packages/nini-game-runtime test
```

`tsc --noEmit` followed by five `node:test` suites (114 cases): every atom on
its normal and edge path, all predicates, round/phases/projection, determinism,
save/restore, hash-chain tampering (including recomputed hashes), a full
werewolf game to a real outcome, and a static scan proving the package has no
ambient APIs or runtime dependencies.
