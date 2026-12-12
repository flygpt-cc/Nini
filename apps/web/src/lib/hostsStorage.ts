/**
 * T686 — 多主机清单的**存储键与计数**，单独成模块只为「boot 不许拽 `hosts.ts`」。
 *
 * 两个消费者，两档代价：
 *
 *   - `hosts.ts`（按需 chunk）用这里的键与 `hostsStorageKey()` 读写信封；
 *   - 侧栏（boot 内）只需要「清单里有几台」，用 `countStoredHosts()` 数一次
 *     JSON —— 不 import `hosts.ts`，所以入口永远不会把注册表模块拽进 boot
 *     （ADR §6.1 M-3 / `scripts/check-hosts-boot-budget.mjs` #7a/#7b）。
 *
 * `countStoredHosts` 与 `hosts.ts::loadHosts` 的**唯一**差别：缺秘密（`persist`
 * 那张表里没有该 hostId）的条目在这里仍然计数。理由：侧栏入口只是一个入口，
 * 先出现、点进去由 `/search` 页按 `loadHosts` 丢弃并提示一次；反过来（按缺秘密
 * 过滤）要在这里复制一遍「persist → 哪张表」的规则，复制一份安全规则比少一次
 * 点击更危险。本函数**只读**，不写键、不探测、不碰任何秘密值。
 */

import { currentWindowMode, type WindowMode } from './mode';

export const HOSTS_STORAGE_KEY = 'nini.web.hosts';
export const HOSTS_CLIENT_STORAGE_KEY = 'nini.web.hosts.client';
export const HOSTS_BACKUP_SUFFIX = '.bak';
export const HOST_SECRETS_KEY = 'nini.web.hostSecrets';

/** 与 `mode.ts` 的窗口切分一致：host 窗口 / client 窗口各一张清单。 */
export function hostsStorageKey(mode: WindowMode | null): string {
  return mode === 'client' ? HOSTS_CLIENT_STORAGE_KEY : HOSTS_STORAGE_KEY;
}

/** 本窗口该读的那张清单键（浏览器里 `currentWindowMode()` 可能是 null）。 */
export function currentHostsStorageKey(): string {
  return hostsStorageKey(currentWindowMode());
}

/** 单条信封的形状判定（与 `hosts.ts::parseStoredEntry` 的必要字段同一套）。 */
function looksLikeHost(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.hostId !== 'string' || record.hostId.length === 0) return false;
  if (typeof record.userId !== 'string' || record.userId.length === 0) return false;
  const config = record.config;
  if (!config || typeof config !== 'object') return false;
  const mode = (config as Record<string, unknown>).mode;
  return mode === 'direct' || mode === 'relay';
}

/**
 * 信封里的条目数（坏 JSON / 未知 `v` / 非数组 ⇒ 0）。
 * 供侧栏判断「≥2 台才显示入口」；不读秘密表、不看 probe。
 */
export function countStoredHosts(raw: string | null): number {
  if (!raw) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1 || !Array.isArray(record.hosts)) return 0;
  return record.hosts.filter(looksLikeHost).length;
}
