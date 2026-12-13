#!/usr/bin/env node
/**
 * 浏览器脚本的截图落脚处（T864）。
 *
 * `apps/web/screenshots/` 里的 PNG 是**被 git 跟踪的可视基线**（评审时能直接看），
 * 但任何脚本默认都往那儿写 —— 随手跑一次 `e2e-responsive.mjs` 就覆盖 11 张，
 * `git status` 立刻一片 `M`，`git worktree remove` 因此拒绝清理（T861 实测 6 个
 * worktree 卡在这里）。所以默认不再写仓库：
 *
 *   默认            → `os.tmpdir()/nini-web-screenshots/…`（不是仓库，git 看不见）
 *   --update-baseline → `apps/web/screenshots/…`（显式刷新基线，此时才允许脏）
 *   SCREENSHOT_BASELINE=1 → 同上（CI / 脚本里刷基线用）
 *   SCREENSHOT_DIR=<路径>  → 指定别处（收集产物用；优先级最高）
 *
 * 用法（保持原有的目录结构，第二个参数起就是 `screenshots/` 下面的相对路径）：
 *
 *   const OUT = screenshots(WEB_DIR);                 // 目录
 *   const OUT = screenshots(WEB_DIR, 't717');         // 子目录
 *   const OUT = screenshots(WEB_DIR, 'one-shot.png'); // 单个文件
 *
 * 第一次解析时会打印一行真实目录，免得日志里那句硬编码的 `screenshots/xxx.png`
 * 让人以为图又写进仓库了。
 */

import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 显式刷新基线的命令行开关。 */
const BASELINE_ARG = '--update-baseline';

/** 进程内已经宣告过的目录（每条脚本只打印一次，不刷屏）。 */
let announced = '';

/** 这一跑是否要求写回仓库基线（`--update-baseline` 或 `SCREENSHOT_BASELINE=1`）。 */
export function screenshotBaselineRequested(argv = process.argv) {
  const env = (process.env.SCREENSHOT_BASELINE ?? '').trim().toLowerCase();
  return argv.includes(BASELINE_ARG) || ['1', 'true', 'yes'].includes(env);
}

/** 解析基目录：`SCREENSHOT_DIR` > 显式基线 > 系统临时目录。 */
export function screenshotBaseDir(webDir) {
  const override = (process.env.SCREENSHOT_DIR ?? '').trim();
  if (override) return path.resolve(override);
  if (screenshotBaselineRequested()) return path.join(webDir, 'screenshots');
  return path.join(os.tmpdir(), 'nini-web-screenshots');
}

/** `screenshots(WEB_DIR, ...相对路径)` —— 目录或文件名都行。
 *
 * 第一次解析时顺手把基目录建好：临时目录一开始并不存在，而脚本里「把文件直接
 * 写在基目录下」的地方（`e2e-scroll.mjs`、`capture-policy-summary.mjs`）没有
 * 自己的 `mkdir`。子目录仍由各脚本自己 `mkdir(OUT)`。 */
export function screenshots(webDir, ...segments) {
  const base = screenshotBaseDir(webDir);
  if (base !== announced) {
    announced = base;
    mkdirSync(base, { recursive: true });
    const isBaseline = path.resolve(base) === path.resolve(path.join(webDir, 'screenshots'));
    const how = (process.env.SCREENSHOT_DIR ?? '').trim()
      ? '（SCREENSHOT_DIR 指定）'
      : isBaseline
        ? '（写回仓库基线：只有显式刷新时才该这样）'
        : '（临时目录；要写回 apps/web/screenshots 请加 --update-baseline 或 SCREENSHOT_BASELINE=1）';
    process.stdout.write(`· 截图输出：${base}${how}\n`);
  }
  return path.join(base, ...segments);
}
