/**
 * `/loop` 托管模式 — 控制台的纯规则层（设计 §5 / §6.1）。
 *
 * 这一层不碰 React，也不碰网络：`scripts/loop-ui.test.mjs` 用 `tsc` 编译它，
 * 直接钉住三端必须一致的语义：
 *
 *   1. `loop` 能力位缺失 ⇒ 入口与 chip **都不渲染**（老 daemon 不假装支持）；
 *   2. 启动必须带 `acknowledged: true`；没勾风险就不发请求；
 *   3. chip 文案只由 `round / budgets.rounds / phase` 决定，窄屏只留 `⏳ N/M`；
 *   4. 停止必须二次确认，确认后恰好一次 `DELETE`；
 *   5. 转录分隔线按 `loop.round` 插在 assistant 消息前，**不生成用户气泡**
 *      （synthetic prompt 不可显示成用户消息）。
 *
 * 状态结构按服务端契约（另一条分支实现，最终一致）：
 *
 *   state = {session, goal, phase, round, status, budgets, spent,
 *            rounds, checks, started_at, last_reason, last_summary}
 */

import { t } from './i18n';

/** `/api/info.capabilities` 里的托管能力位。 */
export const LOOP_CAPABILITY = 'loop';
/** 审计子能力（缺位时 sheet 不显示「看审计」）。 */
export const LOOP_AUDIT_CAPABILITY = 'loop.audit';

export type LoopPhase = 'explore' | 'converge';
export type LoopStatus = 'running' | 'paused' | 'stopped' | 'done';

export interface LoopBudgets {
  rounds: number;
  tokens?: number;
  wall_s?: number;
}

export interface LoopSpent {
  rounds: number;
  no_progress?: number;
  elapsed_ms?: number;
}

/** One recorded round (`loop_rounds`). `turn`/`message` names its last message. */
export interface LoopRound {
  round: number;
  phase?: LoopPhase | string;
  turn?: string | null;
  message?: string | null;
  checks_passed?: number;
  checks_total?: number;
  capability_delta?: number;
  wall_s?: number;
  decision?: string;
}

export interface LoopCheck {
  id?: string;
  cmd?: string;
  state?: string;
}

export interface LoopState {
  session: string;
  goal: string;
  phase: LoopPhase;
  round: number;
  status: LoopStatus;
  budgets: LoopBudgets;
  spent: LoopSpent;
  rounds: LoopRound[];
  checks: LoopCheck[];
  started_at?: string;
  last_reason?: string;
  last_summary?: string;
}

const EMPTY_ROUNDS: LoopRound[] = [];

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function integer(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : fallback;
}

/** The capability list may be absent on an older daemon — never assume support. */
export function hasLoopCapability(capabilities: readonly string[] | null | undefined): boolean {
  return Array.isArray(capabilities) && capabilities.includes(LOOP_CAPABILITY);
}

export function hasLoopAuditCapability(
  capabilities: readonly string[] | null | undefined,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(LOOP_AUDIT_CAPABILITY);
}

function phaseOf(value: unknown): LoopPhase {
  return value === 'converge' ? 'converge' : 'explore';
}

function statusOf(value: unknown): LoopStatus {
  return value === 'paused' || value === 'stopped' || value === 'done' ? value : 'running';
}

/** `null` for "no loop yet" / malformed — the chip simply does not render. */
export function parseLoopState(raw: unknown): LoopState | null {
  const body = record(raw);
  const loop = body.loop ?? raw;
  if (!loop || typeof loop !== 'object' || Array.isArray(loop)) return null;
  const row = record(loop);
  const budgets = record(row.budgets);
  const spent = record(row.spent);
  const roundsRaw = Array.isArray(row.rounds) ? row.rounds : EMPTY_ROUNDS;
  const checksRaw = Array.isArray(row.checks) ? row.checks : [];
  const session = typeof row.session === 'string' ? row.session : '';
  const status = statusOf(row.status);
  // `{loop: null}` is the one shape that means "nothing is running".
  if (!session && !row.goal && status === 'running' && !row.started_at) return null;
  return {
    session,
    goal: typeof row.goal === 'string' ? row.goal : '',
    phase: phaseOf(row.phase),
    round: integer(row.round),
    status,
    budgets: {
      rounds: integer(budgets.rounds, 30),
      ...(budgets.tokens !== undefined ? { tokens: integer(budgets.tokens) } : {}),
      ...(budgets.wall_s !== undefined ? { wall_s: integer(budgets.wall_s) } : {}),
    },
    spent: {
      rounds: integer(spent.rounds),
      ...(spent.no_progress !== undefined
        ? { no_progress: integer(spent.no_progress) }
        : {}),
      ...(spent.elapsed_ms !== undefined ? { elapsed_ms: integer(spent.elapsed_ms) } : {}),
    },
    rounds: roundsRaw.filter((item): item is LoopRound => Boolean(item) && typeof item === 'object'),
    checks: checksRaw.filter((item): item is LoopCheck => Boolean(item) && typeof item === 'object'),
    ...(typeof row.started_at === 'string' ? { started_at: row.started_at } : {}),
    ...(typeof row.last_reason === 'string' ? { last_reason: row.last_reason } : {}),
    ...(typeof row.last_summary === 'string' ? { last_summary: row.last_summary } : {}),
  };
}

