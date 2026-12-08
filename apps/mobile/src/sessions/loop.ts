/**
 * `/loop` 托管模式 — 手机端的纯规则层（设计 §5 / §6.1）。
 *
 * 与 Web 端同一套语义，`scripts/loop-ui.test.mjs` 用 `tsc` 编译本文件后直接
 * 钉住：
 *
 *   1. `loop` 能力位缺失 ⇒ 入口 / chip 都不渲染（老 daemon 不假装支持）；
 *   2. 启动必须勾风险；未勾选 ⇒ 0 次 POST；
 *   3. 停止必须二次确认，确认后恰好一次 `DELETE`；
 *   4. 转录分隔按 `loop.round` 锚到 assistant 块前，**不生成用户消息**。
 *
 * 手机不新增键位：一切从 composer meta 行的小 chip 打开 sheet。
 */

import { t } from '../i18n';

export const LOOP_CAPABILITY = 'loop';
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

export interface LoopRound {
  round: number;
  phase?: LoopPhase | string;
  turn?: string | null;
  message?: string | null;
  wall_s?: number;
}

export interface LoopCheck {
  id?: string;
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
  last_reason?: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function integer(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : fallback;
}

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

export function parseLoopState(raw: unknown): LoopState | null {
  const body = record(raw);
  const loop = body.loop ?? raw;
  if (!loop || typeof loop !== 'object' || Array.isArray(loop)) return null;
  const row = record(loop);
  const budgets = record(row.budgets);
  const spent = record(row.spent);
  const session = typeof row.session === 'string' ? row.session : '';
  const status = statusOf(row.status);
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
    rounds: Array.isArray(row.rounds)
      ? row.rounds.filter((item): item is LoopRound => Boolean(item) && typeof item === 'object')
      : [],
    checks: Array.isArray(row.checks)
      ? row.checks.filter((item): item is LoopCheck => Boolean(item) && typeof item === 'object')
      : [],
    ...(typeof row.last_reason === 'string' ? { last_reason: row.last_reason } : {}),
  };
}

export function phaseLabel(phase: LoopPhase): string {
  return phase === 'converge' ? '1→100' : '0→1';
}

/** 宽：`⏳ 3/30 · 0→1`；窄：`⏳ 3/30`。 */
export function loopChipText(state: LoopState, options: { narrow?: boolean } = {}): string {
  const max = Math.max(1, state.budgets.rounds || 1);
  const round = Math.max(0, Math.min(state.round, max));
  const head = `⏳ ${round}/${max}`;
  return options.narrow ? head : `${head} · ${phaseLabel(state.phase)}`;
}

export function loopEntryVisible(capabilities: readonly string[] | null | undefined): boolean {
  return hasLoopCapability(capabilities);
}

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

/** `acknowledged !== true` ⇒ `null`，请求根本不存在。 */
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

export function planLoopAction(
  sessionId: string,
  action: 'pause' | 'resume' | 'done',
): LoopRequest | null {
  const path = loopPath(sessionId);
  return path ? { method: 'PATCH', path, body: { action } } : null;
}

export function planLoopStop(sessionId: string): LoopRequest | null {
  const path = loopPath(sessionId);
  return path ? { method: 'DELETE', path } : null;
}

export interface LoopClient {
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
}

/** 先问，再发 **恰好一次** `DELETE`；答案是否定则 0 次。 */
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

export async function startLoop(
  client: LoopClient,
  sessionId: string,
  goal: string,
  acknowledged: boolean,
): Promise<{ ok: boolean; sent: boolean; loop: LoopState | null }> {
  const plan = planLoopStart(sessionId, goal, acknowledged);
  if (!plan) return { ok: false, sent: false, loop: null };
  const raw = await client.request(plan.method, plan.path, plan.body);
  return { ok: true, sent: true, loop: parseLoopState(raw) };
}

/* --------------------------------------------------------- transcript rows */

export interface LoopDivider {
  messageId: string | null;
  text: string;
  key: string;
}

/** Anything the phone's list can render: a transcript block or a loop divider. */
export interface LoopDividerBlock {
  kind: 'loop-divider';
  key: string;
  text: string;
}

function roundMessageId(round: LoopRound): string | null {
  for (const candidate of [round.message, round.turn]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return null;
}

export function loopRoundDividers(state: LoopState | null): LoopDivider[] {
  if (!state) return [];
  const out: LoopDivider[] = [];
  for (const round of state.rounds) {
    const ordinal = integer(round.round);
    if (ordinal <= 0) continue;
    const parts = [`第 ${ordinal} 轮`, phaseLabel(phaseOf(round.phase ?? state.phase))];
    const seconds = integer(round.wall_s);
    if (seconds > 0) parts.push(`${seconds}s`);
    out.push({
      messageId: roundMessageId(round),
      text: parts.join(' · '),
      key: `loop-round-${ordinal}`,
    });
  }
  return out;
}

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
    default:
      return reason || '已停止';
  }
}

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

