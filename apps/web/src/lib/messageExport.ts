/**
 * Export one conversation turn as a Markdown document.
 *
 * 用户要求（2026-12-09）：「每个回合会话文本结果的收藏和 md 下载」。
 *
 * 这里只做两件纯事：把一条消息（角色 / 时间 / 模型 / 正文）拼成一份可直接保存的
 * Markdown，以及在浏览器里触发下载。内容来自转录里的 `text` parts **原文**，
 * 不做摘要、不改写代码块。
 */

export interface TurnDocument {
  text: string;
  role: string;
  /** `provider/model`, when the message carries one. */
  model?: string | null;
  /** ISO timestamp of the message. */
  createdAt?: string | null;
  /** Session title, used in the heading and the file name. */
  title?: string | null;
  sessionId?: string | null;
}

/** `2026-12-09 18:20` in local time — readable in a document header. */
export function stamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** A file name that survives every OS: no slashes, no control characters. */
export function markdownFileName(doc: TurnDocument): string {
  const base = [...(doc.title || doc.sessionId || 'nini')]
    // Characters a filesystem rejects *and* control characters (stripped by code
    // point so the rule never trips `no-control-regex`).
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || '\\/:*?"<>|'.includes(char) ? '-' : char;
    })
    .join('')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  const when = (doc.createdAt || '').slice(0, 10) || 'undated';
  const who = doc.role === 'user' ? 'user' : 'assistant';
  return `${base || 'nini'}-${when}-${who}.md`;
}

export function turnMarkdown(doc: TurnDocument): string {
  const when = stamp(doc.createdAt);
  const lines: string[] = [];
  if (doc.title) lines.push(`# ${doc.title}`, '');
  lines.push(`- 角色：${doc.role === 'user' ? '我' : doc.role}`);
  if (when) lines.push(`- 时间：${when}`);
  if (doc.model) lines.push(`- 模型：${doc.model}`);
  if (doc.sessionId) lines.push(`- 会话：\`${doc.sessionId}\``);
  lines.push('', '---', '', doc.text.trim(), '');
  return lines.join('\n');
}

/** Trigger a browser download for a text file; a no-op without a DOM. */
export function downloadText(fileName: string, text: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return false;
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoking immediately can cancel the download in some webviews.
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  return true;
}

export function downloadTurn(doc: TurnDocument): boolean {
  return downloadText(markdownFileName(doc), turnMarkdown(doc));
}

/** The document shape for one message (the two call sites share it). */
export function messageTurnDocument(input: TurnDocument): TurnDocument {
  return { ...input, text: input.text.trim() };
}
