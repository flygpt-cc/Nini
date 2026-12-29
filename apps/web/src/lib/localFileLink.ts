/**
 * Local file links in chat markdown (T1378).
 *
 * A reply can mention a file on the machine (for example
 * `/Users/jerry/skill-workstation/docs/pac/20261223-ASC生态全景调研.md`) as a
 * markdown link, a bare path in prose, or an inline code span. This module is
 * the single pure decision table for all three, shared by the renderer and the
 * preview dialog so "is this clickable" and "what would it open" never drift.
 *
 * Boundaries (deliberately conservative — false positives turn ordinary prose
 * into dead buttons):
 *   - `http(s)`, `mailto:`, `tel:`, `data:`, `javascript:` and other schemes are
 *     never local files;
 *   - `file://...` is always a local file (the path is decoded, query/hash
 *     dropped);
 *   - absolute paths need either a known user/system root prefix or a known
 *     file extension;
 *   - relative paths need a known file extension (`./docs/x.md`, `foo.py`);
 *     a bare relative URL like `docs/page` or `example.com` stays text;
 *   - bare paths in prose only match `~/…`, a known root prefix, or `file://`.
 */

export type PreviewKind = 'markdown' | 'html' | 'image' | 'code' | 'text' | 'unsupported';

export interface BareFilePath {
  start: number;
  end: number;
  /** Verbatim text from the message (used as the link label). */
  text: string;
  /** Path handed to the preview route. */
  path: string;
}

const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx']);
const HTML_EXTS = new Set(['html', 'htm', 'xhtml']);
/**
 * T1401: raster images a chat link can render inline. Mirrors the daemon's
 * `LINK_IMAGE_TYPES` whitelist (`apps/nini-service/nini_service/files.py`) —
 * `svg` is deliberately *not* here: it is text (and scriptable), so it keeps
 * the code preview; pdf/audio/video stay unsupported.
 */
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'ico']);
const CODE_EXTS = new Set([
  'py',
  'pyi',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'mts',
  'cts',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'bat',
  'cmd',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'properties',
  'css',
  'scss',
  'sass',
  'less',
  'xml',
  'svg',
  'sql',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'scala',
  'c',
  'h',
  'cc',
  'cpp',
  'cxx',
  'hpp',
  'cs',
  'swift',
  'm',
  'mm',
  'rb',
  'php',
  'pl',
  'lua',
  'r',
  'dart',
  'vue',
  'svelte',
  'graphql',
  'gql',
  'proto',
  'dockerfile',
  'makefile',
  'gradle',
  'lock',
  'env',
  'txt',
  'text',
  'log',
  'csv',
  'tsv',
  'diff',
  'patch',
]);
const BINARY_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'bmp',
  'tif',
  'tiff',
  'avif',
  'heic',
  'pdf',
  'zip',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  '7z',
  'rar',
  'mp3',
  'wav',
  'flac',
  'aac',
  'm4a',
  'ogg',
  'mp4',
  'mov',
  'avi',
  'mkv',
  'webm',
  'wasm',
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'class',
  'jar',
  'sqlite',
  'db',
  'ttf',
  'otf',
  'woff',
  'woff2',
]);
const KNOWN_FILE_EXTS = new Set([...MARKDOWN_EXTS, ...HTML_EXTS, ...CODE_EXTS]);
const ABSOLUTE_ROOT_PREFIXES = [
  '/Users/',
  '/home/',
  '/private/',
  '/tmp/',
  '/var/',
  '/opt/',
  '/etc/',
  '/mnt/',
  '/Volumes/',
  '/root/',
  '/srv/',
  '/usr/local/',
];

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const EXTERNAL_SCHEME = /^(?:https?|mailto|tel|javascript|data|ftp|ws|wss):/i;

/** Lowercased extension without the dot; `.env` → `env`, no dot → `''`. */
export function extensionOf(path: string | null | undefined): string {
  if (!path) return '';
  const clean = path.split(/[?#]/, 1)[0] ?? '';
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  const match = /\.([A-Za-z0-9]+)$/.exec(base);
  return match ? match[1].toLowerCase() : '';
}

function normalizeLocalPath(path: string): string {
  return path.replace(/\/{2,}/g, '/');
}

function isKnownRoot(path: string): boolean {
  return ABSOLUTE_ROOT_PREFIXES.some(
    (prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix),
  );
}

function isAbsoluteFilePath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//') || path.length < 2) return false;
  if (path.startsWith('/api/')) return false;
  if (isKnownRoot(path)) return true;
  const ext = extensionOf(path);
  return Boolean(ext) && KNOWN_FILE_EXTS.has(ext);
}

function isRelativeFilePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.startsWith('//')) return false;
  if (path.endsWith('/')) return false;
  const ext = extensionOf(path);
  if (!ext || !KNOWN_FILE_EXTS.has(ext)) return false;
  // `example.com` is a hostname-shaped word, not a relative file: its TLD is
  // not in KNOWN_FILE_EXTS already, but guard a bare `x.py`? that one *is* a
  // file and stays clickable, so nothing more to reject here.
  return true;
}

