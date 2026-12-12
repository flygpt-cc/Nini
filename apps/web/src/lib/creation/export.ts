/**
 * 导出（交付物）—— 纯函数：把作品目录里已经写好的文本变成一个可下载的包。
 *
 * 两个形态，选的是**「逐文件下载 + manifest」**（不是 zip，也不是合并成一个大
 * Markdown）：浏览器里不加新依赖能可靠做到的只有这两条，而这两种里：
 *
 *   - 「合并成一份 Markdown」会丢掉「一章一个文件」这个作品契约（`chapters/ch-NN.md`
 *     是可被任何工具打开的真相），导出物变成第二份正文；
 *   - 「zip」要 jszip / fflate 之类的依赖，**这一版不引入新依赖**。
 *
 * 所以：`manifest.json`（机器可读的交付清单 + AI 标注 + 每个文件的路径/字节）
 * 先下，其余文件逐个下。**与原生分享的差异**：App 端可以把整个目录交给系统分享
 * 面板（`expo-sharing` 能一次分享多个文件），Web 端只能一个文件一个文件地落到
 * 下载目录 —— 文件名因此统一带 `<slug>-` 前缀，避免下载目录里同名覆盖。
 *
 * 合规（设计文档 §8.1）：导出物**强制**带 AI 生成标注 —— manifest 里
 * `ai_generated: true`，`复制全文` 的正文首行也写一句。产品不提供「保证原创」。
 *
 * 没有金额：这一层的导出物里没有任何计价 / 结算字段。
 */

/** 一章的正文（已从 `files.content` 读出来）。 */
export interface ExportChapter {
  index: number;
  /** 相对作品目录的路径，例如 `chapters/ch-01.md`。 */
  path: string;
  text: string;
}

export interface ExportInput {
  slug: string;
  title: string;
  form: string;
  chapters: readonly ExportChapter[];
  /** 真实用量（`null` = 没拿到，manifest 里就不写 usage，也不补 0）。 */
  usage?: { calls: number; input: number; output: number } | null;
  /** 导出时刻（注入，不读时钟）。 */
  exportedAt: string;
}

export interface ExportFile {
  path: string;
  text: string;
  bytes: number;
}

export interface ExportManifestFile {
  path: string;
  bytes: number;
  kind: 'chapter' | 'manifest';
}

export interface ExportManifest {
  schema: 'nini.export/1';
  slug: string;
  title: string;
  form: string;
  /** 硬标注：这份交付物是 AI 生成、由人编辑与署名。 */
  ai_generated: true;
  exported_at: string;
  chapters: number;
  files: ExportManifestFile[];
  total_bytes: number;
  usage?: { calls: number; input: number; output: number };
}

export interface ExportBundle {
  /** 下载用的文件基名（不含扩展名）。 */
  name: string;
  manifest: ExportManifest;
  files: ExportFile[];
}

/** `UTF-8` 字节数（manifest 要写真实字节，不能写 `text.length`）。 */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/** 文件名里不能出现的字符收成 `-`；空标题退回 slug。 */
export function safeFileStem(value: string): string {
  const cleaned = Array.from(value ?? '')
    .map((char) => {
      // 文件名里不能出现的字符（Windows / POSIX 并集）与控制字符一起收成 `-`。
      if (/[\\/:*?"<>|]/.test(char)) return '-';
      const code = char.codePointAt(0) ?? 0;
      if (code < 0x20 || code === 0x7f) return '-';
      return char;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : 'work';
}

/** 每个下载文件名都带 slug 前缀：浏览器的下载目录是平的，同名会互相覆盖。 */
export function exportFileName(bundle: Pick<ExportBundle, 'name'>, path: string): string {
  const stem = path.split('/').pop() ?? path;
  return `${bundle.name}-${stem}`;
}

/**
 * `manifest.json` 描述的文件集合 = 每章正文。manifest 自己也算一件（`kind:
 * 'manifest'`），这样「下载下来的东西」和「清单上写的东西」完全对得上。
 */
export function buildExportBundle(input: ExportInput): ExportBundle {
  const chapters = input.chapters
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((chapter) => ({
      path: chapter.path,
      text: chapter.text,
      bytes: utf8Bytes(chapter.text),
    }));

  const manifest: ExportManifest = {
    schema: 'nini.export/1',
    slug: input.slug,
    title: input.title,
    form: input.form,
    ai_generated: true,
    exported_at: input.exportedAt,
    chapters: chapters.length,
    files: [
      // 清单自己的字节数要在序列化后回填（见本函数末尾）。
      { path: 'manifest.json', bytes: 0, kind: 'manifest' },
      ...chapters.map((chapter) => ({
        path: chapter.path,
        bytes: chapter.bytes,
        kind: 'chapter' as const,
      })),
    ],
    total_bytes: chapters.reduce((sum, chapter) => sum + chapter.bytes, 0),
    ...(input.usage
      ? {
          usage: {
            calls: input.usage.calls,
            input: input.usage.input,
            output: input.usage.output,
          },
        }
      : {}),
  };

  const bundle: ExportBundle = {
    name: safeFileStem(input.title || input.slug),
    manifest,
    files: chapters,
  };

  // 回填清单自己的字节数：写进去的数字会改变长度，所以要迭代到稳定
  // （两次以内必收敛：只有十进制位数可能变一次）。
  const manifestFile = bundle.manifest.files[0];
  if (manifestFile) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const bytes = utf8Bytes(manifestText(bundle));
      if (manifestFile.bytes === bytes) break;
      manifestFile.bytes = bytes;
    }
  }
  return bundle;
}

export function manifestText(bundle: Pick<ExportBundle, 'manifest'>): string {
  return `${JSON.stringify(bundle.manifest, null, 2)}\n`;
}

/**
 * 下载计划：清单在前，正文按章号顺序在后。调用方逐个 `download()`（Blob +
 * `a[download]`），不打包、不压缩。
 */
export function downloadPlan(
  bundle: ExportBundle,
): { name: string; text: string; mime: string }[] {
  return [
    { name: exportFileName(bundle, 'manifest.json'), text: manifestText(bundle), mime: 'application/json' },
    ...bundle.files.map((file) => ({
      name: exportFileName(bundle, file.path),
      text: file.text,
      mime: 'text/markdown',
    })),
  ];
}

/** 「复制全文」：一份可以直接贴进任何编辑器的东西，首行就是 AI 标注。 */
export function fullMarkdown(bundle: ExportBundle): string {
  const chapters = bundle.files
    .map((file) => `## ${file.path.split('/').pop() ?? file.path}\n\n${file.text.trim()}\n`)
    .join('\n');
  return [
    `# ${bundle.manifest.title}`,
    '',
    `> 本作品由 AI 辅助生成，由作品作者编辑与署名。导出时间：${bundle.manifest.exported_at}。`,
    `> nini.export/1 · ${bundle.manifest.form} · ${bundle.manifest.chapters} 章 · ${bundle.manifest.total_bytes} 字节`,
    '',
    chapters,
  ].join('\n');
}

/** 合规自检里那几行的来源（只有一列真话，没有「✓ 全部通过」的假绿灯）。 */
export interface ExportCompliance {
  /** AI 标注一定会带上（导出物自己带，不依赖设置）。 */
  aiLabel: true;
  /** 有几章正文会进交付物。 */
  chapters: number;
  /** 清单里是否写了真实用量（没拿到就不写）。 */
  usageIncluded: boolean;
}

export function complianceOf(bundle: ExportBundle): ExportCompliance {
  return {
    aiLabel: true,
    chapters: bundle.files.length,
    usageIncluded: bundle.manifest.usage !== undefined,
  };
}
