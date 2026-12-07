/**
 * 「进行中」面板的两段数据拉取（2026-12-07）。
 *
 * 与 `sessions/running.ts` 分开的原因：本文件要复用 `sessions/jobs.ts` 与
 * `sessions/subagents.ts` 的容错解析（真 import），而 `running.ts` 保持零运行时
 * import 以便 node 测试直接加载。面板是唯一调用方，所以拉取留在这里。
 */

import type { ShellJobLike } from '../transcript/blocks';
import { parseJobs } from './jobs';
import { parseChildrenResponse, type SubagentChild } from './subagents';
import { sessionJobsPath, type RunningClient } from './running';

/** `GET /api/sessions/{id}/children` —— 面板子代理段（全量，不是内联样例）。 */
export async function fetchRunningChildren(
  client: RunningClient,
  sessionId: string,
): Promise<SubagentChild[]> {
  const raw = await client.transport.request<unknown>(
    'GET',
    `/api/sessions/${encodeURIComponent(sessionId)}/children`,
  );
  return parseChildrenResponse(raw);
}

/** `GET /api/shell/jobs?session=<id>` —— 面板任务段（与尾部行同一路由）。 */
export async function fetchSessionJobs(
  client: RunningClient,
  sessionId: string,
): Promise<ShellJobLike[]> {
  return parseJobs(await client.transport.request<unknown>('GET', sessionJobsPath(sessionId)));
}
