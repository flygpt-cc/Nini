import clsx from 'clsx';
import { parsePatch } from 'diff';
import { useCallback, useEffect, useState } from 'react';

import { MAX_FILE_BYTES, FILE_TOO_LARGE_HINT, NiniApiError, isAbortError } from '../lib/api';
import { errorText } from '../lib/format';
import { parseTree } from '../lib/parse';
import type { FileNode } from '../lib/types';
import { useStore } from '../store/useStore';

type Mode = 'preview' | 'edit' | 'diff';

function lineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return 'is-meta';
  if (line.startsWith('@@')) return 'is-hunk';
  if (line.startsWith('+')) return 'is-add';
  if (line.startsWith('-')) return 'is-del';
  return 'is-ctx';
}

function DiffView({ patch }: { patch: string }) {
  if (!patch.trim()) return <p className="muted small">没有未提交的改动。</p>;
  let files: ReturnType<typeof parsePatch>;
  try {
    files = parsePatch(patch);
  } catch {
    files = [];
  }
  if (files.length === 0) return <pre className="diff-raw">{patch}</pre>;
  return (
    <div className="diff">
      {files.map((file, fileIndex) => (
        <div key={`${file.newFileName}-${fileIndex}`} className="diff-file">
          <div className="diff-head">{file.newFileName || file.oldFileName}</div>
          {file.hunks.map((hunk, hunkIndex) => (
            <div key={hunkIndex} className="diff-hunk">
              <div className="diff-hunk-head">
                {`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`}
              </div>
              {hunk.lines.map((line, lineIndex) => (
                <div key={lineIndex} className={clsx('diff-line', lineClass(line))}>
                  {line || ' '}
                </div>
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function FileEditor({ path, onClose }: { path: string; onClose: () => void }) {
  const transport = useStore((state) => state.transport);
  const [mode, setMode] = useState<Mode>('preview');
  const [content, setContent] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [hash, setHash] = useState('');
  const [diff, setDiff] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!transport) return;
      setLoading(true);
      setNotice(null);
      try {
        const file = await transport.fileContent(path, { signal });
        const bytes = new TextEncoder().encode(file.content).length;
        if (bytes > MAX_FILE_BYTES) {
          throw new NiniApiError(
            413,
            'file_too_large',
            `${FILE_TOO_LARGE_HINT}（${(bytes / 1024 / 1024).toFixed(1)} MiB > 2 MiB 上限）`,
          );
        }
        setContent(file.content);
        setDraft(file.content);
        setHash(file.hash);
      } catch (error) {
        if (isAbortError(error)) return;
        setNotice({ kind: 'err', text: errorText(error) });
      } finally {
        setLoading(false);
      }
    },
    [transport, path],
  );

  // Leaving the file (or switching to another one) cancels its read.
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const openDiff = async () => {
    if (!transport) return;
    try {
      const diff = await transport.fileDiff(path);
      setDiff(diff.diff);
      setMode('diff');
    } catch (error) {
      setNotice({ kind: 'err', text: `读取 diff 失败：${errorText(error)}` });
    }
  };

  const save = async () => {
    if (!transport) return;
    try {
      const result = await transport.writeFile({
        path,
        content: draft,
        expected_hash: hash || undefined,
      });
      setContent(draft);
      if (result.hash) setHash(result.hash);
      setNotice({ kind: 'ok', text: '已保存（hash 已更新）' });
    } catch (error) {
      if (error instanceof NiniApiError && error.status === 409) {
        setNotice({
          kind: 'err',
          text: '保存冲突：编辑期间该文件已被改动（expected_hash 不匹配）。请「重新加载」后再改。',
        });
      } else {
        setNotice({ kind: 'err', text: `保存失败：${errorText(error)}` });
      }
    }
  };

  const dirty = content !== null && draft !== content;

  return (
    <div className="file-editor">
      <div className="file-toolbar">
        <button type="button" className="icon-btn" onClick={onClose} title="返回文件树">
          ←
        </button>
        <span className="file-path" title={path}>
          {path}
        </span>
      </div>

      <div className="file-tabs">
        {(['preview', 'edit', 'diff'] as Mode[]).map((item) => (
          <button
            key={item}
            type="button"
            className={clsx('tab', mode === item && 'is-active')}
            onClick={() => (item === 'diff' ? void openDiff() : setMode(item))}
          >
            {item === 'preview' ? '预览' : item === 'edit' ? '编辑' : 'Diff'}
          </button>
        ))}
        <span className="spacer" />
        <button type="button" className="btn small" onClick={() => void load()}>
          重新加载
        </button>
        <button
          type="button"
          className="btn small primary"
          disabled={!dirty}
          onClick={() => void save()}
        >
          保存{dirty ? ' •' : ''}
        </button>
      </div>

      {notice && (
        <div className={clsx('banner', notice.kind === 'err' ? 'is-error' : 'is-ok')}>
          {notice.text}
        </div>
      )}

      <div className="file-body">
        {loading && <p className="muted small">加载中…</p>}
        {!loading && mode === 'preview' && <pre className="file-preview">{content ?? ''}</pre>}
        {!loading && mode === 'edit' && (
          <textarea
            className="file-textarea"
            value={draft}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
          />
        )}
        {!loading && mode === 'diff' && <DiffView patch={diff} />}
      </div>

      {content !== null && (
        <div className="file-foot muted small">
          {content.length} 字符 · hash {hash || '—'}
        </div>
      )}
    </div>
  );
}

function TreeEntry({
  node,
  depth,
  onOpen,
}: {
  node: FileNode;
  depth: number;
  onOpen: (path: string) => void;
}) {
  const transport = useStore((state) => state.transport);
  const [expanded, setExpanded] = useState(false);
  // `parseTree` fills `children: []` for every directory, so an empty array is
  // "not loaded yet", not "empty": treat it as null and fetch on first expand.
  const initialChildren = node.children && node.children.length > 0 ? node.children : null;
  const [children, setChildren] = useState<FileNode[] | null>(initialChildren);
  const [loading, setLoading] = useState(false);

  const toggle = async () => {
    if (node.type !== 'dir') {
      onOpen(node.path);
      return;
    }
    const next = !expanded;
    setExpanded(next);
    if (next && children === null && transport) {
      setLoading(true);
      try {
        setChildren(parseTree(await transport.fileTree({ path: node.path, depth: 1 })));
      } catch {
        setChildren([]);
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <li className="tree-entry">
      <button
        type="button"
        className={clsx('tree-row', node.type === 'dir' ? 'is-dir' : 'is-file')}
        style={{ paddingLeft: 8 + depth * 12 }}
        onClick={() => void toggle()}
        title={node.path}
      >
        <span className="tree-caret" aria-hidden="true">
          {node.type === 'dir' ? (expanded ? '▾' : '▸') : '·'}
        </span>
        <span className="tree-name">{node.name}</span>
        {loading && <span className="muted small">…</span>}
      </button>
      {expanded && children && children.length > 0 && (
        <ul className="tree">
          {children.map((child) => (
            <TreeEntry key={child.path} node={child} depth={depth + 1} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function FilePanel() {
  const transport = useStore((state) => state.transport);
  const fileVersion = useStore((state) => state.fileVersion);
  const [nodes, setNodes] = useState<FileNode[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!transport) return;
    let cancelled = false;
    const controller = new AbortController();
    setError(null);
    // `file.changed` is a watcher firehose (an agent's writes plus the service's
    // own db/log churn can emit dozens per second). Refresh once per quiet
    // window instead of one recursive tree walk per event.
    const timer = setTimeout(
      () => {
        transport
          // Depth 1: no prefetch. A directory's children load when the user
          // expands it, and only the paths they actually open cost a request.
          .fileTree({ path: '.', depth: 1 }, { signal: controller.signal })
          .then((result) => {
            if (!cancelled) setNodes(parseTree(result));
          })
          .catch((cause: unknown) => {
            if (!cancelled && !isAbortError(cause)) setError(errorText(cause));
          });
      },
      fileVersion === 0 ? 0 : 500,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [transport, fileVersion, reload]);

  if (selected) return <FileEditor path={selected} onClose={() => setSelected(null)} />;

  return (
    <div className="file-panel">
      <div className="panel-head">
        <span>文件</span>
        <button
          type="button"
          className="icon-btn"
          title="刷新文件树"
          onClick={() => setReload((v) => v + 1)}
        >
          ⟳
        </button>
      </div>
      {error && <div className="banner is-error">读取文件树失败：{error}</div>}
      {nodes === null && !error && <p className="muted small">加载中…</p>}
      {nodes !== null && nodes.length === 0 && !error && (
        <p className="muted small">工作区为空。</p>
      )}
      {nodes !== null && nodes.length > 0 && (
        <ul className="tree root">
          {nodes.map((node) => (
            <TreeEntry key={node.path} node={node} depth={0} onOpen={setSelected} />
          ))}
        </ul>
      )}
      <p className="panel-foot muted small">
        点击文件打开只读预览；编辑页支持 hash 校验保存与未提交 diff。
      </p>
    </div>
  );
}