/**
 * Insert the round dividers into the phone's row list (chronological order,
 * before the block that owns the round's message). The finish line stays last.
 * Dividers are rows of their own — never a message with a `role`.
 */
export function injectLoopDividers<T extends { kind: string; key: string; id?: string; ids?: string[] }>(
  blocks: readonly T[],
  state: LoopState | null,
): Array<T | LoopDividerBlock> {
  const byMessage = new Map<string, LoopDivider>();
  for (const divider of loopRoundDividers(state)) {
    if (divider.messageId) byMessage.set(divider.messageId, divider);
  }
  const out: Array<T | LoopDividerBlock> = [];
  for (const block of blocks) {
    const head =
      block.kind === 'run' && Array.isArray(block.ids)
        ? block.ids[0]
        : block.kind === 'message'
          ? block.id
          : undefined;
    const divider = head ? byMessage.get(head) : undefined;
    if (divider) {
      out.push({ kind: 'loop-divider', key: divider.key, text: divider.text });
    }
    out.push(block);
  }
  const finish = loopFinishDivider(state);
  if (finish) out.push({ kind: 'loop-divider', key: finish.key, text: finish.text });
  return out;
}

export interface LoopSheetModel {
  title: string;
  phase: string;
  round: string;
  spent: string;
  checks: string;
  reason: string;
  actions: Array<'pause' | 'resume' | 'stop'>;
}

export function loopSheetModel(state: LoopState): LoopSheetModel {
  const elapsed = integer(state.spent.elapsed_ms) / 1000;
  const elapsedLabel = elapsed >= 60 ? `${Math.round(elapsed / 60)}min` : `${Math.round(elapsed)}s`;
  const max = Math.max(1, state.budgets.rounds || 1);
  const actions: LoopSheetModel['actions'] = [];
  if (state.status === 'running') actions.push('pause', 'stop');
  if (state.status === 'paused') actions.push('resume', 'stop');
  return {
    title: t('mobile.loop.sheet.title'),
    phase: `${phaseLabel(state.phase)} · ${state.phase}`,
    round: t('mobile.loop.sheet.round', { round: state.round, max }),
    spent: t('mobile.loop.sheet.spent', {
      rounds: state.spent.rounds,
      noProgress: state.spent.no_progress ?? 0,
      elapsed: elapsedLabel,
    }),
    checks:
      state.checks.length > 0
        ? t('mobile.loop.sheet.checks', {
            passed: state.checks.filter((check) => check.state === 'pass').length,
            total: state.checks.length,
          })
        : '—',
    reason: state.last_reason || '—',
    actions,
  };
}

export function legacyLoopNotice(): string {
  return t('mobile.loop.legacy');
}

/**
 * Fold one `loop.*` frame into the cached state (incremental, never a full
 * replace). Full state arrives from `GET` / `POST` / `PATCH`; events only move
 * the counters and the round list the transcript divider needs.
 */
export function applyLoopEvent(
  current: LoopState | null,
  type: string,
  data: unknown,
): LoopState | null {
  const row = record(data);
  const full = parseLoopState(row.loop ?? row.state ?? null);
  if (full) return full;
  if (!current) return null;
  if (type === 'loop.started') {
    return {
      ...current,
      goal: typeof row.goal === 'string' ? row.goal : current.goal,
      status: 'running',
    };
  }
  if (type === 'loop.round') {
    const ordinal = integer(row.round);
    if (ordinal <= 0) return current;
    const message =
      typeof row.message === 'string'
        ? row.message
        : typeof row.message_id === 'string'
          ? row.message_id
          : null;
    const turn = typeof row.turn === 'string' ? row.turn : null;
    const nextRound: LoopRound = {
      round: ordinal,
      ...(typeof row.phase === 'string' ? { phase: row.phase } : {}),
      ...(message ? { message } : {}),
      ...(turn ? { turn } : {}),
      ...(row.wall_s !== undefined ? { wall_s: integer(row.wall_s) } : {}),
    };
    return {
      ...current,
      round: ordinal,
      phase: phaseOf(row.phase ?? current.phase),
      rounds: [...current.rounds.filter((item) => item.round !== ordinal), nextRound].sort(
        (a, b) => a.round - b.round,
      ),
    };
  }
  if (type === 'loop.phase') {
    return { ...current, phase: phaseOf(row.phase) };
  }
  if (type === 'loop.paused') return { ...current, status: 'paused' };
  if (type === 'loop.stopped') return { ...current, status: 'stopped' };
  if (type === 'loop.finished') {
    const reason = typeof row.reason === 'string' ? row.reason : undefined;
    return {
      ...current,
      status: reason === 'done' || row.done === true ? 'done' : 'stopped',
      ...(reason ? { last_reason: reason } : {}),
    };
  }
  return current;
}
