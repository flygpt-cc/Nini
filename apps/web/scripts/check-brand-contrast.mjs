#!/usr/bin/env node
/**
 * 品牌对比度自检：直接读 `src/index.css` 的两套 token，按 WCAG 2.1 相对亮度
 * 公式复算关键前景/背景组合，避免「改了 CSS 忘了对比度」。
 *
 *   node apps/web/scripts/check-brand-contrast.mjs
 *
 * 两套主题都要过：
 *   - `:root`                    深色（纯黑 + 冷白，2026-12-02 品牌）
 *   - `:root[data-theme='light']` 浅色（纸，2026-12-03）
 *
 * 门槛：正文 ≥ 7:1、次级 ≥ 4.5:1、图形（状态点 / 竖条 / 焦点环 / 极弱元信息）
 * ≥ 3:1、主按钮反色字 ≥ 4.5:1。浅色块只覆盖基础 token，别名（--link 等）仍从
 * `:root` 解析，所以先建 base 表再叠 light 表。
 * 半透明底色（`rgb(r g b / a%)`）先按 alpha 合成到它的实际底面再参与计算。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = path.join(HERE, '..', 'src', 'index.css');

const css = readFileSync(CSS, 'utf8');

/** 取某个选择器之后的第一对花括号内容（选择器必须精确出现）。 */
function block(selector) {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`找不到主题块：${selector}`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('\n}', open);
  if (open < 0 || close < 0) throw new Error(`主题块不完整：${selector}`);
  return css.slice(open + 1, close);
}

function parse(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*(--[\w-]+):\s*([^;]+);/.exec(line);
    if (match) map.set(match[1], match[2].trim());
  }
  return map;
}

const base = parse(block(':root {'));
const lightOverride = parse(block(":root[data-theme='light'] {"));
if (lightOverride.size === 0) throw new Error('浅色 token 块是空的');

const themes = [
  { name: 'dark', tokens: base },
  { name: 'light', tokens: new Map([...base, ...lightOverride]) },
];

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

function resolver(tokens) {
  return function resolve(name, depth = 0) {
    const value = tokens.get(name);
    if (!value) throw new Error(`未知 token：${name}`);
    const alias = /^var\((--[\w-]+)\)$/.exec(value);
    if (alias) {
      if (depth > 4) throw new Error(`别名循环：${name}`);
      return resolve(alias[1], depth + 1);
    }
    const color = parseColor(value);
    if (!color) throw new Error(`无法解析 ${name} = ${value}`);
    return color;
  };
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

/**
 * 两套主题共用同一组语义组合；只在值不一样的地方取 token，不在代码里写死颜色。
 * 门槛按 2026-12-02 品牌规则：正文 7 / 次级 4.5 / 图形 3 / 反色按钮 4.5。
 */
function combos(t) {
  return [
    ['正文 on 页面底', t('--text'), t('--bg'), 7],
    ['正文 on 卡片', t('--text'), t('--bg-raised'), 7],
    ['正文 on 悬浮层', t('--text'), t('--bg-raised-2'), 7],
    ['正文 on 选中行', t('--text'), t('--bg-selected'), 7],
    ['正文 on 代码块底', t('--text'), t('--bg-sunken'), 7],
    ['正文 on 行内码底', t('--text'), t('--code-bg'), 7],
    ['次级 on 页面底', t('--text-muted'), t('--bg'), 4.5],
    ['次级 on 卡片', t('--text-muted'), t('--bg-raised'), 4.5],
    ['次级 on 悬浮层', t('--text-muted'), t('--bg-raised-2'), 4.5],
    ['次级 on 选中行', t('--text-muted'), t('--bg-selected'), 4.5],
    ['次级 on 代码块底', t('--text-muted'), t('--bg-sunken'), 4.5],
    ['极弱 on 页面底（仅 ≥12px 元信息）', t('--text-faint'), t('--bg'), 3],
    ['主按钮文字 on 主按钮底（反色）', t('--on-text'), t('--text'), 4.5],
    ['链接 indigo 文本 on 页面底', t('--link'), t('--bg'), 4.5],
    ['链接 indigo 文本 on 卡片', t('--link'), t('--bg-raised'), 4.5],
    ['已连接 mint 点 on 页面底（图形）', t('--mint'), t('--bg'), 3],
    ['已连接 mint 点 on 卡片（图形）', t('--mint'), t('--bg-raised'), 3],
    ['运行中 indigo 点 on 卡片（图形）', t('--run'), t('--bg-raised'), 3],
    ['选中竖条 indigo on 选中行（图形）', t('--indigo'), t('--bg-selected'), 3],
    ['焦点环 indigo on 页面底（图形）', t('--indigo'), t('--bg'), 3],
    ['警告 amber on 页面底', t('--warn'), t('--bg'), 4.5],
    ['警告 amber on 卡片', t('--warn'), t('--bg-raised'), 4.5],
    ['错误 on 页面底', t('--err'), t('--bg'), 4.5],
    ['错误 on 卡片', t('--err'), t('--bg-raised'), 4.5],
    ['错误 on 错误提示底', t('--err'), t('--err-soft'), 4.5],
    ['diff +行 正文 on 新增底', t('--diff-add-text'), t('--diff-add-bg'), 4.5],
    ['diff -行 错误 on 删除底', t('--diff-del-text'), t('--diff-del-bg'), 4.5],
    ['回到底部浮钮 正文 on 浮层底', t('--text'), over(t('--float-bg'), t('--bg')), 4.5],
  ];
}

let failed = 0;
let total = 0;
const pad = (s, n) => String(s).padEnd(n);

for (const theme of themes) {
  const resolve = resolver(theme.tokens);
  const t = (name) => resolve(name);
  console.log(`\n── ${theme.name} ──`);
  for (const [label, fg, bg, need] of combos(t)) {
    const value = ratio(fg, bg);
    const ok = value >= need;
    total += 1;
    if (!ok) failed += 1;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${pad(label, 38)} ${value.toFixed(2).padStart(5)}:1` +
        `  (≥${need})  ${hex(fg)} on ${hex(bg)}`,
    );
  }
}

console.log('');
console.log(`对比度自检：${total - failed}/${total} 通过（dark + light 两套）`);
process.exit(failed === 0 ? 0 : 1);