/**
 * The local file path a markdown/HTML href points at, or `null` when it is an
 * external URL / in-app route / ordinary prose.
 */
export function localFileTarget(href: string | null | undefined): string | null {
  if (!href) return null;
  let raw = href.trim();
  if (!raw) return null;
  if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1).trim();
  if (!raw || raw.startsWith('#') || raw.startsWith('//')) return null;
  if (EXTERNAL_SCHEME.test(raw)) return null;

  if (/^file:/i.test(raw)) {
    try {
      const url = new URL(raw);
      const pathname = decodeURIComponent(url.pathname);
      if (!pathname.startsWith('/')) return null;
      return normalizeLocalPath(pathname);
    } catch {
      return null;
    }
  }
  if (SCHEME.test(raw)) return null;

  raw = raw.replace(/\\/g, '/');
  if (raw.startsWith('~/')) return raw.length > 2 ? normalizeLocalPath(raw) : null;
  if (raw.startsWith('/')) {
    const clean = raw.split(/[?#]/, 1)[0] ?? raw;
    return isAbsoluteFilePath(clean) ? normalizeLocalPath(clean) : null;
  }
  const clean = raw.split(/[?#]/, 1)[0] ?? raw;
  return isRelativeFilePath(clean) ? normalizeLocalPath(clean) : null;
}

/**
 * Inline-code spans are only file links for a strong file signal: `file://`,
 * `~/`, an absolute path, or an explicit `./` / `../` file. A bare `foo.md`
 * in backticks is too often a filename being discussed, not a link.
 */
export function localFileTargetFromCode(text: string | null | undefined): string | null {
  const trimmed = (text ?? '').trim();
  if (!trimmed || trimmed.includes('\n')) return null;
  const target = localFileTarget(trimmed);
  if (!target) return null;
  if (/^file:/i.test(trimmed)) return target;
  if (trimmed.startsWith('/') || trimmed.startsWith('~/')) return target;
  if (trimmed.startsWith('./') || trimmed.startsWith('../')) return target;
  return null;
}

function trimBareTail(value: string): string {
  return value.replace(/[.,;:!?)\]}。，；：！？）】》」』]+$/u, '');
}

/**
 * Bare local file paths in a prose string (`请查看 /Users/.../foo.md`,
 * `~/notes.md`, `file:///tmp/a.html`). Only strong signals match, and a path
 * preceded by a URL/word character is ignored so `https://x/Users/a` never
 * becomes a local link.
 */
const BARE_LOCAL_PATH =
  /(?:file:\/\/[^\s<>"'`，。；：！？、（）【】《》「」『』]+|~\/[^\s<>"'`，。；：！？、（）【】《》「」『』]+|\/(?:Users|home|private|tmp|var|opt|etc|mnt|Volumes|root|srv|usr\/local)\/[^\s<>"'`，。；：！？、（）【】《》「」『』]*)/g;

export function findBareLocalPaths(text: string): BareFilePath[] {
  if (!text) return [];
  const found: BareFilePath[] = [];
  BARE_LOCAL_PATH.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_LOCAL_PATH.exec(text)) !== null) {
    const start = match.index;
    const previous = start > 0 ? text[start - 1] : '';
    if (previous && /[A-Za-z0-9_:/.-]/.test(previous)) continue;
    const raw = match[0];
    const trimmed = trimBareTail(raw);
    if (!trimmed) continue;
    const target = localFileTarget(trimmed);
    if (!target) continue;
    found.push({ start, end: start + trimmed.length, text: trimmed, path: target });
  }
  return found;
}

/** How the preview dialog should render a resolved path. */
export function previewKindForPath(path: string | null | undefined): PreviewKind {
  const ext = extensionOf(path);
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (HTML_EXTS.has(ext)) return 'html';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (BINARY_EXTS.has(ext)) return 'unsupported';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'text';
}

export type PreviewErrorKind = 'tooLarge' | 'notFound' | 'forbidden' | 'invalid' | 'failed';

/** Map a transport error (`NiniApiError` or RPC-shaped object) to a copy key. */
export function previewErrorKind(error: unknown): PreviewErrorKind {
  const record =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const status = typeof record.status === 'number' ? record.status : 0;
  const code = typeof record.code === 'string' ? record.code : '';
  if (status === 413 || code === 'file_too_large') return 'tooLarge';
  if (status === 404 || code === 'not_found') return 'notFound';
  if (
    status === 403 ||
    code === 'forbidden' ||
    code === 'path_escape' ||
    code === 'forbidden_path'
  ) {
    return 'forbidden';
  }
  if (status === 422 || code === 'unprocessable' || code === 'bad_path') return 'invalid';
  return 'failed';
}
