/**
 * T818 / T842 — 「新建会话」入口的唯一能力位判定（web 端入口薄封装）。
 *
 * 用户要求（原话）：「新建入口：显示条件用 `sessions.create`（不是 `sessions.list`）」。
 * 这条规则只回答一个问题 —— 现在能不能建会话 —— 所以它只有一处实现，侧栏的
 * `+`、「＋ 新建会话」空态、空会话页的启动行和 `/new` 命令都读它。
 *
 * T842 起判定本体在 `apps/mobile/src/sessions/effective-policy.ts`（web 通过
 * workspace 相对路径引用，与 `lib/entertainment/shared.ts` 同一个先例）：两端
 * 共用同一份优先级，不各写一套。
 *
 * 优先级（契约 §48.4）：
 *
 *   1. `/api/info.effective` 存在 → 以它的 `capabilities`（只含 allow）为准；
 *   2. 没有 `effective`（老 daemon）→ 旧推断链：能力位有该位 → 允许；有策略哨兵
 *      `info.read` 却没有该位 → deny；relay + `guest.policy` → 契约 §43.3 默认值；
 *   3. 其余 → 旧行为允许，真正的拒绝由服务端 403 兜底。
 *
 * `sessions.list` 与它无关：能看列表不等于能建会话。这条注释就是那次
 * 「用错能力位」的回归钉子。
 *
 * Pure + dependency-free（除 i18n 纯函数）so the node tests can import it directly.
 */

import { t } from './i18n';
import {
  CREATE_CAPABILITY,
  POLICY_SNAPSHOT_CAPABILITY as SNAPSHOT_CAPABILITY,
  capabilityAllowed,
  effectiveSourceOf,
  type PolicyTransport,
} from '../../../mobile/src/sessions/effective-policy';

/** `/api/info.capabilities` entry that grants 「新建会话」. */
export const SESSION_CREATE_CAPABILITY = CREATE_CAPABILITY;

/**
 * §43 policy-snapshot sentinel: always `allow`, so its presence proves the
 * capabilities array is an **effective policy snapshot** rather than the old
 * feature list (which never carried `info.read`).
 */
export const POLICY_SNAPSHOT_CAPABILITY = SNAPSHOT_CAPABILITY;

/** Does this daemon publish an effective §43 policy snapshot? */
export function hasPolicySnapshot(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(POLICY_SNAPSHOT_CAPABILITY);
}

/**
 * May this client create a session? See the priority list in the header.
 *
 * `effective` is the T834 `/api/info.effective` snapshot (absent on an old
 * daemon); `transport` is `connectionMode` (`direct` / `relay`) and only feeds
 * the pre-T834 compatibility chain.
 *
 * `false` is a hard UI answer: the entries are **not rendered** (no button that
 * only reveals a 403 after a click). The store re-checks it before `POST`, so a
 * stale command path cannot leak a request either.
 */
export function canCreateSession(
  capabilities: unknown,
  effective?: unknown,
  transport?: PolicyTransport,
): boolean {
  return capabilityAllowed({ capabilities, effective, transport }, CREATE_CAPABILITY);
}

/**
 * Readable copy for `/api/info.effective.source` (`host` / `code` / `user` /
 * `default`), or `null` when the daemon sent no valid snapshot. Diagnostic
 * only: the decision never depends on it (contract §48.4).
 */
export function effectiveSourceNote(effective: unknown): string | null {
  const source = effectiveSourceOf(effective);
  if (!source) return null;
  return t(`policy.source.${source}`);
}