/** `explore` renders `0→1`, `converge` renders `1→100` (design §2.2 / §5). */
export function phaseLabel(phase: LoopPhase): string {
  return phase === 'converge' ? '1→100' : '0→1';
}

/**
 * The chip text. Wide: `⏳ 3/30 · 0→1`. Narrow: `⏳ 3/30`.
 *
 * `round` is the round *about to run* (the daemon reports the next ordinal),
 * `budgets.rounds` the cap; both are clamped so a broken payload cannot render
 * `3/0` or a 40-cell chip.
 */
export function loopChipText(state: LoopState, options: { narrow?: boolean } = {}): string {
  const max = Math.max(1, state.budgets.rounds || 1);
  const round = Math.max(0, Math.min(state.round, max));
  const head = `⏳ ${round}/${max}`;
  return options.narrow ? head : `${head} · ${phaseLabel(state.phase)}`;
}

/** Entry is shown only on a daemon that advertises `loop`. */
export function loopEntryVisible(capabilities: readonly string[] | null | undefined): boolean {
  return hasLoopCapability(capabilities);
}

/** An active loop is the only state that paints the chip. */
export function loopChipVisible(state: LoopState | null): state is LoopState {
  return Boolean(state) && (state!.status === 'running' || state!.status === 'paused');
}

export interface LoopRequest {
  method: 'POST' | 'PATCH' | 'DELETE' | 'GET';
  path: string;
  body?: unknown;
}

function loopPath(sessionId: string, suffix = ''): string | null {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return null;
  return `/api/sessions/${encodeURIComponent(id)}/loop${suffix}`;
}

/**
 * `POST /api/sessions/{id}/loop`. Returns `null` when the user has not ticked
 * the risk box (or the goal is empty) — a null plan is never sent, so "未勾选"
 * is enforced by construction rather than by a disabled button.
 */
export function planLoopStart(
  sessionId: string,
  goal: string,
  acknowledged: boolean,
): LoopRequest | null {
  const text = typeof goal === 'string' ? goal.trim() : '';
  const path = loopPath(sessionId);
  if (!path || !text || acknowledged !== true) return null;
  return { method: 'POST', path, body: { goal: text, acknowledged: true } };
}

/** `PATCH …/loop {action}`. `budget` carries the widened caps. */
export function planLoopAction(
  sessionId: string,
  action: 'pause' | 'resume' | 'done',
): LoopRequest | null {
  const path = loopPath(sessionId);
  if (!path) return null;
  return { method: 'PATCH', path, body: { action } };
}

/** `DELETE …/loop`. Never sent before the second confirmation. */
export function planLoopStop(sessionId: string): LoopRequest | null {
  const path = loopPath(sessionId);
  if (!path) return null;
  return { method: 'DELETE', path };
}

/** `GET …/loop/audit?last=N&round=R`. */
export function planLoopAudit(
  sessionId: string,
  options: { last?: number; round?: number } = {},
): LoopRequest | null {
  const path = loopPath(sessionId, '/audit');
  if (!path) return null;
  const params = new URLSearchParams();
  if (options.last !== undefined) params.set('last', String(options.last));
  if (options.round !== undefined) params.set('round', String(options.round));
  const suffix = params.toString();
  return { method: 'GET', path: suffix ? `${path}?${suffix}` : path };
}

export interface LoopClient {
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
}

/**
 * The stop flow: ask, then send **exactly one** `DELETE` on yes.
 *
 * The confirmation is a callback so the dialog owns its own copy; a `false`
 * answer (or a thrown dialog) never reaches the transport.
 */
export async function stopLoop(
  client: LoopClient,
  sessionId: string,
  confirm: () => boolean | Promise<boolean>,
): Promise<{ ok: boolean; sent: boolean }> {
  const plan = planLoopStop(sessionId);
  if (!plan) return { ok: false, sent: false };
  const yes = await confirm();
  if (!yes) return { ok: false, sent: false };
  await client.request(plan.method, plan.path, plan.body);
  return { ok: true, sent: true };
}

/** Start flow used by the dialog: no plan ⇒ zero requests. */
export async function startLoop(
  client: LoopClient,
  sessionId: string,
  goal: string,
  acknowledged: boolean,
): Promise<{ ok: boolean; sent: boolean; loop: LoopState | null }> {
  const plan = planLoopStart(sessionId, goal, acknowledged);
  if (!plan) return { ok: false, sent: false, loop: null };
  const raw = await client.request(plan.method, plan.path, plan.body);
  const state = parseLoopState(raw);
  return { ok: true, sent: true, loop: state };
}

/* ------------------------------------------------------- transcript dividers */

