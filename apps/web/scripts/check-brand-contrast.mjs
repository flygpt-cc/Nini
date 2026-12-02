#!/usr/bin/env node
/**
 * 品牌对比度自检：直接读 `src/index.css` 的 `:root` token，按 WCAG 2.1
 * 相对亮度公式复算关键前景/背景组合，避免「改了 CSS 忘了对比度」。
 *
 *   node apps/web/scripts/check-brand-contrast.mjs
 *
 * 半透明底色（`rgb(r g b / a%)`）先按 alpha 合成到它的实际底面再参与计算。
 * 退出码 0 = 全部达到 BRAND.md §2 的门槛（正文 ≥ 7:1、次级 ≥ 4.5:1、
 * 图形 ≥ 3:1、按钮反色 ≥ 4.5:1）。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = path.join(HERE, '..', 'src', 'index.css');

const css = readFileSync(CSS, 'utf8');
const root = css.slice(css.indexOf(':root {'), css.indexOf('\n}', css.indexOf(':root {')));

const raw = new Map();
for (const line of root.split('\n')) {
  const match = /^\s*(--[\w-]+):\s*([^;]+);/.exec(line);
  if (match) raw.set(match[1], match[2].trim());
}

function parseColor(value) {
  const hex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(value);
  if (hex) {
    const body = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return [0, 2, 4].map((i) => parseInt(body.slice(i, i + 2), 16)).concat(1);
  }
  const rgb = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*([\d.]+)%\s*\)$/.exec(value);
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3], +rgb[4] / 100];
  return null;
}

function resolve(name, depth = 0) {
  const value = raw.get(name);
  if (!value) throw new Error(`未知 token：${name}`);
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  if (alias) {
    if (depth > 4) throw new Error(`别名循环：${name}`);
    return resolve(alias[1], depth + 1);
  }
  const color = parseColor(value);
  if (!color) throw new Error(`无法解析 ${name} = ${value}`);
  return color;
}

/** alpha 合成：fg over bg → 不透明 rgb。 */
function over(fg, bg) {
  const a = fg[3];
  if (a >= 1) return fg;
  return [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a))).concat(1);
}

const lin = (c) => {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const hex = (c) =>
  `#${c
    .slice(0, 3)
    .map((v) => Math.round(v).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`;

const t = (name) => resolve(name);
const surf = (name) => t(name);
const stacked = (fgName, baseName) => over(t(fgName), surf(baseName));

// [标签, 前景, 背景(已合成), 门槛]
const combos = [
  ['正文 on 页面底', t('--text'), surf('--bg'), 7],
  ['正文 on 卡片', t('--text'), surf('--bg-raised'), 7],
  ['正文 on 选中行', t('--text'), surf('--bg-selected'), 7],
  ['次级 on 页面底', t('--text-muted'), surf('--bg'), 4.5],
  ['次级 on 卡片', t('--text-muted'), surf('--bg-raised'), 4.5],
  ['次级 on 悬浮层', t('--text-muted'), surf('--bg-raised-2'), 4.5],
  ['次级 on 选中行', t('--text-muted'), surf('--bg-selected'), 4.5],
  ['次级 on 代码块', t('--text-muted'), surf('--bg-sunken'), 4.5],
  ['空闲状态点 faint on 卡片（图形，≥3）', t('--text-faint'), surf('--bg-raised'), 3],
  ['元信息 faint on 页面底（BRAND 下限：仅 ≥14px）', t('--text-faint'), surf('--bg'), 4],
  ['主按钮文字 #FFF on indigo', [255, 255, 255, 1], t('--indigo'), 4.5],
  ['链接 indigo-soft on 页面底', t('--indigo-soft'), surf('--bg'), 4.5],
  ['链接 indigo-soft on 选中行', t('--indigo-soft'), surf('--bg-selected'), 4.5],
  [
    '链接 indigo-soft on relay 徽标底',
    t('--indigo-soft'),
    stacked('--indigo-soft-bg', '--bg-raised'),
    4.5,
  ],
  ['成功 mint on 页面底', t('--mint'), surf('--bg'), 4.5],
  ['成功 mint on 卡片', t('--mint'), surf('--bg-raised'), 4.5],
  ['成功标签 on done 底', t('--mint'), stacked('--ok-soft', '--bg-raised-2'), 4.5],
  ['警告 amber on 页面底', t('--warn'), surf('--bg'), 4.5],
  ['警告 amber on warn 底', t('--warn'), stacked('--warn-soft', '--bg-raised'), 4.5],
  ['错误 #FF6B6B on 页面底', t('--err'), surf('--bg'), 4.5],
  ['错误 #FF6B6B on 卡片', t('--err'), surf('--bg-raised'), 4.5],
  ['错误标签 on err 底', t('--err'), stacked('--err-soft', '--bg-raised-2'), 4.5],
  ['indigo 图形 on 页面底（仅图形/大字号）', t('--indigo'), surf('--bg'), 3],
  ['indigo 运行点 on 卡片', t('--indigo'), surf('--bg-raised'), 3],
];

// diff 行：mint 12% / err 14% 底色叠在页面底上
const addBg = over([61, 220, 151, 0.12], surf('--bg'));
const delBg = over([255, 107, 107, 0.14], surf('--bg'));
combos.push(['diff +行 mint on add 底', t('--mint'), addBg, 4.5]);
combos.push(['diff -行 err on del 底', t('--err'), delBg, 4.5]);

let failed = 0;
const pad = (s, n) => String(s).padEnd(n);
for (const [label, fg, bg, need] of combos) {
  const value = ratio(fg, bg);
  const ok = value >= need;
  if (!ok) failed += 1;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${pad(label, 38)} ${value.toFixed(2).padStart(5)}:1` +
      `  (≥${need})  ${hex(fg)} on ${hex(over(bg, [0, 0, 0, 1]))}`,
  );
}
console.log('');
console.log(`对比度自检：${combos.length - failed}/${combos.length} 通过`);
process.exit(failed === 0 ? 0 : 1);