export interface LoopDivider {
  /** The assistant message this divider sits **before**; `null` = tail. */
  messageId: string | null;
  text: string;
  key: string;
}

function roundMessageId(round: LoopRound): string | null {
  for (const candidate of [round.message, round.turn]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return null;
}

function wallLabel(round: LoopRound): string {
  const seconds = integer(round.wall_s);
  return seconds > 0 ? `${seconds}s` : '';
}

/**
 * One divider per completed round: `第 3 轮 · 0→1 · 12s`.
 *
 * Only rounds that name a message id can be anchored; a round without one is
 * still *counted* but placed at the tail rather than guessed onto a random row.
 * No entry ever carries a user role — the synthetic prompt must not appear as
 * a user bubble (design §5).
 */
export function loopRoundDividers(state: LoopState | null): LoopDivider[] {
  if (!state) return [];
  const out: LoopDivider[] = [];
  for (const round of state.rounds) {
    const ordinal = integer(round.round);
    if (ordinal <= 0) continue;
    const parts = [`第 ${ordinal} 轮`, phaseLabel(phaseOf(round.phase ?? state.phase))];
    const wall = wallLabel(round);
    if (wall) parts.push(wall);
    out.push({
      messageId: roundMessageId(round),
      text: parts.join(' · '),
      key: `loop-round-${ordinal}`,
    });
  }
  return out;
}

/** `loop.finished.reason` → the sentence after 「已停 · 」. */
export function stopReasonLabel(reason: string | undefined): string {
  switch (reason) {
    case 'no_progress':
      return '连续 3 轮无进展';
    case 'repeat_failure':
      return '重复失败';
    case 'budget_rounds':
      return '轮次预算用尽';
    case 'budget_tokens':
      return 'token 预算用尽';
    case 'budget_wall':
      return '时间预算用尽';
    case 'no_criteria':
      return '没有可执行的验收项';
    case 'interrupted':
      return '被中断';
    case 'error':
      return '运行出错';
    case 'stopped':
      return '已停止';
    default:
      return reason ? reason : '已停止';
  }
}

/** The one closing line: `已收工 · 7/7` or `已停 · 连续 3 轮无进展`. */
export function loopFinishDivider(state: LoopState | null): LoopDivider | null {
  if (!state || (state.status !== 'done' && state.status !== 'stopped')) return null;
  if (state.status === 'done') {
    const total = state.checks.length;
    const passed = state.checks.filter((check) => check.state === 'pass').length;
    return {
      messageId: null,
      text: total > 0 ? `已收工 · ${passed}/${total}` : '已收工',
      key: 'loop-finished',
    };
  }
  return {
    messageId: null,
    text: `已停 · ${stopReasonLabel(state.last_reason)}`,
    key: 'loop-finished',
  };
}

/** The sheet's own model: everything the design asks the panel to show. */
export interface LoopSheetModel {
  title: string;
  phase: string;
  round: string;
  spent: string;
  reason: string;
  checks: string;
  actions: Array<'pause' | 'resume' | 'stop' | 'audit'>;
}

export function loopSheetModel(
  state: LoopState,
  options: { audit?: boolean } = {},
): LoopSheetModel {
  const elapsed = integer(state.spent.elapsed_ms) / 1000;
  const elapsedLabel = elapsed >= 60 ? `${Math.round(elapsed / 60)}min` : `${Math.round(elapsed)}s`;
  const max = Math.max(1, state.budgets.rounds || 1);
  const actions: LoopSheetModel['actions'] = [];
  if (state.status === 'running') actions.push('pause', 'stop');
  if (state.status === 'paused') actions.push('resume', 'stop');
  if (options.audit) actions.push('audit');
  return {
    title: t('loop.sheet.title'),
    phase: `${phaseLabel(state.phase)} · ${state.phase}`,
    round: t('loop.sheet.round', { round: state.round, max }),
    spent: t('loop.sheet.spent', {
      rounds: state.spent.rounds,
      noProgress: state.spent.no_progress ?? 0,
      elapsed: elapsedLabel,
    }),
    reason: state.last_reason || state.last_summary || '—',
    checks:
      state.checks.length > 0
        ? t('loop.sheet.checks', {
            passed: state.checks.filter((check) => check.state === 'pass').length,
            total: state.checks.length,
          })
        : t('loop.sheet.noChecks'),
    actions,
  };
}

/** 老 daemon：`/loop` 不发请求，降级成一句普通消息并说明原因（§6.3）。 */
export function legacyLoopNotice(): string {
  return t('loop.legacy');
}

/** `/loop` 输入的本地解析：`status` 等子命令永不误判成 goal。 */
export function parseLoopInput(text: string): { action: string; rest: string } {
  const body = typeof text === 'string' ? text.trim() : '';
  const without = body.startsWith('/loop') ? body.slice(5).trim() : body;
  const [head, ...tail] = without.split(/\s+/);
  return { action: head || 'start', rest: tail.join(' ') };
}
